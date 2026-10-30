# Meme Radar

Finds Solana meme coins where the big holders are unlikely to sell soon, buys, and sells just before they do.

## The idea

Every trade on Solana is public. For each coin, Meme Radar:

1. **Finds the wallets that matter.** It takes the largest holders plus anyone who bought big in the last 30–60 minutes. "Big" is measured against the pool's liquidity: $1,000 matters in a $20k pool, not in a $2M pool.
2. **Learns each wallet's habits** from its past trades. At what multiple does it take profit (1.5x, 2x, 3x)? How much does it sell each time? How long does it hold? Bots, quick dumpers, 2x takers and runners each get a label.
3. **Rebuilds each holder's entry price** in this coin from the chain.
4. **Draws a sell-wall map.** Entry × usual exit multiple gives the price where each holder is likely to sell. Holders are grouped into price bands.
5. **Estimates how hard each wall would hit the price.** Pools are constant-product (x·y=k). Selling *V* SOL into a pool with *Y* SOL on its SOL side drops the price by `1 − 1/(1+V/Y)²`. Example: 5 SOL into a 25 SOL side is a 31% drop.
6. **Plans the trade.** Take profit just below the first wall that matters, stop-loss below entry, and exit early if a watched big holder starts dumping.
7. **Scores every coin from 0 to 100** and auto-trades the ones above `MIN_SCORE`.

It rejects coins outright if the developer can still mint or freeze, liquidity is too low, holders past their usual exit could crash the price right now, or the first wall is too close.

## Run it

```bash
npm install
cp .env.example .env      # then put your free Helius RPC URL in RPC_URL
npm start                 # dashboard at http://localhost:4600
npm run analyze -- <token mint address>   # one coin, printed in the terminal
npm test
```

Everything is free: DEX Screener API (discovery, price, liquidity), Solana RPC (trades, holders, wallet history; a [free Helius key](https://dashboard.helius.dev) is strongly recommended), and Jupiter (quotes and swaps). The public RPC refuses the holder-list call. Meme Radar then falls back to finding holders from recent trades, and the analysis is slower and weaker.

Parsed transactions and wallet profiles are cached in `data/radar.db` (SQLite). That is what keeps the free plan's credits lasting. `RPC_DAILY_LIMIT` stops deep analysis before the budget runs out.

## Trading

- **Paper mode is the default** (`LIVE_TRADING=false`). It uses real Jupiter quotes, including price impact and fees, but sends nothing. Run it for days and look at the win rate on the dashboard before going live.
- **Live mode:** set `LIVE_TRADING=true` and `PRIVATE_KEY` to a **fresh burner wallet** holding only what you are prepared to lose. Never use your main wallet.
- Safety rails: fixed `TRADE_SIZE_SOL`, `MAX_OPEN_POSITIONS`, `DAILY_LOSS_LIMIT_SOL` (buying stops for the day), no re-buying the same coin within 6h, no buying if the price ran more than 10% since the analysis, and **Pause** and **Sell all** buttons on the dashboard. The dashboard only listens on localhost.
- A buy-and-sell round trip costs about 2–3% (DEX fees, price impact, priority fee). A strategy has to beat that.

## Limits

- One trader often uses many wallets, so a "whale" can look like several small holders.
- Bots and insiders don't follow habits. They are labeled and treated as sellers at the current price when in profit.
- A wallet with few past trades says little. Its habits are blended toward the measured crowd habit (sell everything at ~0.93x of cost, from the backtest), weighted by confidence.
- Trades paid in USDC or routed token-for-token are skipped; only SOL trades are read.
- Meme coins are mostly losing bets. This tool shifts the odds; it doesn't remove the risk.

## Layout

| File | What it does |
|---|---|
| `src/swaps.ts` | Turns any DEX transaction into buys and sells from balance changes |
| `src/wallets.ts` | Replays a wallet's history into habits (exit multiple, size, hold time) |
| `src/model.ts` | Pure math: sell intents, wall map, price impact, plan, score |
| `src/analyze.ts` | Pulls a coin's holders, recent trades and profiles, runs the model |
| `src/scanner.ts` | Free DEX Screener filter, then deep analysis of the best few |
| `src/trader.ts` | Jupiter quotes and swaps, positions, exit rules, safety rails |
| `src/server.ts`, `public/index.html` | Local dashboard |
