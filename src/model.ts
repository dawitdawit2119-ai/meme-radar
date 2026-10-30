import type { WalletProfile } from "./wallets.ts";

// Pure math, no network: where big holders are likely to sell, how hard each sell would hit
// the price, and what that means for entry, take-profit and stop-loss.

export interface Holder {
  owner: string;
  tokens: number; // current balance (UI units)
  avgCost: number | null; // SOL per token they paid, null = unknown (transfer / bought before history)
  soldShare: number; // share of their position in this coin already sold (0..1)
  profile: WalletProfile | null;
  source: "top holder" | "recent buyer";
}

export interface SellIntent {
  owner: string;
  price: number; // SOL per token
  tokens: number;
  kind: "first take-profit" | "rest" | "overdue" | "bot exit";
}

export interface WallLevel {
  price: number;
  sol: number; // SOL that would be sold into the pool at this level
  dropPct: number; // estimated instant price drop
  holders: number;
  matters: boolean;
}

/**
 * Habit used when a wallet has little history. Measured, not assumed: the walk-forward backtest
 * (data/backtest-1793128485901.json, 9 wallets, 65 unseen coins) found the crowd's first sell at
 * a median 0.93x of cost, selling the whole bag at once. The old "half at 2x, rest at 3x" guess
 * was within 30% only 8% of the time; this crowd value was within 30% 52% of the time.
 */
export const PRIOR = { firstSellMultiple: 0.93, firstSellFraction: 1, avgSellMultiple: 1.2 };

/**
 * Constant-product pool (x*y=k): selling tokens worth `sellSol` at the current price into a
 * pool holding `solReserve` SOL moves the price to p / (1 + sellSol/solReserve)^2.
 */
export function priceDropPct(sellSol: number, solReserve: number): number {
  if (solReserve <= 0) return 100;
  return (1 - 1 / (1 + sellSol / solReserve) ** 2) * 100;
}

/** In a constant-product pool the SOL side grows with the square root of the price. */
export function reserveAt(price: number, p0: number, solReserve0: number): number {
  return solReserve0 * Math.sqrt(price / p0);
}

const blend = (observed: number, prior: number, conf: number) =>
  Number.isFinite(observed) && observed > 0 ? conf * observed + (1 - conf) * prior : prior;

/** Predicted habit: first take-profit multiple and size, then where the rest goes. */
export function habitTargets(prof: WalletProfile | null): { m1: number; f1: number; m2: number } {
  const conf = prof?.confidence ?? 0;
  const m1 = blend(prof?.firstSellMultiple ?? NaN, PRIOR.firstSellMultiple, conf);
  const f1 = Math.min(1, Math.max(0.1, blend(prof?.firstSellFraction ?? NaN, PRIOR.firstSellFraction, conf)));
  const m2 = Math.max(m1 * 1.1, blend(prof?.avgSellMultiple ?? NaN, PRIOR.avgSellMultiple, conf));
  return { m1, f1, m2 };
}

export function expectedSells(h: Holder, p0: number): SellIntent[] {
  if (h.avgCost === null || h.avgCost <= 0 || h.tokens <= 0) return [];
  const prof = h.profile;

  if (prof?.type === "bot/sniper" && p0 > h.avgCost) {
    return [{ owner: h.owner, price: p0, tokens: h.tokens, kind: "bot exit" }];
  }

  const { m1, f1, m2 } = habitTargets(prof);

  // Already took first profit in this coin? Then only the "rest" level is left.
  const raw: SellIntent[] =
    h.soldShare > 0.05
      ? [{ owner: h.owner, price: h.avgCost * m2, tokens: h.tokens, kind: "rest" }]
      : [
          { owner: h.owner, price: h.avgCost * m1, tokens: h.tokens * f1, kind: "first take-profit" },
          { owner: h.owner, price: h.avgCost * m2, tokens: h.tokens * (1 - f1), kind: "rest" },
        ];
  // A target below the current price means they are past their usual exit: selling could come any moment.
  return raw.filter((s) => s.tokens > 0).map((s) => (s.price <= p0 ? { ...s, price: p0, kind: "overdue" } : s));
}

/** Groups sell intents into ~5% price bands and estimates each band's price impact. */
export function buildWalls(intents: SellIntent[], p0: number, solReserve0: number, wallDropPct: number): WallLevel[] {
  const band = Math.log(1.05);
  const groups = new Map<number, { price: number; sol: number; owners: Set<string> }>();
  for (const s of intents) {
    const key = s.price <= p0 ? 0 : Math.max(1, Math.round(Math.log(s.price / p0) / band));
    const g = groups.get(key) ?? { price: p0 * Math.exp(key * band), sol: 0, owners: new Set() };
    g.sol += s.tokens * s.price;
    g.owners.add(s.owner);
    groups.set(key, g);
  }
  return [...groups.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, g]) => {
      const dropPct = priceDropPct(g.sol, reserveAt(g.price, p0, solReserve0));
      return { price: g.price, sol: g.sol, dropPct, holders: g.owners.size, matters: dropPct >= wallDropPct };
    });
}

export interface TradePlan {
  entry: number;
  takeProfit: number;
  stopLoss: number;
  upsideX: number;
  imminentDropPct: number; // pressure sitting at the current price right now
  firstWall: WallLevel | null;
  wallKnown: boolean;
}

export function makePlan(
  walls: WallLevel[],
  p0: number,
  opts: { tpBufferPct: number; stopLossPct: number; defaultUpsideX?: number },
): TradePlan {
  const imminent = walls.find((w) => w.price <= p0 * 1.0001);
  const firstWall = walls.find((w) => w.price > p0 * 1.02 && w.matters) ?? null;
  const takeProfit = firstWall ? firstWall.price * (1 - opts.tpBufferPct / 100) : p0 * (opts.defaultUpsideX ?? 1.3);
  return {
    entry: p0,
    takeProfit,
    stopLoss: p0 * (1 - opts.stopLossPct / 100),
    upsideX: takeProfit / p0,
    imminentDropPct: imminent?.dropPct ?? 0,
    firstWall,
    wallKnown: firstWall !== null,
  };
}

export interface ScoreInput {
  plan: TradePlan;
  liqUsd: number;
  minLiqUsd: number;
  buySol: number;
  sellSol: number;
  uniqueBuyers: number;
  top10Pct: number; // share of supply in the 10 largest non-pool wallets
  knownEntryShare: number; // share of tracked holder balance whose entry we know
  avgConfidence: number; // balance-weighted profile confidence
  mintAuthority: boolean;
  freezeAuthority: boolean;
  wallDropPct: number;
  minUpsideX: number;
}

export type RejectKind = "safety" | "liquidity" | "pressure" | "upside";

export interface Score {
  score: number;
  rejected: string | null;
  rejectKind?: RejectKind;
  reasons: string[];
}

const clamp01 = (x: number) => Math.max(0, Math.min(1, x));

export function scoreCoin(i: ScoreInput): Score {
  const reasons: string[] = [];
  const reject = (kind: RejectKind, why: string): Score => ({ score: 0, rejected: why, rejectKind: kind, reasons: [why] });

  if (i.mintAuthority) return reject("safety", "Developer can still mint new tokens");
  if (i.freezeAuthority) return reject("safety", "Developer can freeze wallets (honeypot risk)");
  if (i.liqUsd < i.minLiqUsd) return reject("liquidity", `Liquidity $${Math.round(i.liqUsd)} is below the minimum`);
  if (i.plan.imminentDropPct >= i.wallDropPct)
    return reject("pressure", `Holders already past their usual exit could drop the price ~${i.plan.imminentDropPct.toFixed(0)}% now`);
  if (i.plan.upsideX < i.minUpsideX)
    return reject("upside", `First sell wall is only ${i.plan.upsideX.toFixed(2)}x away`);

  const upside = clamp01((Math.min(i.plan.upsideX, 3) - 1) / 2) * 35;
  reasons.push(`Room to first sell wall: ${i.plan.upsideX.toFixed(2)}x${i.plan.wallKnown ? "" : " (no wall found, default target)"}`);

  const flow = i.buySol + i.sellSol > 0 ? i.buySol / (i.buySol + i.sellSol) : 0.5;
  const momentum = clamp01((flow - 0.45) / 0.25) * 16 + clamp01(i.uniqueBuyers / 40) * 4;
  reasons.push(`Buy share of recent volume: ${(flow * 100).toFixed(0)}%, ${i.uniqueBuyers} unique buyers`);

  const liquidity = clamp01(Math.log10(i.liqUsd / i.minLiqUsd)) * 15;
  reasons.push(`Liquidity $${Math.round(i.liqUsd).toLocaleString()}`);

  const known10 = Number.isFinite(i.top10Pct);
  const spread = known10 ? clamp01((60 - i.top10Pct) / 40) * 15 : 5;
  reasons.push(known10 ? `Top 10 wallets hold ${i.top10Pct.toFixed(0)}% of supply` : "Top 10 share unknown (holder list unavailable)");

  const knowledge = (i.knownEntryShare * 0.6 + i.avgConfidence * 0.4) * 15;
  reasons.push(`Entry known for ${(i.knownEntryShare * 100).toFixed(0)}% of big-holder tokens`);

  const pressure = Math.min(15, i.plan.imminentDropPct * 0.75);
  if (pressure > 0) reasons.push(`Sell pressure sitting at current price: ~${i.plan.imminentDropPct.toFixed(0)}% drop`);

  const score = Math.max(0, Math.min(100, upside + momentum + liquidity + spread + knowledge - pressure));
  return { score: Math.round(score), rejected: null, reasons };
}

export interface EntrySignal {
  action: "BUY NOW" | "WAIT" | "AVOID";
  maxEntry: number; // highest price (SOL) that still leaves MIN_UPSIDE_X to the take-profit
  why: string;
}

/** Turns score + plan into one instruction: buy now (up to a price), wait for something, or stay away. */
export function entrySignal(s: Score, plan: TradePlan, minScore: number, minUpsideX: number): EntrySignal {
  const maxEntry = plan.takeProfit / minUpsideX;
  const pctBelow = (1 - maxEntry / plan.entry) * 100;
  if (s.rejectKind === "safety" || s.rejectKind === "liquidity") return { action: "AVOID", maxEntry, why: s.rejected ?? "" };
  if (s.rejectKind === "pressure")
    return { action: "WAIT", maxEntry, why: "Wait: holders past their usual exit may dump first. Re-check after they sell." };
  if (s.rejectKind === "upside")
    return { action: "WAIT", maxEntry, why: `Wait for a dip to ${maxEntry.toExponential(3)} SOL (${pctBelow.toFixed(0)}% lower): too close to the sell wall now` };
  if (s.score < minScore) return { action: "WAIT", maxEntry, why: `Score ${s.score} is below ${minScore}: not enough edge yet` };
  return { action: "BUY NOW", maxEntry, why: `Buy up to ${maxEntry.toExponential(3)} SOL, sell at ${plan.takeProfit.toExponential(3)} (just under the first wall)` };
}
