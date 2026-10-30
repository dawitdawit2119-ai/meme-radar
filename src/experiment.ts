import { writeFileSync } from "node:fs";
import { analyzeToken, type Analysis } from "./analyze.ts";
import { config, WSOL } from "./config.ts";
import { db, logEvent } from "./db.ts";
import { bestSolPairs, discoverTokens, pairsForTokens } from "./dexscreener.ts";
import { prefilter, quickScore } from "./scanner.ts";
import { startServer } from "./server.ts";
import { quote, startExitLoops, state, tryEnter, type Position } from "./trader.ts";

// Paper-trades N coins with the app's own engine (analysis exits), and on the same coins at the
// same entry also runs two plain strategies, so we can see whether the analysis adds anything:
//   simple: sell at +50% or -25%, else at max hold     hold: sell at max hold, no matter what
//
// Run with its own DB and port so it never touches the main app:
//   DB_PATH=data/experiment.db PORT=4612 MAX_OPEN_POSITIONS=5 npm run experiment -- [coins=5] [maxAnalyses=14]

if (config.liveTrading) {
  console.error("The experiment is paper-only. Set LIVE_TRADING=false.");
  process.exit(1);
}

const N = Number(process.argv[2]) || 5;
const MAX_ANALYSES = Number(process.argv[3]) || 14;
const HOLD_MS = config.maxHoldMin * 60_000;

interface Shadow {
  done: boolean;
  proceeds: number;
  reason: string;
}
interface Trial {
  positionId: number;
  a: Analysis;
  forced: boolean;
  rawTokens: bigint;
  cost: number;
  openedAt: number;
  simple: Shadow;
  hold: Shadow;
  peakX: number;
}

startServer();

// 1. Pick coins: every BUY NOW first; if fewer than N, fill with the best non-AVOID (forced) for contrast.
const best = bestSolPairs(await pairsForTokens(await discoverTokens()));
const ranked = [...best.values()].filter(prefilter).sort((x, y) => quickScore(y) - quickScore(x));
logEvent("info", `Experiment: ${ranked.length} coins pass the filter; analyzing up to ${MAX_ANALYSES}`);

const analyses: Analysis[] = [];
for (const p of ranked.slice(0, MAX_ANALYSES)) {
  try {
    const a = await analyzeToken(p.baseToken.address, p);
    analyses.push(a);
    logEvent("info", `${a.symbol}: ${a.signal.action} (score ${a.score.score}) ${a.signal.why}`);
    if (analyses.filter((x) => x.signal.action === "BUY NOW").length >= N) break;
  } catch (err) {
    logEvent("warn", `Analyze ${p.baseToken.symbol} failed: ${(err as Error).message}`);
  }
}

const buys = analyses.filter((a) => a.signal.action === "BUY NOW");
const fill = analyses
  .filter((a) => a.signal.action === "WAIT")
  .sort((x, y) => y.score.score - x.score.score)
  .slice(0, Math.max(0, N - buys.length));

const trials: Trial[] = [];
for (const a0 of [...buys, ...fill].slice(0, N)) {
  const forced = a0.signal.action !== "BUY NOW";
  // re-analyze if the snapshot is older than 4 minutes: the buy rule refuses stale analyses
  const a = Date.now() - a0.analyzedAt > 4 * 60_000 ? await analyzeToken(a0.token).catch(() => a0) : a0;
  const id = await tryEnter(a, { force: true }).catch((err) => {
    logEvent("error", `Buy ${a.symbol}: ${(err as Error).message}`);
    return null;
  });
  if (id === null) continue;
  const pos = db.prepare("SELECT * FROM positions WHERE id = ?").get(id) as unknown as Position;
  trials.push({
    positionId: id,
    a,
    forced,
    rawTokens: BigInt(Math.floor(pos.tokens * 10 ** pos.decimals)),
    cost: pos.cost_sol,
    openedAt: pos.opened_at,
    simple: { done: false, proceeds: 0, reason: "" },
    hold: { done: false, proceeds: 0, reason: "" },
    peakX: 1,
  });
}
logEvent("info", `Experiment: ${trials.length} paper positions open (${trials.filter((t) => !t.forced).length} BUY NOW, ${trials.filter((t) => t.forced).length} forced WAIT for contrast). Watch: http://localhost:${config.port}`);

// 2. Run until the engine and both shadows have exited every coin. The app's own exit loops sell
// the real positions; this loop only scores the two plain strategies from the same prices.
startExitLoops();
const posOpen = (id: number) =>
  (db.prepare("SELECT status FROM positions WHERE id = ?").get(id) as { status: string }).status === "open";

let lastStatus = Date.now();
while (trials.some((t) => posOpen(t.positionId) || !t.simple.done || !t.hold.done)) {
  for (const t of trials) {
    if (t.simple.done && t.hold.done) continue;
    let value: number;
    const live = state.lastPrice.get(t.positionId);
    if (live && Date.now() - live.at < 20_000) value = live.valueSol;
    else {
      try {
        value = Number((await quote(t.a.token, WSOL, t.rawTokens)).outAmount) / 1e9;
      } catch {
        continue;
      }
    }
    const x = value / t.cost;
    t.peakX = Math.max(t.peakX, x);
    const aged = Date.now() - t.openedAt >= HOLD_MS;
    if (!t.simple.done) {
      const reason = x >= 1.5 ? "+50% target" : x <= 0.75 ? "-25% stop" : aged ? `max hold ${config.maxHoldMin} min` : "";
      if (reason) {
        t.simple = { done: true, proceeds: value, reason };
        logEvent("trade", `[simple] ${t.a.symbol} exit ${reason}: ${((x - 1) * 100).toFixed(1)}%`);
      }
    }
    if (!t.hold.done && aged) {
      t.hold = { done: true, proceeds: value, reason: `held ${config.maxHoldMin} min` };
      logEvent("trade", `[hold] ${t.a.symbol} exit after ${config.maxHoldMin} min: ${((x - 1) * 100).toFixed(1)}%`);
    }
  }
  if (Date.now() - lastStatus > 5 * 60_000) {
    lastStatus = Date.now();
    const row = trials
      .map((t) => {
        const live = state.lastPrice.get(t.positionId);
        return `${t.a.symbol} ${live ? ((live.valueSol / t.cost - 1) * 100).toFixed(0) + "%" : posOpen(t.positionId) ? "…" : "closed"}`;
      })
      .join(" | ");
    logEvent("info", `Experiment status: ${row}`);
  }
  await new Promise((r) => setTimeout(r, 5_000));
}

// 3. Report
const rows = trials.map((t) => {
  const p = db.prepare("SELECT * FROM positions WHERE id = ?").get(t.positionId) as unknown as Position;
  const pnl = (v: number) => v - t.cost;
  return {
    coin: t.a.symbol,
    token: t.a.token,
    signal: t.a.signal.action,
    forced: t.forced,
    score: t.a.score.score,
    targetX: p.tp / p.entry_price,
    peakX: t.peakX,
    analysis: { pnlSol: pnl(p.proceeds_sol ?? 0), reason: p.exit_reason },
    simple: { pnlSol: pnl(t.simple.proceeds), reason: t.simple.reason },
    hold: { pnlSol: pnl(t.hold.proceeds), reason: t.hold.reason },
  };
});
const sum = (k: "analysis" | "simple" | "hold", only?: (r: (typeof rows)[number]) => boolean) =>
  rows.filter(only ?? (() => true)).reduce((s, r) => s + r[k].pnlSol, 0);
const report = {
  at: new Date().toISOString(),
  tradeSizeSol: config.tradeSizeSol,
  rows,
  totals: { analysis: sum("analysis"), simple: sum("simple"), hold: sum("hold") },
  buyNowOnly: { analysis: sum("analysis", (r) => !r.forced), simple: sum("simple", (r) => !r.forced), hold: sum("hold", (r) => !r.forced) },
  forcedOnly: { analysis: sum("analysis", (r) => r.forced), simple: sum("simple", (r) => r.forced), hold: sum("hold", (r) => r.forced) },
};
const file = `data/experiment-${Date.now()}.json`;
writeFileSync(file, JSON.stringify(report, null, 2));

const f = (v: number) => `${v >= 0 ? "+" : ""}${v.toFixed(4)}`;
console.log(`\n=== Experiment: ${rows.length} coins, ${config.tradeSizeSol} SOL each (paper, real quotes) ===`);
console.log("coin          signal    score  target  peak   analysis              simple                hold");
for (const r of rows) {
  console.log(
    `${r.coin.slice(0, 12).padEnd(13)} ${(r.forced ? r.signal + "*" : r.signal).padEnd(9)} ${String(r.score).padStart(5)}  ${r.targetX.toFixed(2)}x  ${r.peakX.toFixed(2)}x  ` +
      `${f(r.analysis.pnlSol)} ${String(r.analysis.reason ?? "").slice(0, 14).padEnd(14)} ${f(r.simple.pnlSol)} ${r.simple.reason.padEnd(14)} ${f(r.hold.pnlSol)}`,
  );
}
console.log(`TOTAL SOL     analysis ${f(report.totals.analysis)} | simple ${f(report.totals.simple)} | hold ${f(report.totals.hold)}`);
console.log(`BUY NOW only  analysis ${f(report.buyNowOnly.analysis)} | simple ${f(report.buyNowOnly.simple)} | hold ${f(report.buyNowOnly.hold)}`);
console.log(`forced WAIT*  analysis ${f(report.forcedOnly.analysis)} | simple ${f(report.forcedOnly.simple)} | hold ${f(report.forcedOnly.hold)}`);
console.log(`Report: ${file}`);
process.exit(0);
