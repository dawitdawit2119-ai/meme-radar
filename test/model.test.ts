import assert from "node:assert/strict";
import { test } from "node:test";
import { buildWalls, expectedSells, makePlan, priceDropPct, reserveAt, scoreCoin, type Holder } from "../src/model.ts";
import type { WalletProfile } from "../src/wallets.ts";

test("price impact: $5k sell into a pool with $25k on the SOL side drops ~31%", () => {
  assert.equal(Math.round(priceDropPct(5000, 25000)), 31);
  assert.equal(priceDropPct(0, 100), 0);
});

test("SOL reserve grows with sqrt(price) in a constant-product pool", () => {
  assert.equal(reserveAt(4, 1, 100), 200);
});

const profile = (p: Partial<WalletProfile>): WalletProfile => ({
  owner: "w",
  sampleTokens: 10,
  firstSellMultiple: 2,
  firstSellFraction: 0.5,
  avgSellMultiple: 3,
  holdMinutes: 30,
  winRate: 0.6,
  realizedPnlSol: 1,
  type: "2x taker",
  confidence: 1,
  ...p,
});

const holder = (h: Partial<Holder>): Holder => ({
  owner: "w",
  tokens: 1000,
  avgCost: 1,
  soldShare: 0,
  profile: profile({}),
  source: "top holder",
  ...h,
});

test("a confident 2x taker: half at 2x, the rest at 3x", () => {
  const s = expectedSells(holder({}), 1.2);
  assert.deepEqual(
    s.map((x) => [x.kind, x.price, x.tokens]),
    [
      ["first take-profit", 2, 500],
      ["rest", 3, 500],
    ],
  );
});

test("no history falls back to the measured crowd habit: the whole bag at ~0.93x; unknown entry gives no intents", () => {
  const s = expectedSells(holder({ profile: null }), 0.5);
  assert.deepEqual(s.map((x) => [x.kind, x.price, x.tokens]), [["first take-profit", 0.93, 1000]]);
  // a crowd holder in profit is already past that exit: pressure sits at the current price
  assert.equal(expectedSells(holder({ profile: null }), 1.2)[0]?.kind, "overdue");
  assert.equal(expectedSells(holder({ avgCost: null }), 1).length, 0);
});

test("a holder past their usual target is 'overdue' at the current price", () => {
  const s = expectedSells(holder({}), 2.5);
  assert.equal(s[0]?.kind, "overdue");
  assert.equal(s[0]?.price, 2.5);
});

test("bots in profit exit at the current price", () => {
  const s = expectedSells(holder({ profile: profile({ type: "bot/sniper" }) }), 1.1);
  assert.deepEqual(s.map((x) => x.kind), ["bot exit"]);
});

test("plan takes profit just below the first wall that matters", () => {
  const intents = [
    { owner: "a", price: 2, tokens: 10, kind: "first take-profit" as const }, // 20 SOL into ~141 SOL reserve: ~25% drop
    { owner: "b", price: 1.3, tokens: 0.1, kind: "first take-profit" as const }, // tiny: does not matter
  ];
  const walls = buildWalls(intents, 1, 100, 20);
  const plan = makePlan(walls, 1, { tpBufferPct: 5, stopLossPct: 25 });
  assert.ok(plan.firstWall);
  assert.ok(Math.abs(plan.firstWall.price - 2) / 2 < 0.03);
  assert.ok(plan.upsideX > 1.85 && plan.upsideX < 1.95);
  assert.equal(plan.stopLoss, 0.75);
});

test("score rejects mint authority and heavy pressure at the current price", () => {
  const plan = makePlan([], 1, { tpBufferPct: 5, stopLossPct: 25 });
  const base = {
    plan,
    liqUsd: 50000,
    minLiqUsd: 15000,
    buySol: 10,
    sellSol: 5,
    uniqueBuyers: 30,
    top10Pct: 25,
    knownEntryShare: 0.8,
    avgConfidence: 0.5,
    mintAuthority: false,
    freezeAuthority: false,
    wallDropPct: 20,
    minUpsideX: 1.3,
  };
  assert.ok(scoreCoin(base).score > 50);
  assert.ok(scoreCoin({ ...base, mintAuthority: true }).rejected);
  assert.ok(scoreCoin({ ...base, plan: { ...plan, imminentDropPct: 30 } }).rejected);
});
