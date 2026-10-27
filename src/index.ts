import { config } from "./config.ts";
import { logEvent } from "./db.ts";
import { scanOnce } from "./scanner.ts";
import { startServer } from "./server.ts";
import { monitorOnce, walletAddress } from "./trader.ts";

if (config.liveTrading && !walletAddress()) {
  console.error("LIVE_TRADING=true but PRIVATE_KEY is missing or invalid. Fix .env or set LIVE_TRADING=false.");
  process.exit(1);
}
if (config.rpcUrl.includes("api.mainnet-beta.solana.com")) {
  console.warn("Using the public Solana RPC: deep analysis will hit rate limits. Put a free Helius URL in RPC_URL.");
}

logEvent(
  "info",
  `Started in ${config.liveTrading ? `LIVE mode, wallet ${walletAddress()}` : "PAPER mode (no real money)"}; trade size ${config.tradeSizeSol} SOL, min score ${config.minScore}`,
);

startServer();

void scanOnce();
setInterval(() => void scanOnce(), config.scanIntervalMin * 60_000);

let monitoring = false;
setInterval(async () => {
  if (monitoring) return;
  monitoring = true;
  try {
    await monitorOnce();
  } finally {
    monitoring = false;
  }
}, 15_000);
