import { analyzeToken, type Analysis } from "./analyze.ts";
import { config } from "./config.ts";
import { db, logEvent } from "./db.ts";
import { bestSolPairs, discoverTokens, pairsForTokens, type Pair } from "./dexscreener.ts";
import { rpcBudgetLeft } from "./rpc.ts";
import { tryEnter } from "./trader.ts";

// Two stages so the free RPC budget goes to coins worth it:
//   1. cheap filter on DEX Screener numbers only (free, no RPC)
//   2. full wallet analysis for the best few

export interface Candidate {
  token: string;
  symbol: string;
  quick: number;
  liqUsd: number;
  volH1: number;
  buyRatioH1: number;
  pairAgeMin: number;
}

export const scanState = { lastScanAt: 0, running: false, lastCandidates: [] as Candidate[], lastError: "" };

export function quickScore(p: Pair): number {
  const t = p.txns?.h1;
  const buyRatio = t && t.buys + t.sells > 0 ? t.buys / (t.buys + t.sells) : 0.5;
  const liq = p.liquidity?.usd ?? 0;
  const turnover = liq > 0 ? (p.volume?.h1 ?? 0) / liq : 0;
  const m5 = p.priceChange?.m5 ?? 0;
  const h1 = p.priceChange?.h1 ?? 0;
  let s = Math.max(0, Math.min(1, (buyRatio - 0.4) / 0.3)) * 40;
  s += Math.min(1, turnover) * 30;
  s += m5 >= 0 && m5 <= 25 ? 15 : 0; // rising, but not a vertical candle
  s += h1 > 400 ? -20 : 0; // already ran too far
  s += Math.max(0, Math.min(1, Math.log10(liq / config.minLiqUsd))) * 15;
  return Math.round(s);
}

export function prefilter(p: Pair): boolean {
  const liq = p.liquidity?.usd ?? 0;
  const ageMin = p.pairCreatedAt ? (Date.now() - p.pairCreatedAt) / 60000 : 0;
  return (
    liq >= config.minLiqUsd &&
    ageMin >= config.minPairAgeMin &&
    ageMin <= config.maxPairAgeHours * 60 &&
    (p.volume?.h1 ?? 0) > 0
  );
}

const recentlyAnalyzed = (token: string) =>
  db.prepare("SELECT 1 FROM analyses WHERE token = ? AND updated_at > ?").get(token, Date.now() - 15 * 60_000) !== undefined;

export async function scanOnce(): Promise<void> {
  if (scanState.running) return;
  scanState.running = true;
  try {
    const tokens = await discoverTokens();
    const best = bestSolPairs(await pairsForTokens(tokens));
    const ranked = [...best.values()]
      .filter(prefilter)
      .map((p) => ({ p, quick: quickScore(p) }))
      .sort((a, b) => b.quick - a.quick);

    scanState.lastCandidates = ranked.slice(0, 25).map(({ p, quick }) => ({
      token: p.baseToken.address,
      symbol: p.baseToken.symbol,
      quick,
      liqUsd: p.liquidity?.usd ?? 0,
      volH1: p.volume?.h1 ?? 0,
      buyRatioH1: p.txns?.h1 ? p.txns.h1.buys / Math.max(1, p.txns.h1.buys + p.txns.h1.sells) : 0,
      pairAgeMin: p.pairCreatedAt ? (Date.now() - p.pairCreatedAt) / 60000 : 0,
    }));
    logEvent("info", `Scan: ${tokens.length} tokens found, ${ranked.length} pass the filter`);

    let deep = 0;
    for (const { p } of ranked) {
      if (deep >= config.deepPerScan) break;
      if (recentlyAnalyzed(p.baseToken.address)) continue;
      if (!rpcBudgetLeft()) {
        logEvent("warn", "Daily RPC budget used up: deep analysis paused until tomorrow (RPC_DAILY_LIMIT)");
        break;
      }
      deep++;
      let a: Analysis;
      try {
        a = await analyzeToken(p.baseToken.address, p);
      } catch (err) {
        logEvent("warn", `Analyze ${p.baseToken.symbol} failed: ${(err as Error).message}`);
        continue;
      }
      logEvent(
        "info",
        `${a.symbol}: score ${a.score.score}${a.score.rejected ? ` (rejected: ${a.score.rejected})` : ""}, target ${a.plan.upsideX.toFixed(2)}x`,
      );
      await tryEnter(a).catch((err) => logEvent("error", `Buy ${a.symbol} failed: ${(err as Error).message}`));
    }
    scanState.lastError = "";
  } catch (err) {
    scanState.lastError = (err as Error).message;
    logEvent("error", `Scan failed: ${(err as Error).message}`);
  } finally {
    scanState.lastScanAt = Date.now();
    scanState.running = false;
  }
}
