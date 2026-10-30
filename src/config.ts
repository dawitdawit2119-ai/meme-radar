import { existsSync, readFileSync } from "node:fs";

// Minimal .env reader: KEY=value, full-line and trailing " # comments" allowed.
function loadEnv(path: string): void {
  if (!existsSync(path)) return;
  for (const raw of readFileSync(path, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).replace(/\s+#.*$/, "").trim();
    if (/^(["']).*\1$/.test(value)) value = value.slice(1, -1);
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

loadEnv(".env");

const str = (k: string, d: string) => process.env[k] || d;
const num = (k: string, d: number) => {
  const v = process.env[k];
  if (!v) return d;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`${k} must be a number, got "${v}"`);
  return n;
};
const bool = (k: string, d: boolean) => {
  const v = process.env[k];
  return v ? v.toLowerCase() === "true" : d;
};

export const config = {
  rpcUrl: str("RPC_URL", "https://api.mainnet-beta.solana.com"),
  rpcRps: num("RPC_RPS", 8),
  rpcDailyLimit: num("RPC_DAILY_LIMIT", 30000),

  scanIntervalMin: num("SCAN_INTERVAL_MIN", 10),
  deepPerScan: num("DEEP_PER_SCAN", 2),
  windowMin: num("WINDOW_MIN", 60),
  minLiqUsd: num("MIN_LIQ_USD", 15000),
  minPairAgeMin: num("MIN_PAIR_AGE_MIN", 15),
  maxPairAgeHours: num("MAX_PAIR_AGE_HOURS", 72),
  topHolders: num("TOP_HOLDERS", 12),
  walletHistoryTx: num("WALLET_HISTORY_TX", 60),
  maxPairTx: num("MAX_PAIR_TX", 200),

  minScore: num("MIN_SCORE", 70),
  wallDropPct: num("WALL_DROP_PCT", 20),
  tpBufferPct: num("TP_BUFFER_PCT", 5),
  minUpsideX: num("MIN_UPSIDE_X", 1.3),
  stopLossPct: num("STOP_LOSS_PCT", 25),
  maxHoldMin: num("MAX_HOLD_MIN", 60),
  holderDumpExitPct: num("HOLDER_DUMP_EXIT_PCT", 30),
  defaultTpX: num("DEFAULT_TP_X", 1.3),
  exitCheckSec: num("EXIT_CHECK_SEC", 3),
  priceStaleSec: num("PRICE_STALE_SEC", 30),

  liveTrading: bool("LIVE_TRADING", false),
  privateKey: str("PRIVATE_KEY", ""),
  tradeSizeSol: num("TRADE_SIZE_SOL", 0.05),
  maxOpenPositions: num("MAX_OPEN_POSITIONS", 2),
  dailyLossLimitSol: num("DAILY_LOSS_LIMIT_SOL", 0.2),
  slippageBps: num("SLIPPAGE_BPS", 300),
  priorityFeeMaxLamports: num("PRIORITY_FEE_MAX_LAMPORTS", 200000),
  jupApi: str("JUP_API", "https://lite-api.jup.ag/swap/v1"),
  jupApiKey: str("JUP_API_KEY", ""),

  port: num("PORT", 4600),
};

export type Config = typeof config;

export const WSOL = "So11111111111111111111111111111111111111112";
