import { appendFileSync } from "node:fs";
import { analyzeToken } from "./analyze.ts";
import { bestPairFor, bestSolPairs, discoverTokens, pairsForTokens } from "./dexscreener.ts";
import { habitTargets } from "./model.ts";
import { rpc } from "./rpc.ts";
import { prefilter, quickScore } from "./scanner.ts";
import { fetchManyParsed, legPrice, legSide, signaturesFor } from "./swaps.ts";

// Live check of the prediction: write down where N big holders SHOULD take profit,
// then watch them and record where they REALLY sell.
//
// Usage: npm run track -- [token|auto] [count=5] [minutes=90]

const [tokenArg, countArg, minutesArg] = process.argv.slice(2);
const COUNT = Number(countArg) || 5;
const MINUTES = Number(minutesArg) || 90;

const short = (s: string) => `${s.slice(0, 4)}…${s.slice(-4)}`;
const ts = () => new Date().toISOString().slice(11, 19);

async function pickToken(): Promise<string> {
  const best = bestSolPairs(await pairsForTokens(await discoverTokens()));
  const top = [...best.values()].filter(prefilter).sort((a, b) => quickScore(b) - quickScore(a))[0];
  if (!top) throw new Error("No coin passes the filter right now");
  return top.baseToken.address;
}

const token = !tokenArg || tokenArg === "auto" ? await pickToken() : tokenArg;
const a = await analyzeToken(token);
const out = `data/track-${a.symbol.replace(/\W/g, "")}-${Date.now()}.jsonl`;
const log = (o: Record<string, unknown>) => appendFileSync(out, JSON.stringify({ at: Date.now(), ...o }) + "\n");

// Prefer holders with a learned habit, not bots, whose predicted exit is closest (most likely to happen while we watch).
const chosen = a.holders
  .filter((h) => h.avgCost !== null && h.profile?.type !== "bot/sniper")
  .map((h) => {
    const t = habitTargets(h.profile);
    return { ...h, m1: t.m1, f1: t.f1, target: (h.avgCost as number) * t.m1 };
  })
  .sort((x, y) => {
    const learned = Number((y.profile?.sampleTokens ?? 0) >= 3) - Number((x.profile?.sampleTokens ?? 0) >= 3);
    return learned || Math.abs(Math.log(x.target / a.priceSol)) - Math.abs(Math.log(y.target / a.priceSol));
  })
  .slice(0, COUNT);

if (chosen.length === 0) {
  console.log("No holder with a known entry to track on this coin.");
  process.exit(0);
}

console.log(`[${ts()}] Tracking ${chosen.length} holders of ${a.symbol} for ${MINUTES} min. Price ${a.priceSol.toExponential(3)} SOL. Log: ${out}`);
const tracked = [];
for (const h of chosen) {
  const accts = await rpc<{ value: { pubkey: string }[] }>("getTokenAccountsByOwner", [h.owner, { mint: token }, { encoding: "jsonParsed" }]);
  const habit = h.profile && h.profile.sampleTokens > 0 ? `${h.profile.type}, n=${h.profile.sampleTokens}` : "no history: 2x default";
  console.log(
    `  PREDICT ${short(h.owner)} holds ${h.pctSupply.toFixed(2)}%, entry ${(h.avgCost as number).toExponential(3)} (now ${h.xNow?.toFixed(2)}x) → sells ${(h.f1 * 100).toFixed(0)}% at ${h.m1.toFixed(2)}x = ${h.target.toExponential(3)} (${(h.target / a.priceSol).toFixed(2)}x from now) [${habit}]`,
  );
  log({ kind: "predict", owner: h.owner, avgCost: h.avgCost, m1: h.m1, f1: h.f1, target: h.target, price: a.priceSol, profile: h.profile });
  tracked.push({ ...h, accounts: accts.value.map((v) => v.pubkey), seen: new Set<string>(), sells: [] as { price: number; multiple: number; fraction: number; at: number }[], startTokens: h.tokens });
}

const start = Math.floor(Date.now() / 1000);
let maxPrice = a.priceSol;
let minPrice = a.priceSol;
let lastStatus = 0;

for (let minute = 0; minute < MINUTES; minute++) {
  await new Promise((r) => setTimeout(r, 60_000));
  const pair = await bestPairFor(token).catch(() => undefined);
  const price = pair ? Number(pair.priceNative) : NaN;
  if (Number.isFinite(price)) {
    maxPrice = Math.max(maxPrice, price);
    minPrice = Math.min(minPrice, price);
    log({ kind: "price", price });
  }

  for (const h of tracked) {
    for (const acct of h.accounts) {
      const sigs = (await signaturesFor(acct, 25, start).catch(() => [])).filter((s) => !h.seen.has(s.signature));
      sigs.forEach((s) => h.seen.add(s.signature));
      for (const tx of await fetchManyParsed(sigs.map((s) => s.signature))) {
        for (const leg of tx.legs) {
          if (leg.owner !== h.owner || leg.mint !== token) continue;
          const side = legSide(leg);
          if (side === "sell") {
            const p = legPrice(leg);
            const multiple = p / (h.avgCost as number);
            const fraction = -leg.tokenDelta / h.startTokens;
            h.sells.push({ price: p, multiple, fraction, at: tx.time });
            const verdict = Math.abs(Math.log(multiple / h.m1)) < Math.log(1.3) ? "MATCH (within ±30%)" : multiple < h.m1 ? "EARLIER than predicted" : "LATER than predicted";
            console.log(`[${ts()}] SELL ${short(h.owner)} sold ${(fraction * 100).toFixed(0)}% at ${multiple.toFixed(2)}x (predicted ${h.m1.toFixed(2)}x) → ${verdict}`);
            log({ kind: "sell", owner: h.owner, price: p, multiple, fraction, predicted: h.m1, verdict, sig: tx.sig });
          } else if (side === "buy") {
            console.log(`[${ts()}] BUY  ${short(h.owner)} added ${leg.tokenDelta.toExponential(2)} tokens at ${(legPrice(leg) / (h.avgCost as number)).toFixed(2)}x of old entry`);
            log({ kind: "buy", owner: h.owner, price: legPrice(leg), sig: tx.sig });
          }
        }
      }
    }
  }

  if (Date.now() - lastStatus > 15 * 60_000 && Number.isFinite(price)) {
    lastStatus = Date.now();
    const row = tracked.map((h) => `${short(h.owner)} ${(price / (h.avgCost as number)).toFixed(2)}x/${h.m1.toFixed(2)}x`).join("  ");
    console.log(`[${ts()}] min ${minute + 1}: price ${(price / a.priceSol).toFixed(2)}x of start | holder now/target: ${row}`);
  }
}

console.log(`\n=== ${a.symbol}: ${MINUTES} min, price range ${(minPrice / a.priceSol).toFixed(2)}x – ${(maxPrice / a.priceSol).toFixed(2)}x of start ===`);
for (const h of tracked) {
  const first = h.sells[0];
  const reached = maxPrice >= h.target * 0.95;
  let result: string;
  if (first) {
    const ok = Math.abs(Math.log(first.multiple / h.m1)) < Math.log(1.3);
    result = `first sold at ${first.multiple.toFixed(2)}x vs predicted ${h.m1.toFixed(2)}x → ${ok ? "MATCH" : first.multiple < h.m1 ? "EARLY" : "LATE"}`;
  } else {
    result = reached
      ? `price reached their ${h.m1.toFixed(2)}x target but they did NOT sell → MISS`
      : `no sell; price never reached their ${h.m1.toFixed(2)}x target → consistent (untested)`;
  }
  console.log(`  ${short(h.owner)}: ${result}`);
  log({ kind: "result", owner: h.owner, result });
}
