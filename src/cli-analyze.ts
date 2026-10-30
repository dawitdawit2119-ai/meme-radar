import { analyzeToken } from "./analyze.ts";

// Usage: npm run analyze -- <token mint address>
const token = process.argv[2];
if (!token) {
  console.error("Usage: npm run analyze -- <token mint address>");
  process.exit(1);
}

const short = (s: string) => `${s.slice(0, 4)}…${s.slice(-4)}`;
const sci = (n: number | null) => (n === null ? "?" : n.toExponential(3));

const a = await analyzeToken(token);
console.log(`\n${a.symbol} (${a.name}) on ${a.dex}  ${a.url}`);
console.log(`Price ${sci(a.priceSol)} SOL ($${a.priceUsd}) | Liquidity $${Math.round(a.liqUsd).toLocaleString()} (${a.solReserve.toFixed(1)} SOL) | MC $${Math.round(a.marketCap).toLocaleString()}`);
console.log(`Last ${a.window.minutes} min: ${a.window.trades} trades, buys ${a.window.buySol.toFixed(2)} SOL vs sells ${a.window.sellSol.toFixed(2)} SOL, ${a.window.uniqueBuyers} buyers`);
console.log(`Top 10 wallets: ${Number.isFinite(a.top10Pct) ? a.top10Pct.toFixed(1) + "%" : "unknown"} of supply\n`);

console.log("Big holders:");
for (const h of a.holders) {
  const p = h.profile;
  console.log(
    `  ${short(h.owner)} ${h.pctSupply.toFixed(2).padStart(5)}%  entry ${sci(h.avgCost)}  now ${h.xNow ? h.xNow.toFixed(2) + "x" : "?"}  ` +
      `${p && p.sampleTokens > 0 ? `${p.type}, usually sells ${(p.firstSellFraction * 100).toFixed(0)}% at ${p.firstSellMultiple.toFixed(2)}x (n=${p.sampleTokens})` : "no completed trades seen (crowd default: all at ~0.93x)"}` +
      `  next sell ~${sci(h.nextSellPrice)}`,
  );
}

console.log("\nSell-wall map (price in SOL, x from now, SOL to be sold, est. drop):");
for (const w of a.walls) {
  console.log(`  ${sci(w.price)}  ${(w.price / a.priceSol).toFixed(2)}x  ${w.sol.toFixed(2)} SOL  -${w.dropPct.toFixed(0)}%  ${w.matters ? "<== WALL" : ""}`);
}

console.log(`\nPlan: entry ${sci(a.plan.entry)} | take-profit ${sci(a.plan.takeProfit)} (${a.plan.upsideX.toFixed(2)}x) | stop ${sci(a.plan.stopLoss)}`);
console.log(`\n>>> ${a.signal.action}: ${a.signal.why}`);
console.log(`Score: ${a.score.score}/100${a.score.rejected ? `  REJECTED: ${a.score.rejected}` : ""}`);
for (const r of a.score.reasons) console.log(`  - ${r}`);
if (a.rpcNote) console.log(`Note: ${a.rpcNote}`);
