import { PublicKey } from "@solana/web3.js";
import { config } from "./config.ts";
import { db } from "./db.ts";
import { bestPairFor, type Pair } from "./dexscreener.ts";
import {
  buildWalls,
  entrySignal,
  expectedSells,
  makePlan,
  scoreCoin,
  type EntrySignal,
  type Holder,
  type Score,
  type TradePlan,
  type WallLevel,
} from "./model.ts";
import { mapLimit, rpc } from "./rpc.ts";
import { fetchManyParsed, legSide, signaturesFor, type ParsedTx } from "./swaps.ts";
import { getProfile, type WalletProfile } from "./wallets.ts";

export interface HolderView {
  owner: string;
  source: Holder["source"];
  pctSupply: number;
  tokens: number;
  avgCost: number | null;
  xNow: number | null; // current price / their entry
  soldShare: number;
  profile: WalletProfile | null;
  nextSellPrice: number | null;
}

export interface Analysis {
  token: string;
  symbol: string;
  name: string;
  pair: string;
  dex: string;
  url: string;
  decimals: number;
  priceSol: number;
  priceUsd: number;
  liqUsd: number;
  solReserve: number;
  marketCap: number;
  pairAgeMin: number;
  window: { minutes: number; trades: number; buySol: number; sellSol: number; uniqueBuyers: number; uniqueSellers: number };
  top10Pct: number;
  holders: HolderView[];
  walls: WallLevel[];
  plan: TradePlan;
  score: Score;
  signal: EntrySignal;
  watch: { owner: string; tokens: number }[]; // big holders to watch while in a trade
  analyzedAt: number;
  rpcNote?: string;
}

interface MintInfo {
  decimals: number;
  supply: number;
  mintAuthority: string | null;
  freezeAuthority: string | null;
}

async function mintInfo(token: string): Promise<MintInfo> {
  const res = await rpc<{ value: { data: { parsed: { info: Record<string, unknown> } } } | null }>("getAccountInfo", [
    token,
    { encoding: "jsonParsed" },
  ]);
  const info = res.value?.data?.parsed?.info;
  if (!info) throw new Error("Not a token mint");
  const decimals = Number(info.decimals);
  return {
    decimals,
    supply: Number(info.supply) / 10 ** decimals,
    mintAuthority: (info.mintAuthority as string | null) ?? null,
    freezeAuthority: (info.freezeAuthority as string | null) ?? null,
  };
}

const isWallet = (owner: string) => {
  try {
    return PublicKey.isOnCurve(new PublicKey(owner).toBytes()); // pools, bonding curves and lockers are off-curve PDAs
  } catch {
    return false;
  }
};

/** Average cost and share already sold of `owner`'s current position in `mint`. */
export function positionFor(owner: string, mint: string, txs: ParsedTx[]): { avgCost: number | null; soldShare: number } {
  let tokens = 0;
  let cost = 0;
  let bought = 0;
  let sold = 0;
  for (const tx of [...txs].sort((a, b) => a.time - b.time)) {
    for (const leg of tx.legs) {
      if (leg.owner !== owner || leg.mint !== mint) continue;
      const side = legSide(leg);
      if (side === "buy") {
        tokens += leg.tokenDelta;
        cost += -leg.solDelta;
        bought += leg.tokenDelta;
      } else if (side === "sell" && tokens > 0) {
        const q = Math.min(-leg.tokenDelta, tokens);
        cost *= 1 - q / tokens;
        tokens -= q;
        sold += q;
      }
    }
  }
  if (bought <= 0 || tokens <= 0) return { avgCost: null, soldShare: 0 };
  return { avgCost: cost / tokens, soldShare: sold / bought };
}

export async function analyzeToken(token: string, knownPair?: Pair): Promise<Analysis> {
  const pair = knownPair ?? (await bestPairFor(token));
  if (!pair) throw new Error("No SOL-quoted pair on DEX Screener for this token");
  const p0 = Number(pair.priceNative);
  const solReserve = pair.liquidity?.quote ?? 0;
  const liqUsd = pair.liquidity?.usd ?? 0;
  if (!(p0 > 0) || !(solReserve > 0)) throw new Error("Pair has no price or liquidity yet");

  const mint = await mintInfo(token);

  // 1. Largest holders (wallets only, pools excluded)
  // The public RPC refuses getTokenLargestAccounts; then big holders come from recent trades only.
  let tops: { account: string; tokens: number; owner: string }[] = [];
  let holdersFromTrades = false;
  try {
    const largest = await rpc<{ value: { address: string; uiAmount: number | null }[] }>("getTokenLargestAccounts", [token]);
    const accts = largest.value.filter((a) => (a.uiAmount ?? 0) > 0);
    const ownersRes = await rpc<{ value: ({ data: { parsed: { info: { owner: string } } } } | null)[] }>(
      "getMultipleAccounts",
      [accts.map((a) => a.address), { encoding: "jsonParsed" }],
    );
    tops = accts
      .map((a, i) => ({ account: a.address, tokens: a.uiAmount ?? 0, owner: ownersRes.value[i]?.data?.parsed?.info?.owner ?? "" }))
      .filter((a) => a.owner && isWallet(a.owner));
  } catch {
    holdersFromTrades = true;
  }
  const top10Pct = holdersFromTrades ? NaN : (tops.slice(0, 10).reduce((s, a) => s + a.tokens, 0) / mint.supply) * 100;

  // 2. Recent trades through the pool
  const since = Math.floor(Date.now() / 1000) - config.windowMin * 60;
  const poolSigs = await signaturesFor(pair.pairAddress, config.maxPairTx, since);
  const poolTxs = await fetchManyParsed(poolSigs.map((s) => s.signature));
  let buySol = 0;
  let sellSol = 0;
  let trades = 0;
  const buyers = new Set<string>();
  const sellers = new Set<string>();
  const netBuySol = new Map<string, number>();
  for (const tx of poolTxs) {
    for (const leg of tx.legs) {
      if (leg.mint !== token) continue;
      const side = legSide(leg);
      if (!side) continue;
      trades++;
      if (side === "buy") {
        buySol += -leg.solDelta;
        buyers.add(leg.owner);
      } else {
        sellSol += leg.solDelta;
        sellers.add(leg.owner);
      }
      netBuySol.set(leg.owner, (netBuySol.get(leg.owner) ?? 0) - leg.solDelta);
    }
  }

  // 3. Who matters: top holders + recent buyers big relative to the pool (>= 1% of SOL side)
  const candidates = new Map<string, { tokens: number; account?: string; source: Holder["source"] }>();
  for (const t of tops.slice(0, config.topHolders)) {
    const cur = candidates.get(t.owner);
    candidates.set(t.owner, { tokens: (cur?.tokens ?? 0) + t.tokens, account: t.account, source: "top holder" });
  }
  const bigBuyers = [...netBuySol.entries()]
    .filter(([o, sol]) => sol >= solReserve * (holdersFromTrades ? 0.005 : 0.01) && !candidates.has(o) && isWallet(o))
    .sort((a, b) => b[1] - a[1])
    .slice(0, holdersFromTrades ? config.topHolders : 6);
  for (const [owner] of bigBuyers) {
    const res = await rpc<{ value: { pubkey: string; account: { data: { parsed: { info: { tokenAmount: { uiAmount: number } } } } } }[] }>(
      "getTokenAccountsByOwner",
      [owner, { mint: token }, { encoding: "jsonParsed" }],
    );
    const tokens = res.value.reduce((s, a) => s + (a.account.data.parsed.info.tokenAmount.uiAmount ?? 0), 0);
    if (tokens > 0) candidates.set(owner, { tokens, account: res.value[0]?.pubkey, source: "recent buyer" });
  }

  // 4. Each candidate's entry in this coin + selling habits across past coins
  const list = [...candidates.entries()];
  const holders = await mapLimit(list, 2, async ([owner, c]): Promise<Holder> => {
    const ownTxs = c.account
      ? await fetchManyParsed((await signaturesFor(c.account, 40)).map((s) => s.signature))
      : poolTxs;
    const pos = positionFor(owner, token, [...ownTxs, ...poolTxs]);
    const profile = await getProfile(owner, config.walletHistoryTx).catch(() => null);
    return { owner, tokens: c.tokens, avgCost: pos.avgCost, soldShare: pos.soldShare, profile, source: c.source };
  });

  // 5. Sell-wall map → plan → score
  const intents = holders.flatMap((h) => expectedSells(h, p0));
  const walls = buildWalls(intents, p0, solReserve, config.wallDropPct);
  const plan = makePlan(walls, p0, { tpBufferPct: config.tpBufferPct, stopLossPct: config.stopLossPct, defaultUpsideX: config.defaultTpX });

  const tracked = holders.reduce((s, h) => s + h.tokens, 0) || 1;
  const known = holders.filter((h) => h.avgCost !== null);
  const knownEntryShare = known.reduce((s, h) => s + h.tokens, 0) / tracked;
  const avgConfidence = holders.reduce((s, h) => s + h.tokens * (h.profile?.confidence ?? 0), 0) / tracked;

  const score = scoreCoin({
    plan,
    liqUsd,
    minLiqUsd: config.minLiqUsd,
    buySol,
    sellSol,
    uniqueBuyers: buyers.size,
    top10Pct,
    knownEntryShare,
    avgConfidence,
    mintAuthority: mint.mintAuthority !== null,
    freezeAuthority: mint.freezeAuthority !== null,
    wallDropPct: config.wallDropPct,
    minUpsideX: config.minUpsideX,
  });

  const holderViews: HolderView[] = holders
    .sort((a, b) => b.tokens - a.tokens)
    .map((h) => {
      const next = expectedSells(h, p0)[0];
      return {
        owner: h.owner,
        source: h.source,
        pctSupply: (h.tokens / mint.supply) * 100,
        tokens: h.tokens,
        avgCost: h.avgCost,
        xNow: h.avgCost ? p0 / h.avgCost : null,
        soldShare: h.soldShare,
        profile: h.profile,
        nextSellPrice: next?.price ?? null,
      };
    });

  const analysis: Analysis = {
    token,
    symbol: pair.baseToken.symbol,
    name: pair.baseToken.name,
    pair: pair.pairAddress,
    dex: pair.dexId,
    url: pair.url,
    decimals: mint.decimals,
    priceSol: p0,
    priceUsd: Number(pair.priceUsd ?? 0),
    liqUsd,
    solReserve,
    marketCap: pair.marketCap ?? pair.fdv ?? 0,
    pairAgeMin: pair.pairCreatedAt ? (Date.now() - pair.pairCreatedAt) / 60000 : 0,
    window: { minutes: config.windowMin, trades, buySol, sellSol, uniqueBuyers: buyers.size, uniqueSellers: sellers.size },
    top10Pct,
    holders: holderViews,
    walls,
    plan,
    score,
    signal: entrySignal(score, plan, config.minScore, config.minUpsideX),
    watch: known
      .filter((h) => h.profile?.type !== "bot/sniper")
      .sort((a, b) => b.tokens - a.tokens)
      .slice(0, 6)
      .map((h) => ({ owner: h.owner, tokens: h.tokens })),
    analyzedAt: Date.now(),
    rpcNote:
      [
        holdersFromTrades ? "RPC refused the holder list: big holders found from recent trades only (use a Helius key)" : "",
        poolSigs.length >= config.maxPairTx ? `Read the latest ${config.maxPairTx} pool trades only (MAX_PAIR_TX)` : "",
      ]
        .filter(Boolean)
        .join(" · ") || undefined,
  };

  db.prepare(
    "INSERT INTO analyses (token, score, json, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(token) DO UPDATE SET score = excluded.score, json = excluded.json, updated_at = excluded.updated_at",
  ).run(token, score.score, JSON.stringify(analysis), analysis.analyzedAt);
  return analysis;
}
