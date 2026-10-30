import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { analyzeToken } from "./analyze.ts";
import { config } from "./config.ts";
import { db, logEvent } from "./db.ts";
import { rpcCallsToday } from "./rpc.ts";
import { scanOnce, scanState } from "./scanner.ts";
import { exitPosition, openPositions, panicSellAll, solBalance, state, tryEnter, walletAddress, type Position } from "./trader.ts";

const html = () => readFileSync(new URL("../public/index.html", import.meta.url), "utf8");

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  let data = "";
  for await (const chunk of req) data += chunk;
  return data ? (JSON.parse(data) as Record<string, unknown>) : {};
}

let balanceCache = { at: 0, value: null as number | null };

async function stateJson() {
  if (Date.now() - balanceCache.at > 30_000) {
    balanceCache = { at: Date.now(), value: await solBalance().catch(() => null) };
  }
  const analyses = (db.prepare("SELECT json FROM analyses ORDER BY updated_at DESC LIMIT 40").all() as { json: string }[])
    .map((r) => JSON.parse(r.json))
    .sort((a, b) => b.score.score - a.score.score);
  const closed = db.prepare("SELECT * FROM positions WHERE status = 'closed' ORDER BY closed_at DESC LIMIT 50").all() as unknown as Position[];
  const totals = db
    .prepare("SELECT COUNT(*) AS n, COALESCE(SUM(proceeds_sol - cost_sol),0) AS pnl, COALESCE(SUM(proceeds_sol > cost_sol),0) AS wins FROM positions WHERE status = 'closed'")
    .get() as { n: number; pnl: number; wins: number };
  return {
    mode: config.liveTrading ? "live" : "paper",
    paused: state.paused,
    priceAlarm: state.priceAlarm,
    wallet: walletAddress(),
    balanceSol: balanceCache.value,
    rpcCallsToday: rpcCallsToday(),
    rpcDailyLimit: config.rpcDailyLimit,
    scan: { ...scanState, intervalMin: config.scanIntervalMin },
    settings: {
      minScore: config.minScore,
      tradeSizeSol: config.tradeSizeSol,
      maxOpenPositions: config.maxOpenPositions,
      stopLossPct: config.stopLossPct,
      maxHoldMin: config.maxHoldMin,
      dailyLossLimitSol: config.dailyLossLimitSol,
    },
    analyses,
    open: openPositions().map((p) => ({ ...p, live: state.lastPrice.get(p.id) ?? null })),
    closed,
    totals,
    events: db.prepare("SELECT * FROM events ORDER BY id DESC LIMIT 80").all(),
  };
}

export function startServer(): void {
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (req.method === "GET" && url.pathname === "/") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(html());
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/state") return send(res, 200, await stateJson());

      if (req.method === "POST") {
        const body = await readJson(req);
        switch (url.pathname) {
          case "/api/analyze": {
            const token = String(body.token ?? "").trim();
            if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(token)) return send(res, 400, { error: "Not a Solana address" });
            const a = await analyzeToken(token);
            if (body.trade === true) {
              const id = await tryEnter(a, { force: body.force === true });
              return send(res, 200, { ...a, positionId: id });
            }
            return send(res, 200, a);
          }
          case "/api/scan":
            void scanOnce();
            return send(res, 200, { ok: true });
          case "/api/pause":
            state.paused = true;
            logEvent("warn", "Buying paused from dashboard");
            return send(res, 200, { ok: true });
          case "/api/resume":
            state.paused = false;
            logEvent("info", "Buying resumed from dashboard");
            return send(res, 200, { ok: true });
          case "/api/sell": {
            const p = openPositions().find((x) => x.id === Number(body.id));
            if (!p) return send(res, 404, { error: "No such open position" });
            await exitPosition(p, "manual sell");
            return send(res, 200, { ok: true });
          }
          case "/api/panic":
            await panicSellAll();
            return send(res, 200, { ok: true });
        }
      }
      send(res, 404, { error: "Not found" });
    } catch (err) {
      send(res, 500, { error: (err as Error).message });
    }
  });
  // Localhost only: the dashboard can sell your positions.
  server.listen(config.port, "127.0.0.1", () => {
    console.log(`Dashboard: http://localhost:${config.port}`);
  });
}
