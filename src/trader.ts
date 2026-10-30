import { Connection, Keypair, VersionedTransaction } from "@solana/web3.js";
import bs58 from "bs58";
import type { Analysis } from "./analyze.ts";
import { config, WSOL } from "./config.ts";
import { db, logEvent } from "./db.ts";
import { errText, rpc } from "./rpc.ts";
import { fetchManyParsed, legSide, signaturesFor } from "./swaps.ts";

// Auto-trader. Paper mode (default) uses real Jupiter quotes but never sends a transaction.
// Live mode signs with a burner wallet from PRIVATE_KEY. Both share the same rules.

export interface Position {
  id: number;
  token: string;
  symbol: string;
  pair: string;
  decimals: number;
  mode: "paper" | "live";
  status: "open" | "closed";
  entry_price: number;
  tokens: number;
  cost_sol: number;
  tp: number;
  sl: number;
  watch_json: string;
  opened_at: number;
  buy_sig: string | null;
  closed_at: number | null;
  exit_price: number | null;
  proceeds_sol: number | null;
  exit_reason: string | null;
  sell_sig: string | null;
}

export const state = {
  paused: false,
  lastPrice: new Map<number, { priceSol: number; valueSol: number; at: number }>(),
  lastPriceError: new Map<number, string>(),
  /** Open positions whose exit rules are running blind (no fresh price). Shown in red on the dashboard. */
  priceAlarm: [] as { id: number; symbol: string; ageSec: number; error: string | null }[],
};

// ---------- wallet ----------

let keypair: Keypair | null = null;
function wallet(): Keypair {
  if (keypair) return keypair;
  const k = config.privateKey.trim();
  if (!k) throw new Error("LIVE_TRADING=true but PRIVATE_KEY is empty");
  const bytes = k.startsWith("[") ? Uint8Array.from(JSON.parse(k) as number[]) : bs58.decode(k);
  keypair = Keypair.fromSecretKey(bytes);
  return keypair;
}

export function walletAddress(): string | null {
  if (!config.liveTrading) return null;
  try {
    return wallet().publicKey.toBase58();
  } catch {
    return null;
  }
}

export async function solBalance(): Promise<number | null> {
  const addr = walletAddress();
  if (!addr) return null;
  const res = await rpc<{ value: number }>("getBalance", [addr]);
  return res.value / 1e9;
}

let conn: Connection | null = null;
const connection = () => (conn ??= new Connection(config.rpcUrl, "confirmed"));

// ---------- Jupiter ----------

interface Quote {
  inAmount: string;
  outAmount: string;
  priceImpactPct: string;
  [k: string]: unknown;
}

function jupHeaders(): Record<string, string> {
  const h: Record<string, string> = { "content-type": "application/json" };
  if (config.jupApiKey) h["x-api-key"] = config.jupApiKey;
  return h;
}

/** One retry on network errors, 429 and 5xx, with a short timeout so a hung socket can't stall exits. */
export async function quote(inputMint: string, outputMint: string, amountRaw: bigint): Promise<Quote> {
  const url = `${config.jupApi}/quote?inputMint=${inputMint}&outputMint=${outputMint}&amount=${amountRaw}&slippageBps=${config.slippageBps}`;
  for (let attempt = 1; ; attempt++) {
    let res: Response;
    try {
      res = await fetch(url, { headers: jupHeaders(), signal: AbortSignal.timeout(8_000) });
    } catch (err) {
      if (attempt >= 2) throw new Error(`Jupiter quote: ${errText(err)}`);
      await new Promise((r) => setTimeout(r, 500));
      continue;
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 2) {
      await new Promise((r) => setTimeout(r, 1000));
      continue;
    }
    if (!res.ok) throw new Error(`Jupiter quote HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return (await res.json()) as Quote;
  }
}

async function executeSwap(q: Quote): Promise<string> {
  const kp = wallet();
  const res = await fetch(`${config.jupApi}/swap`, {
    method: "POST",
    headers: jupHeaders(),
    body: JSON.stringify({
      quoteResponse: q,
      userPublicKey: kp.publicKey.toBase58(),
      wrapAndUnwrapSol: true,
      dynamicComputeUnitLimit: true,
      prioritizationFeeLamports: {
        priorityLevelWithMaxLamports: { maxLamports: config.priorityFeeMaxLamports, priorityLevel: "veryHigh" },
      },
    }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`Jupiter swap HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const body = (await res.json()) as { swapTransaction: string; lastValidBlockHeight: number };
  const tx = VersionedTransaction.deserialize(Buffer.from(body.swapTransaction, "base64"));
  tx.sign([kp]);
  const c = connection();
  const sig = await c.sendRawTransaction(tx.serialize(), { skipPreflight: true, maxRetries: 3 });
  const conf = await c.confirmTransaction(
    { signature: sig, blockhash: tx.message.recentBlockhash, lastValidBlockHeight: body.lastValidBlockHeight },
    "confirmed",
  );
  if (conf.value.err) throw new Error(`Swap failed on-chain: ${JSON.stringify(conf.value.err)} (${sig})`);
  return sig;
}

async function tokenBalanceRaw(mint: string): Promise<bigint> {
  const res = await rpc<{ value: { account: { data: { parsed: { info: { tokenAmount: { amount: string } } } } } }[] }>(
    "getTokenAccountsByOwner",
    [wallet().publicKey.toBase58(), { mint }, { encoding: "jsonParsed" }],
  );
  return res.value.reduce((s, a) => s + BigInt(a.account.data.parsed.info.tokenAmount.amount), 0n);
}

// ---------- rules ----------

export const openPositions = () =>
  db.prepare("SELECT * FROM positions WHERE status = 'open' ORDER BY opened_at").all() as unknown as Position[];

function todayPnl(): number {
  const start = new Date();
  start.setUTCHours(0, 0, 0, 0);
  const row = db
    .prepare("SELECT COALESCE(SUM(proceeds_sol - cost_sol), 0) AS pnl FROM positions WHERE status = 'closed' AND closed_at >= ?")
    .get(start.getTime()) as { pnl: number };
  return row.pnl;
}

export function canBuy(): string | null {
  if (state.paused) return "paused";
  if (openPositions().length >= config.maxOpenPositions) return "max open positions reached";
  const pnl = todayPnl();
  if (pnl <= -config.dailyLossLimitSol) return `daily loss limit hit (${pnl.toFixed(3)} SOL)`;
  return null;
}

/**
 * Buys when the analysis says BUY NOW. `force` (paper mode only) buys whatever the signal says,
 * so experiments can compare the signal's picks against its rejects. Returns the position id.
 */
export async function tryEnter(a: Analysis, opts: { force?: boolean } = {}): Promise<number | null> {
  const force = opts.force === true && !config.liveTrading;
  const blocked = canBuy();
  if (blocked) return null;
  if (a.signal.action === "AVOID") {
    logEvent("info", `Skip ${a.symbol}: AVOID (${a.signal.why}); even a forced buy never overrides this`);
    return null;
  }
  if (!force && (a.score.rejected || a.score.score < config.minScore)) return null;
  if (Date.now() - a.analyzedAt > 5 * 60_000) return null;
  const recent = db
    .prepare("SELECT 1 FROM positions WHERE token = ? AND opened_at > ?")
    .get(a.token, Date.now() - 6 * 3600_000);
  if (recent) return null; // no re-buying the same coin within 6h

  const lamports = BigInt(Math.round(config.tradeSizeSol * 1e9));
  const q = await quote(WSOL, a.token, lamports);
  const tokens = Number(q.outAmount) / 10 ** a.decimals;
  const fillPrice = config.tradeSizeSol / tokens;
  if (fillPrice > a.priceSol * 1.1) {
    logEvent("info", `Skip ${a.symbol}: price ran ${((fillPrice / a.priceSol - 1) * 100).toFixed(0)}% since analysis`);
    return null;
  }
  if (!force && fillPrice > a.signal.maxEntry) {
    logEvent("info", `Skip ${a.symbol}: fill ${fillPrice.toExponential(3)} is above the max entry ${a.signal.maxEntry.toExponential(3)}`);
    return null;
  }

  let sig: string | null = null;
  let held = tokens;
  if (config.liveTrading) {
    sig = await executeSwap(q);
    held = Number(await tokenBalanceRaw(a.token)) / 10 ** a.decimals || tokens;
  }
  const entry = config.tradeSizeSol / held;
  const res = db.prepare(
    `INSERT INTO positions (token, symbol, pair, decimals, mode, status, entry_price, tokens, cost_sol, tp, sl, watch_json, opened_at, buy_sig)
     VALUES (?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    a.token,
    a.symbol,
    a.pair,
    a.decimals,
    config.liveTrading ? "live" : "paper",
    entry,
    held,
    config.tradeSizeSol,
    a.plan.takeProfit,
    entry * (1 - config.stopLossPct / 100),
    JSON.stringify(a.watch),
    Date.now(),
    sig,
  );
  logEvent(
    "trade",
    `BUY ${a.symbol} (${config.liveTrading ? "LIVE" : "paper"}${force ? ", forced" : ""}) ${config.tradeSizeSol} SOL @ ${entry.toExponential(3)} | TP ${a.plan.takeProfit.toExponential(3)} (${(a.plan.takeProfit / entry).toFixed(2)}x) | ${a.signal.action}, score ${a.score.score}`,
  );
  return Number(res.lastInsertRowid);
}

// Two loops (and the dashboard) can decide to sell the same position at once; only one may.
const exiting = new Set<number>();

export async function exitPosition(p: Position, reason: string): Promise<void> {
  if (exiting.has(p.id)) return;
  exiting.add(p.id);
  try {
    const row = db.prepare("SELECT status FROM positions WHERE id = ?").get(p.id) as { status: string } | undefined;
    if (row?.status !== "open") return;
    const raw = config.liveTrading && p.mode === "live" ? await tokenBalanceRaw(p.token) : BigInt(Math.floor(p.tokens * 10 ** p.decimals));
    let proceeds = 0;
    let sig: string | null = null;
    if (raw > 0n) {
      const q = await quote(p.token, WSOL, raw);
      proceeds = Number(q.outAmount) / 1e9;
      if (p.mode === "live") sig = await executeSwap(q);
    }
    const exitPrice = p.tokens > 0 ? proceeds / p.tokens : 0;
    db.prepare(
      "UPDATE positions SET status = 'closed', closed_at = ?, exit_price = ?, proceeds_sol = ?, exit_reason = ?, sell_sig = ? WHERE id = ?",
    ).run(Date.now(), exitPrice, proceeds, reason, sig, p.id);
    const pnl = proceeds - p.cost_sol;
    logEvent("trade", `SELL ${p.symbol} (${p.mode}) ${reason} | ${proceeds.toFixed(4)} SOL | PnL ${pnl >= 0 ? "+" : ""}${pnl.toFixed(4)} SOL (${((proceeds / p.cost_sol - 1) * 100).toFixed(1)}%)`);
  } finally {
    exiting.delete(p.id);
  }
}

// ---------- monitor ----------
//
// Two independent loops, so a slow one can never delay a sell:
//   fast loop (every EXIT_CHECK_SEC): one Jupiter quote per position -> take-profit / stop-loss / max hold
//   dump loop (every 60 s):           RPC scan of the pool for tracked big holders selling

const seenSigs = new Map<number, Set<string>>();
const soldByWatched = new Map<number, Map<string, number>>();

async function holderDumping(p: Position): Promise<string | null> {
  const watch = JSON.parse(p.watch_json) as { owner: string; tokens: number }[];
  if (watch.length === 0) return null;
  const seen = seenSigs.get(p.id) ?? new Set<string>();
  seenSigs.set(p.id, seen);
  const sold = soldByWatched.get(p.id) ?? new Map<string, number>();
  soldByWatched.set(p.id, sold);

  const sigs = await signaturesFor(p.pair, 60, Math.floor(p.opened_at / 1000));
  const fresh = sigs.map((s) => s.signature).filter((s) => !seen.has(s));
  fresh.forEach((s) => seen.add(s));
  const txs = await fetchManyParsed(fresh);
  const watched = new Map(watch.map((w) => [w.owner, w.tokens]));
  for (const tx of txs) {
    for (const leg of tx.legs) {
      if (leg.mint !== p.token || !watched.has(leg.owner) || legSide(leg) !== "sell") continue;
      sold.set(leg.owner, (sold.get(leg.owner) ?? 0) - leg.tokenDelta);
    }
  }
  for (const [owner, qty] of sold) {
    const bag = watched.get(owner) ?? 0;
    if (bag > 0 && (qty / bag) * 100 >= config.holderDumpExitPct) {
      return `big holder ${owner.slice(0, 4)}…${owner.slice(-4)} sold ${((qty / bag) * 100).toFixed(0)}% of their bag`;
    }
  }
  return null;
}

/** Price check + TP/SL/max-hold for every open position, all in parallel. */
export async function checkExitsOnce(): Promise<void> {
  const open = openPositions();
  await Promise.all(
    open.map(async (p) => {
      let priceSol: number;
      try {
        const q = await quote(p.token, WSOL, BigInt(Math.floor(p.tokens * 10 ** p.decimals)));
        const valueSol = Number(q.outAmount) / 1e9;
        priceSol = valueSol / p.tokens; // real exit price including price impact
        state.lastPrice.set(p.id, { priceSol, valueSol, at: Date.now() });
        state.lastPriceError.delete(p.id);
      } catch (err) {
        state.lastPriceError.set(p.id, errText(err));
        return;
      }
      let reason: string | null = null;
      if (priceSol >= p.tp) reason = `take-profit (${(priceSol / p.entry_price).toFixed(2)}x)`;
      else if (priceSol <= p.sl) reason = `stop-loss (-${config.stopLossPct}%)`;
      else if (Date.now() - p.opened_at > config.maxHoldMin * 60_000) reason = `max hold ${config.maxHoldMin} min`;
      if (reason) await exitPosition(p, reason).catch((err) => logEvent("error", `sell ${p.symbol} (${reason}): ${errText(err)}`));
    }),
  );
  updatePriceAlarm(open);
}

/** Raises (and logs once) when a position has had no fresh price for PRICE_STALE_SEC: its stop-loss is blind. */
function updatePriceAlarm(open: Position[]): void {
  const was = new Set(state.priceAlarm.map((a) => a.id));
  const now = Date.now();
  state.priceAlarm = open
    .map((p) => ({ p, ageSec: Math.round((now - (state.lastPrice.get(p.id)?.at ?? p.opened_at)) / 1000) }))
    .filter(({ ageSec }) => ageSec >= config.priceStaleSec)
    .map(({ p, ageSec }) => ({ id: p.id, symbol: p.symbol, ageSec, error: state.lastPriceError.get(p.id) ?? null }));
  for (const a of state.priceAlarm) {
    if (!was.has(a.id)) logEvent("error", `PRICES STALE for ${a.symbol}: no price for ${a.ageSec}s, stop-loss is blind. Last error: ${a.error ?? "none"}`);
  }
  const still = new Set(state.priceAlarm.map((a) => a.id));
  for (const id of was) {
    const p = open.find((x) => x.id === id);
    if (p && !still.has(id)) logEvent("info", `Prices back for ${p.symbol}`);
  }
}

/** Slow check: did a tracked big holder dump? Runs on its own loop so it never delays a TP/SL sell. */
export async function checkHolderDumpsOnce(): Promise<void> {
  for (const p of openPositions()) {
    try {
      const reason = await holderDumping(p);
      if (reason) await exitPosition(p, reason);
    } catch (err) {
      logEvent("error", `holder check ${p.symbol}: ${errText(err)}`);
    }
  }
}

/** Starts both monitor loops. The fast loop slows itself with more positions (~1.1 s per quote) to stay under Jupiter's free rate limit. */
export function startExitLoops(): void {
  const fast = async () => {
    try {
      await checkExitsOnce();
    } catch (err) {
      logEvent("error", `exit loop: ${errText(err)}`);
    }
    setTimeout(fast, Math.max(config.exitCheckSec * 1000, openPositions().length * 1100));
  };
  void fast();

  let dumpBusy = false;
  setInterval(async () => {
    if (dumpBusy) return;
    dumpBusy = true;
    try {
      await checkHolderDumpsOnce();
    } finally {
      dumpBusy = false;
    }
  }, 60_000);
}

export async function panicSellAll(): Promise<void> {
  state.paused = true;
  for (const p of openPositions()) {
    await exitPosition(p, "manual panic sell").catch((err) => logEvent("error", `panic sell ${p.symbol}: ${(err as Error).message}`));
  }
}
