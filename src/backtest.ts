import { writeFileSync } from "node:fs";
import { PublicKey } from "@solana/web3.js";
import { bestSolPairs, discoverTokens, pairsForTokens } from "./dexscreener.ts";
import { habitTargets } from "./model.ts";

/** The original "everyone sells at 2x" assumption, kept as a baseline to beat. */
const OLD_GUESS_X = 2;
import { rpcCallsToday } from "./rpc.ts";
import { prefilter, quickScore } from "./scanner.ts";
import { fetchManyParsed, legSide, signaturesFor } from "./swaps.ts";
import { buildProfile, replayRounds, type TokenRound } from "./wallets.ts";

// Does "learn a wallet's habit from its past" actually predict its next exits?
// For each active wallet: learn from its OLDER coins, predict its NEWER coins, compare with
// what it really did, and compare against the dumb guess "everyone sells at 2x".
//
// Usage: npm run backtest -- [wallets=25] [historyTx=150] [coins=4]

const [walletsArg, historyArg, coinsArg] = process.argv.slice(2).map(Number);
const MAX_WALLETS = walletsArg || 25;
const HISTORY = historyArg || 150;
const COINS = coinsArg || 4;
const MIN_ROUNDS = 6;

const isWallet = (o: string) => {
  try {
    return PublicKey.isOnCurve(new PublicKey(o).toBytes());
  } catch {
    return false;
  }
};
const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length === 0 ? NaN : s.length % 2 ? (s[m] as number) : ((s[m - 1] as number) + (s[m] as number)) / 2;
};
const logErr = (pred: number, actual: number) => Math.abs(Math.log(pred / actual));
const pct = (x: number) => `${(x * 100).toFixed(0)}%`;

const callsAtStart = rpcCallsToday();

// 1. Active wallets from the coins the scanner likes right now
const best = bestSolPairs(await pairsForTokens(await discoverTokens()));
const coins = [...best.values()].filter(prefilter).sort((a, b) => quickScore(b) - quickScore(a)).slice(0, COINS);
console.log(`Coins: ${coins.map((c) => c.baseToken.symbol).join(", ")}`);

const traderCount = new Map<string, number>();
for (const c of coins) {
  const sigs = await signaturesFor(c.pairAddress, 150, Math.floor(Date.now() / 1000) - 3600);
  for (const tx of await fetchManyParsed(sigs.map((s) => s.signature))) {
    for (const leg of tx.legs) {
      if (leg.mint === c.baseToken.address && legSide(leg) && isWallet(leg.owner)) {
        traderCount.set(leg.owner, (traderCount.get(leg.owner) ?? 0) + 1);
      }
    }
  }
}
const wallets = [...traderCount.keys()].slice(0, MAX_WALLETS * 2);
console.log(`Found ${traderCount.size} active wallets, reading history of up to ${wallets.length}…`);

// 2. Walk-forward test per wallet
interface Case {
  owner: string;
  type: string;
  predicted: number;
  actual: number;
  predictedFrac: number;
  actualFrac: number;
}
const cases: Case[] = [];
const trainFirstSells: number[] = [];
const perWallet: { owner: string; type: string; rounds: number; spread: number }[] = [];

for (const owner of wallets) {
  if (perWallet.length >= MAX_WALLETS) break;
  const sigs = await signaturesFor(owner, HISTORY);
  const rounds = replayRounds(owner, await fetchManyParsed(sigs.map((s) => s.signature)))
    .filter((r) => r.sells.length > 0)
    .sort((a, b) => a.firstBuyAt - b.firstBuyAt);
  if (rounds.length < MIN_ROUNDS) continue;

  const split = Math.floor((rounds.length * 2) / 3);
  const train: TokenRound[] = rounds.slice(0, split);
  const test = rounds.slice(split);
  const profile = buildProfile(owner, train);
  const t = habitTargets(profile);
  train.forEach((r) => trainFirstSells.push(r.sells[0]!.multiple));

  const firsts = rounds.map((r) => r.sells[0]!.multiple);
  const q1 = median(firsts.filter((x) => x <= median(firsts)));
  const q3 = median(firsts.filter((x) => x >= median(firsts)));
  perWallet.push({ owner, type: profile.type, rounds: rounds.length, spread: q3 / q1 });

  for (const r of test) {
    const s = r.sells[0]!;
    cases.push({ owner, type: profile.type, predicted: t.m1, actual: s.multiple, predictedFrac: t.f1, actualFrac: s.fraction });
  }
  process.stdout.write(`  ${owner.slice(0, 4)}…  ${rounds.length} coins, ${profile.type}, learned ${t.m1.toFixed(2)}x\n`);
}

if (cases.length === 0) {
  console.log("No wallet had enough completed coins in its history. Try a larger historyTx.");
  process.exit(0);
}

// 3. Scores
const popMedian = median(trainFirstSells);
const within = (xs: number[]) => xs.filter((e) => e < Math.log(1.3)).length / xs.length;
const modelErr = cases.map((c) => logErr(c.predicted, c.actual));
const priorErr = cases.map((c) => logErr(OLD_GUESS_X, c.actual));
const popErr = cases.map((c) => logErr(popMedian, c.actual));
const soldEarly = cases.filter((c) => c.actual < c.predicted * 0.95).length / cases.length;
const fracErr = median(cases.map((c) => Math.abs(c.predictedFrac - c.actualFrac)));

const types = [...new Set(cases.map((c) => c.type))];
const summary = {
  at: new Date().toISOString(),
  coins: coins.map((c) => c.baseToken.symbol),
  walletsTested: perWallet.length,
  testCoins: cases.length,
  actualFirstSellMedian: median(cases.map((c) => c.actual)),
  model: { medianErrPct: (Math.exp(median(modelErr)) - 1) * 100, within30: within(modelErr) },
  guess2x: { medianErrPct: (Math.exp(median(priorErr)) - 1) * 100, within30: within(priorErr) },
  guessCrowd: { multiple: popMedian, medianErrPct: (Math.exp(median(popErr)) - 1) * 100, within30: within(popErr) },
  soldEarlierThanPredicted: soldEarly,
  sizeErrMedian: fracErr,
  walletSpreadMedian: median(perWallet.map((w) => w.spread)),
  byType: types.map((ty) => {
    const cs = cases.filter((c) => c.type === ty);
    return {
      type: ty,
      cases: cs.length,
      modelWithin30: within(cs.map((c) => logErr(c.predicted, c.actual))),
      guess2xWithin30: within(cs.map((c) => logErr(OLD_GUESS_X, c.actual))),
    };
  }),
  rpcCalls: rpcCallsToday() - callsAtStart,
  perWallet,
  cases,
};
writeFileSync(`data/backtest-${Date.now()}.json`, JSON.stringify(summary, null, 2));

console.log(`\n=== Walk-forward backtest: ${summary.walletsTested} wallets, ${summary.testCoins} unseen coins ===`);
console.log(`Real first-sell multiple (median): ${summary.actualFirstSellMedian.toFixed(2)}x`);
console.log(`                         median error   within ±30%`);
console.log(`Habit model              ${summary.model.medianErrPct.toFixed(0).padStart(5)}%         ${pct(summary.model.within30)}`);
console.log(`Guess "everyone 2x"      ${summary.guess2x.medianErrPct.toFixed(0).padStart(5)}%         ${pct(summary.guess2x.within30)}`);
console.log(`Guess "crowd ${popMedian.toFixed(2)}x"     ${summary.guessCrowd.medianErrPct.toFixed(0).padStart(5)}%         ${pct(summary.guessCrowd.within30)}`);
console.log(`Sold EARLIER than predicted: ${pct(soldEarly)} (these are the dangerous misses: the wall comes before our take-profit)`);
console.log(`Size of first sell: off by ${pct(fracErr)} of the bag (median)`);
console.log(`Wallet consistency: a typical wallet's exits vary ${summary.walletSpreadMedian.toFixed(2)}x between its low and high quartile`);
for (const b of summary.byType) console.log(`  ${b.type.padEnd(13)} ${String(b.cases).padStart(4)} cases  model ${pct(b.modelWithin30)} vs 2x-guess ${pct(b.guess2xWithin30)} within ±30%`);
console.log(`RPC calls used: ${summary.rpcCalls}`);
