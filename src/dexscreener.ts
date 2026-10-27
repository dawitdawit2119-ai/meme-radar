import { WSOL } from "./config.ts";

// Free DEX Screener API (no key). Used for discovery, liquidity, price and market cap.
// Limits: ~60 req/min on the profile/boost endpoints, ~300 req/min on pair endpoints.

const BASE = "https://api.dexscreener.com";

export interface Pair {
  chainId: string;
  dexId: string;
  url: string;
  pairAddress: string;
  baseToken: { address: string; name: string; symbol: string };
  quoteToken: { address: string; symbol: string };
  priceNative: string;
  priceUsd?: string;
  txns?: Record<"m5" | "h1" | "h6" | "h24", { buys: number; sells: number }>;
  volume?: Partial<Record<"m5" | "h1" | "h6" | "h24", number>>;
  priceChange?: Partial<Record<"m5" | "h1" | "h6" | "h24", number>>;
  liquidity?: { usd?: number; base?: number; quote?: number };
  marketCap?: number;
  fdv?: number;
  pairCreatedAt?: number;
  boosts?: { active?: number };
}

async function get<T>(path: string): Promise<T> {
  const res = await fetch(BASE + path, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`dexscreener ${path}: HTTP ${res.status}`);
  return (await res.json()) as T;
}

/** Solana token addresses currently surfacing on DEX Screener (profiles, boosts, takeovers). */
export async function discoverTokens(): Promise<string[]> {
  const lists = await Promise.allSettled([
    get<{ chainId: string; tokenAddress: string }[]>("/token-profiles/latest/v1"),
    get<{ chainId: string; tokenAddress: string }[]>("/token-boosts/latest/v1"),
    get<{ chainId: string; tokenAddress: string }[]>("/token-boosts/top/v1"),
    get<{ chainId: string; tokenAddress: string }[]>("/community-takeovers/latest/v1"),
  ]);
  const set = new Set<string>();
  for (const l of lists) {
    if (l.status !== "fulfilled" || !Array.isArray(l.value)) continue;
    for (const t of l.value) if (t.chainId === "solana") set.add(t.tokenAddress);
  }
  return [...set];
}

/** All pairs for up to 30 tokens per call. */
export async function pairsForTokens(tokens: string[]): Promise<Pair[]> {
  const out: Pair[] = [];
  for (let i = 0; i < tokens.length; i += 30) {
    const chunk = tokens.slice(i, i + 30);
    out.push(...(await get<Pair[]>(`/tokens/v1/solana/${chunk.join(",")}`)));
  }
  return out;
}

/** The deepest SOL-quoted pair for each token (our price and liquidity source). */
export function bestSolPairs(pairs: Pair[]): Map<string, Pair> {
  const best = new Map<string, Pair>();
  for (const p of pairs) {
    if (p.chainId !== "solana" || p.quoteToken.address !== WSOL) continue;
    const cur = best.get(p.baseToken.address);
    if (!cur || (p.liquidity?.usd ?? 0) > (cur.liquidity?.usd ?? 0)) best.set(p.baseToken.address, p);
  }
  return best;
}

export async function bestPairFor(token: string): Promise<Pair | undefined> {
  return bestSolPairs(await pairsForTokens([token])).get(token);
}
