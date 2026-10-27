import assert from "node:assert/strict";
import { test } from "node:test";
import { legPrice, legSide, parseTx, type RawTx } from "../src/swaps.ts";
import { buildProfile, replayRounds } from "../src/wallets.ts";

const MINT = "MemeMint1111111111111111111111111111111111";
const USER = "User111111111111111111111111111111111111111";
const POOL = "Pool111111111111111111111111111111111111111";

function swap(sig: string, time: number, solLamports: number, tokenBefore: number, tokenAfter: number, opensAccount = false): RawTx {
  const fee = 5000;
  const bal = (amount: number) => ({ amount: String(amount * 1e6), decimals: 6 });
  return {
    blockTime: time,
    meta: {
      err: null,
      fee,
      preBalances: [10e9, 50e9],
      postBalances: [10e9 + solLamports - fee - (opensAccount ? 2_039_280 : 0), 50e9 - solLamports],
      preTokenBalances: [
        ...(opensAccount ? [] : [{ accountIndex: 2, mint: MINT, owner: USER, uiTokenAmount: bal(tokenBefore) }]),
        { accountIndex: 3, mint: MINT, owner: POOL, uiTokenAmount: bal(1e6) },
      ],
      postTokenBalances: [
        { accountIndex: 2, mint: MINT, owner: USER, uiTokenAmount: bal(tokenAfter) },
        { accountIndex: 3, mint: MINT, owner: POOL, uiTokenAmount: bal(1e6 - (tokenAfter - tokenBefore)) },
      ],
    },
    transaction: {
      signatures: [sig],
      message: {
        accountKeys: [
          { pubkey: USER, signer: true },
          { pubkey: POOL, signer: false },
          { pubkey: "Ata1", signer: false },
          { pubkey: "Vault1", signer: false },
        ],
      },
    },
  };
}

test("a buy: fee and new-account rent are not part of the price; the pool is not a trader", () => {
  const p = parseTx("s1", swap("s1", 100, -1e9, 0, 1000, true));
  assert.equal(p.legs.length, 1);
  const leg = p.legs[0]!;
  assert.equal(leg.owner, USER);
  assert.equal(legSide(leg), "buy");
  assert.ok(Math.abs(leg.solDelta + 1) < 1e-9);
  assert.ok(Math.abs(legPrice(leg) - 0.001) < 1e-12);
});

test("a token transfer that leaves rent dust is not a sell", () => {
  const p = parseTx("s3", swap("s3", 100, 400_000, 1000, 0)); // 0.0004 SOL back, e.g. Token-2022 rent difference
  assert.equal(legSide(p.legs[0]!), null);
});

test("a failed transaction yields no legs", () => {
  const raw = swap("s2", 100, -1e9, 0, 1000);
  raw.meta!.err = { InstructionError: [0, "Custom"] };
  assert.equal(parseTx("s2", raw).legs.length, 0);
});

test("replay: buy 1000 for 1 SOL, sell half at 2x, rest at 3x", () => {
  const txs = [
    parseTx("a", swap("a", 0, -1e9, 0, 1000, true)),
    parseTx("b", swap("b", 600, 1e9, 1000, 500)), // 500 tokens for 1 SOL = 2x
    parseTx("c", swap("c", 1200, 1.5e9, 500, 0)), // 500 tokens for 1.5 SOL = 3x
  ];
  const rounds = replayRounds(USER, txs);
  assert.equal(rounds.length, 1);
  const sells = rounds[0]!.sells;
  assert.ok(Math.abs(sells[0]!.multiple - 2) < 1e-9);
  assert.ok(Math.abs(sells[0]!.fraction - 0.5) < 1e-9);
  assert.equal(sells[0]!.minutesHeld, 10);
  assert.ok(Math.abs(sells[1]!.multiple - 3) < 1e-9);

  const prof = buildProfile(USER, rounds);
  assert.equal(prof.sampleTokens, 1);
  assert.equal(prof.type, "unknown"); // one coin is not enough to label anyone
  assert.ok(Math.abs(prof.realizedPnlSol - 1.5) < 1e-9);
});
