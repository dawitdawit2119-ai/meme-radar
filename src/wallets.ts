import { db } from "./db.ts";
import { fetchManyParsed, legPrice, legSide, signaturesFor, type ParsedTx } from "./swaps.ts";

// A wallet's selling habits, learned from its own past trades:
// "at what multiple of their entry do they take profit, how much, and how fast?"

export interface SellEvent {
  multiple: number; // sell price / average cost at that moment
  fraction: number; // share of the bag sold in this sell
  minutesHeld: number; // since first buy of that token
}

export interface TokenRound {
  mint: string;
  firstBuyAt: number; // unix seconds
  costSol: number;
  proceedsSol: number;
  sells: SellEvent[];
}

export type WalletType = "bot/sniper" | "quick dumper" | "2x taker" | "runner" | "unknown";

export interface WalletProfile {
  owner: string;
  sampleTokens: number; // tokens with at least one buy and one sell seen
  firstSellMultiple: number; // median
  firstSellFraction: number; // median share sold at the first sell
  avgSellMultiple: number; // median of each token's size-weighted sell multiple
  holdMinutes: number; // median minutes from first buy to first sell
  winRate: number; // share of tokens sold above cost
  realizedPnlSol: number;
  type: WalletType;
  confidence: number; // 0..1, grows with sample size
}

const median = (xs: number[]) => {
  if (xs.length === 0) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? (s[m] as number) : ((s[m - 1] as number) + (s[m] as number)) / 2;
};

/** Replays one owner's trades per token: running average cost, and each sell's multiple. */
export function replayRounds(owner: string, txs: ParsedTx[]): TokenRound[] {
  const byMint = new Map<string, { tokens: number; cost: number; firstBuy: number; round: TokenRound }>();
  const sorted = [...txs].sort((a, b) => a.time - b.time);
  for (const tx of sorted) {
    for (const leg of tx.legs) {
      if (leg.owner !== owner) continue;
      const side = legSide(leg);
      if (!side) continue;
      let st = byMint.get(leg.mint);
      if (side === "buy") {
        if (!st) {
          st = { tokens: 0, cost: 0, firstBuy: tx.time, round: { mint: leg.mint, firstBuyAt: tx.time, costSol: 0, proceedsSol: 0, sells: [] } };
          byMint.set(leg.mint, st);
        }
        st.tokens += leg.tokenDelta;
        st.cost += -leg.solDelta;
        st.round.costSol += -leg.solDelta;
      } else {
        if (!st || st.tokens <= 0) continue; // bought before our history window: entry unknown
        const sold = Math.min(-leg.tokenDelta, st.tokens);
        const avgCost = st.cost / st.tokens;
        const fraction = sold / st.tokens;
        st.round.sells.push({
          multiple: legPrice(leg) / avgCost,
          fraction,
          minutesHeld: (tx.time - st.firstBuy) / 60,
        });
        st.round.proceedsSol += leg.solDelta;
        st.cost *= 1 - fraction;
        st.tokens -= sold;
      }
    }
  }
  return [...byMint.values()].map((s) => s.round);
}

export function classify(p: Omit<WalletProfile, "type" | "confidence" | "owner">): WalletType {
  if (p.sampleTokens < 3) return "unknown";
  if (p.holdMinutes < 3) return "bot/sniper";
  if (p.firstSellMultiple < 1.5) return "quick dumper";
  if (p.firstSellMultiple < 2.6) return "2x taker";
  return "runner";
}

export function buildProfile(owner: string, rounds: TokenRound[]): WalletProfile {
  const sold = rounds.filter((r) => r.sells.length > 0);
  const first = sold.map((r) => r.sells[0] as SellEvent);
  const weighted = sold.map((r) => {
    const w = r.sells.reduce((a, s) => a + s.fraction, 0);
    return r.sells.reduce((a, s) => a + s.multiple * s.fraction, 0) / (w || 1);
  });
  const base = {
    sampleTokens: sold.length,
    firstSellMultiple: median(first.map((s) => s.multiple)),
    firstSellFraction: median(first.map((s) => s.fraction)),
    avgSellMultiple: median(weighted),
    holdMinutes: median(first.map((s) => s.minutesHeld)),
    winRate: sold.length ? sold.filter((r, i) => (weighted[i] as number) > 1).length / sold.length : 0,
    realizedPnlSol: sold.reduce((a, r) => {
      // each fraction is of what was left, so the share sold overall is 1 - Π(1 - f)
      const soldShare = 1 - r.sells.reduce((x, s) => x * (1 - s.fraction), 1);
      return a + r.proceedsSol - r.costSol * soldShare;
    }, 0),
  };
  return { owner, ...base, type: classify(base), confidence: Math.min(1, sold.length / 10) };
}

const PROFILE_TTL_MS = 12 * 3600_000;

export async function getProfile(owner: string, historyTx: number): Promise<WalletProfile> {
  const row = db.prepare("SELECT json, updated_at FROM wallet_profiles WHERE owner = ?").get(owner) as
    | { json: string; updated_at: number }
    | undefined;
  if (row && Date.now() - row.updated_at < PROFILE_TTL_MS) return JSON.parse(row.json) as WalletProfile;

  const sigs = await signaturesFor(owner, historyTx);
  const txs = await fetchManyParsed(sigs.map((s) => s.signature));
  const profile = buildProfile(owner, replayRounds(owner, txs));
  db.prepare(
    "INSERT INTO wallet_profiles (owner, json, updated_at) VALUES (?, ?, ?) ON CONFLICT(owner) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at",
  ).run(owner, JSON.stringify(profile), Date.now());
  return profile;
}
