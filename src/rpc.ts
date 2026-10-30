import { config } from "./config.ts";
import { db } from "./db.ts";

// One shared, rate-limited JSON-RPC client. Every call is counted per UTC day so the
// scanner can stop before it burns the free plan's monthly credits.

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let nextSlot = 0;
async function takeSlot(): Promise<void> {
  const gap = 1000 / config.rpcRps;
  const now = Date.now();
  const at = Math.max(now, nextSlot);
  nextSlot = at + gap;
  if (at > now) await sleep(at - now);
}

const today = () => new Date().toISOString().slice(0, 10);

function countCall(): void {
  db.prepare(
    "INSERT INTO rpc_usage (day, calls) VALUES (?, 1) ON CONFLICT(day) DO UPDATE SET calls = calls + 1",
  ).run(today());
}

export function rpcCallsToday(): number {
  const row = db.prepare("SELECT calls FROM rpc_usage WHERE day = ?").get(today()) as { calls: number } | undefined;
  return row?.calls ?? 0;
}

export function rpcBudgetLeft(): boolean {
  return rpcCallsToday() < config.rpcDailyLimit;
}

/** "fetch failed" alone says nothing; the cause (ECONNRESET, ENOTFOUND, UND_ERR_SOCKET…) does. */
export function errText(err: unknown): string {
  const e = err as Error & { cause?: { code?: string; message?: string } };
  const cause = e?.cause ? ` (${[e.cause.code, e.cause.message].filter(Boolean).join(": ")})` : "";
  return `${e?.message ?? String(err)}${cause}`;
}

export class RpcError extends Error {
  constructor(message: string, readonly code?: number) {
    super(message);
  }
}

export async function rpc<T>(method: string, params: unknown[]): Promise<T> {
  let attempt = 0;
  for (;;) {
    await takeSlot();
    countCall();
    let res: Response;
    try {
      res = await fetch(config.rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      if (++attempt > 4) throw new RpcError(`${method}: network error ${errText(err)}`);
      await sleep(500 * 2 ** attempt);
      continue;
    }
    if (res.status === 429 || res.status >= 500) {
      if (++attempt > 5) throw new RpcError(`${method}: HTTP ${res.status} after retries`, res.status);
      await sleep(700 * 2 ** attempt);
      continue;
    }
    const body = (await res.json()) as { result?: T; error?: { code: number; message: string } };
    if (body.error) {
      // -32429 / 429 inside the JSON body is also rate limiting.
      if ((body.error.code === 429 || body.error.code === -32429) && ++attempt <= 5) {
        await sleep(700 * 2 ** attempt);
        continue;
      }
      throw new RpcError(`${method}: ${body.error.message}`, body.error.code);
    }
    return body.result as T;
  }
}

/** Run fn over items with at most `limit` in flight. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await fn(items[idx] as T);
    }
  });
  await Promise.all(workers);
  return out;
}
