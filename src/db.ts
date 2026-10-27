import { mkdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

mkdirSync("data", { recursive: true });

export const db = new DatabaseSync(process.env.DB_PATH || "data/radar.db");

db.exec(`
PRAGMA journal_mode = WAL;
-- the app, the tracker and the backtest can run at once: wait for a lock instead of failing
PRAGMA busy_timeout = 10000;

-- Parsed transactions are immutable, so caching them saves most of the free RPC budget:
-- wallet histories and pool histories overlap heavily.
CREATE TABLE IF NOT EXISTS tx_cache (
  sig TEXT PRIMARY KEY,
  json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS wallet_profiles (
  owner TEXT PRIMARY KEY,
  json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS analyses (
  token TEXT PRIMARY KEY,
  score REAL NOT NULL,
  json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS positions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token TEXT NOT NULL,
  symbol TEXT NOT NULL,
  pair TEXT NOT NULL,
  decimals INTEGER NOT NULL,
  mode TEXT NOT NULL,              -- paper | live
  status TEXT NOT NULL,            -- open | closed
  entry_price REAL NOT NULL,       -- SOL per token
  tokens REAL NOT NULL,            -- UI units
  cost_sol REAL NOT NULL,
  tp REAL NOT NULL,
  sl REAL NOT NULL,
  watch_json TEXT NOT NULL,        -- big holders whose selling triggers an exit
  opened_at INTEGER NOT NULL,
  buy_sig TEXT,
  closed_at INTEGER,
  exit_price REAL,
  proceeds_sol REAL,
  exit_reason TEXT,
  sell_sig TEXT
);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  level TEXT NOT NULL,
  message TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS rpc_usage (
  day TEXT PRIMARY KEY,
  calls INTEGER NOT NULL
);
`);

export function logEvent(level: "info" | "warn" | "trade" | "error", message: string): void {
  db.prepare("INSERT INTO events (at, level, message) VALUES (?, ?, ?)").run(Date.now(), level, message);
  const tag = level === "error" ? "ERR " : level === "warn" ? "WARN" : level === "trade" ? "TRAD" : "INFO";
  console.log(`${new Date().toISOString()} ${tag} ${message}`);
}
