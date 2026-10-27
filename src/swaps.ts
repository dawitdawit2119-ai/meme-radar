import { WSOL } from "./config.ts";
import { db } from "./db.ts";
import { mapLimit, rpc } from "./rpc.ts";

// Turns a raw Solana transaction into "legs": for each signer, how many of each token they
// gained/lost and how much SOL they paid/received. This works for every DEX (pump.fun,
// PumpSwap, Raydium, Meteora, Orca, Jupiter routes) because it only reads balance changes.

export interface Leg {
  owner: string;
  mint: string;
  tokenDelta: number; // UI units; + = received
  solDelta: number; // SOL; + = received (fee and token-account rent backed out)
}

export interface ParsedTx {
  sig: string;
  time: number; // unix seconds
  failed: boolean;
  legs: Leg[];
}

const ATA_RENT_LAMPORTS = 2_039_280;

interface TokenBalance {
  accountIndex: number;
  mint: string;
  owner?: string;
  uiTokenAmount: { amount: string; decimals: number };
}

export interface RawTx {
  blockTime: number | null;
  meta: {
    err: unknown;
    fee: number;
    preBalances: number[];
    postBalances: number[];
    preTokenBalances?: TokenBalance[];
    postTokenBalances?: TokenBalance[];
  } | null;
  transaction: {
    signatures: string[];
    message: { accountKeys: { pubkey: string; signer: boolean }[] };
  };
}

const toUi = (raw: string, decimals: number) => Number(raw) / 10 ** decimals;

export function parseTx(sig: string, tx: RawTx): ParsedTx {
  const time = tx.blockTime ?? 0;
  const meta = tx.meta;
  if (!meta) return { sig, time, failed: true, legs: [] };
  if (meta.err) return { sig, time, failed: true, legs: [] };

  const keys = tx.transaction.message.accountKeys;
  const signers = new Set(keys.filter((k) => k.signer).map((k) => k.pubkey));

  const sol = new Map<string, number>(); // lamports
  keys.forEach((k, i) => {
    if (!k.signer) return;
    let d = (meta.postBalances[i] ?? 0) - (meta.preBalances[i] ?? 0);
    if (i === 0) d += meta.fee; // fee is a cost of sending, not of the trade
    sol.set(k.pubkey, (sol.get(k.pubkey) ?? 0) + d);
  });

  // token deltas per owner|mint, plus rent for token accounts opened/closed by signers
  const tok = new Map<string, { owner: string; mint: string; delta: number }>();
  const pre = meta.preTokenBalances ?? [];
  const post = meta.postTokenBalances ?? [];
  const preIdx = new Set(pre.map((b) => b.accountIndex));
  const postIdx = new Set(post.map((b) => b.accountIndex));
  const add = (b: TokenBalance, sign: 1 | -1) => {
    if (!b.owner || !signers.has(b.owner)) return;
    const key = `${b.owner}|${b.mint}`;
    const cur = tok.get(key) ?? { owner: b.owner, mint: b.mint, delta: 0 };
    cur.delta += sign * toUi(b.uiTokenAmount.amount, b.uiTokenAmount.decimals);
    tok.set(key, cur);
  };
  for (const b of post) {
    add(b, 1);
    if (!preIdx.has(b.accountIndex) && b.owner && signers.has(b.owner) && b.mint !== WSOL) {
      sol.set(b.owner, (sol.get(b.owner) ?? 0) + ATA_RENT_LAMPORTS); // opened: rent is refundable, not a cost
    }
  }
  for (const b of pre) {
    add(b, -1);
    if (!postIdx.has(b.accountIndex) && b.owner && signers.has(b.owner) && b.mint !== WSOL) {
      sol.set(b.owner, (sol.get(b.owner) ?? 0) - ATA_RENT_LAMPORTS); // closed: rent came back
    }
  }

  // wrapped SOL that stays in a persistent account counts as SOL
  for (const t of tok.values()) {
    if (t.mint === WSOL) sol.set(t.owner, (sol.get(t.owner) ?? 0) + t.delta * 1e9);
  }

  const legs: Leg[] = [];
  for (const t of tok.values()) {
    if (t.mint === WSOL || Math.abs(t.delta) < 1e-12) continue;
    legs.push({ owner: t.owner, mint: t.mint, tokenDelta: t.delta, solDelta: (sol.get(t.owner) ?? 0) / 1e9 });
  }
  return { sig, time, failed: false, legs };
}

// Token-2022 accounts (newer pump.fun coins) cost a different rent than the classic one backed
// out above, so a plain transfer can leave a few thousandths of a SOL that look like a trade.
// Anything under this is rent/fee noise, not a buy or sell.
export const MIN_TRADE_SOL = 0.003;

/** A leg is a trade when tokens and SOL moved in opposite directions. */
export function legSide(leg: Leg): "buy" | "sell" | null {
  if (leg.tokenDelta > 0 && leg.solDelta <= -MIN_TRADE_SOL) return "buy";
  if (leg.tokenDelta < 0 && leg.solDelta >= MIN_TRADE_SOL) return "sell";
  return null; // transfer, airdrop, rent noise, or token-for-token route
}

export function legPrice(leg: Leg): number {
  return Math.abs(leg.solDelta) / Math.abs(leg.tokenDelta);
}

// ---------- fetching with cache ----------

const getCached = db.prepare("SELECT json FROM tx_cache WHERE sig = ?");
const putCached = db.prepare("INSERT OR IGNORE INTO tx_cache (sig, json) VALUES (?, ?)");

export async function fetchParsed(sig: string): Promise<ParsedTx | null> {
  const hit = getCached.get(sig) as { json: string } | undefined;
  if (hit) return JSON.parse(hit.json) as ParsedTx;
  const raw = await rpc<RawTx | null>("getTransaction", [
    sig,
    { encoding: "jsonParsed", maxSupportedTransactionVersion: 0, commitment: "confirmed" },
  ]);
  if (!raw) return null;
  const parsed = parseTx(sig, raw);
  putCached.run(sig, JSON.stringify(parsed));
  return parsed;
}

export interface SigInfo {
  signature: string;
  blockTime: number | null;
  err: unknown;
}

/** Signatures touching `address`, newest first, until `limit` or older than `sinceUnix`. */
export async function signaturesFor(address: string, limit: number, sinceUnix = 0): Promise<SigInfo[]> {
  const out: SigInfo[] = [];
  let before: string | undefined;
  while (out.length < limit) {
    const page = await rpc<SigInfo[]>("getSignaturesForAddress", [
      address,
      { limit: Math.min(1000, limit - out.length), before, commitment: "confirmed" },
    ]);
    if (page.length === 0) break;
    for (const s of page) {
      if (sinceUnix && s.blockTime && s.blockTime < sinceUnix) return out;
      if (!s.err) out.push(s);
    }
    before = page[page.length - 1]?.signature;
    if (page.length < 1000) break;
  }
  return out;
}

export async function fetchManyParsed(sigs: string[]): Promise<ParsedTx[]> {
  const res = await mapLimit(sigs, 6, (s) => fetchParsed(s).catch(() => null));
  return res.filter((t): t is ParsedTx => t !== null && !t.failed);
}
