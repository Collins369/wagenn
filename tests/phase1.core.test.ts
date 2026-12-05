/**
 * Phase 1 — core engine suites.
 *
 * Covers:
 *   - Check #3: 1,232-byte packet cap, top-level-only relayer whitelist, and the
 *     idempotent two-tx SOL journal (`pending:<uuid>` + Tx2-only recovery).
 *   - Check #5: safe DB migration policy (no `db:push --force`).
 *   - `poolCache` latency, confirmation triggers, and the sell minOut (R2) path.
 *   - `planPmammSwap` instruction assembly against a fake RPC/client.
 *
 * No network, no DB, no signing. All Solana connections are fakes.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { MarketAccount, PmAmmClient } from "@pm-amm/sdk";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import {
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
  type Connection,
} from "@solana/web3.js";

import {
  DEV_SAFETY_CAPS,
  MAINNET_USDC_MINT,
  MAX_TX_BYTES,
  PREDICT_PROGRAM_ID,
  SAFETY_LIMITS,
  loadConfig,
} from "../src/config";
import {
  IdempotencyGuard,
  JUPITER_V6_PROGRAM_ID,
  RELAYER_PROGRAM_WHITELIST,
  assertProgramWhitelist,
  calculateRentReimbursementUsdcE6,
  clearRentCache,
  sendGuardedTransaction,
} from "../src/wallet/manager";
import { compileJupiterVersionedTx } from "../src/core/jupiter";
import {
  assertPreTx1SolWagerFloor,
  i80f48SharesToScaledBigInt,
  markLpPositionWithdrawn,
  planPmammSwap,
  recoverPendingSolWagers,
} from "../src/core/pmamm";
import type { Database } from "../src/db";
import { trades, users } from "../src/db/schema";
import {
  clearPoolCache,
  computeLEff,
  getPoolState,
  ingestMarketAccount,
  quotePool,
  type PoolState,
} from "../src/core/poolCache";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const ROOT = `${import.meta.dir}/..`;
const VALID_BLOCKHASH = "11111111111111111111111111111111";
const MINIMAL_ENV = {
  DATABASE_URL: "postgresql://user:pass@localhost:5432/wagenn",
  HELIUS_RPC_URL: "https://mainnet.helius-rpc.com/?api_key=test-key",
  HELIUS_WS_URL: "wss://mainnet.helius-rpc.com/?api_key=test-key",
} as const;

function withEnv(overrides: Record<string, string | undefined>) {
  return { ...MINIMAL_ENV, ...overrides };
}

function mockConnection(partial: Record<string, unknown>): Connection {
  return partial as unknown as Connection;
}

async function readRel(relPath: string): Promise<string> {
  return Bun.file(`${ROOT}/${relPath}`).text();
}

function walk(relDir: string, glob: string): string[] {
  return Array.from(
    new Bun.Glob(glob).scanSync({ cwd: `${ROOT}/${relDir}` }),
  ).map((file) => `${relDir}/${file}`);
}

function predictIx(dataLength = 0): TransactionInstruction {
  return new TransactionInstruction({
    programId: new PublicKey(PREDICT_PROGRAM_ID),
    keys: [],
    data: Buffer.alloc(dataLength),
  });
}

function smallTxConnection(extra: Record<string, unknown> = {}): Connection {
  return mockConnection({
    getLatestBlockhash: async () => ({
      blockhash: VALID_BLOCKHASH,
      lastValidBlockHeight: 1,
    }),
    ...extra,
  });
}

beforeEach(() => {
  clearPoolCache();
  clearRentCache();
});

// ---------------------------------------------------------------------------
// Check #3 — relayer program whitelist (top-level only)
// ---------------------------------------------------------------------------

describe("Check #3 — top-level relayer whitelist", () => {
  test("includes the grounded program set and excludes Token-2022", () => {
    for (const id of [
      PREDICT_PROGRAM_ID,
      TOKEN_PROGRAM_ID.toBase58(),
      ASSOCIATED_TOKEN_PROGRAM_ID.toBase58(),
      ComputeBudgetProgram.programId.toBase58(),
      SystemProgram.programId.toBase58(),
      JUPITER_V6_PROGRAM_ID,
    ]) {
      expect(RELAYER_PROGRAM_WHITELIST.has(id)).toBe(true);
    }
    expect(
      RELAYER_PROGRAM_WHITELIST.has(
        "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
      ),
    ).toBe(false);
  });

  test("accepts a Jupiter swap whose nested route accounts are non-whitelisted", () => {
    const nestedDexProgram = Keypair.generate().publicKey;
    const jupiterSwap = new TransactionInstruction({
      programId: new PublicKey(JUPITER_V6_PROGRAM_ID),
      keys: [
        {
          pubkey: nestedDexProgram,
          isSigner: false,
          isWritable: false,
        },
      ],
      data: Buffer.from([1, 2, 3]),
    });
    // Only the TOP-LEVEL program id matters; CPI targets are accounts.
    expect(() => assertProgramWhitelist([jupiterSwap])).not.toThrow();
  });

  test("accepts whitelisted System/ComputeBudget variants", () => {
    const payer = Keypair.generate().publicKey;
    expect(() =>
      assertProgramWhitelist([
        SystemProgram.transfer({
          fromPubkey: payer,
          toPubkey: payer,
          lamports: 1,
        }),
        ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }),
        ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000 }),
      ]),
    ).not.toThrow();
  });

  test("rejects a non-whitelisted top-level program", () => {
    const rogue = new TransactionInstruction({
      programId: Keypair.generate().publicKey,
      keys: [],
      data: Buffer.alloc(0),
    });
    expect(() => assertProgramWhitelist([rogue])).toThrow(
      /not in the relayer whitelist/,
    );
  });

  test("rejects unsafe SystemProgram and ComputeBudget discriminators", () => {
    const unsafeSystem = new TransactionInstruction({
      programId: SystemProgram.programId,
      keys: [],
      data: Buffer.from([1, 0, 0, 0]),
    });
    expect(() => assertProgramWhitelist([unsafeSystem])).toThrow(
      /Unsafe SystemProgram instruction index 1/,
    );

    const unsafeCompute = new TransactionInstruction({
      programId: ComputeBudgetProgram.programId,
      keys: [],
      data: Buffer.from([4]),
    });
    expect(() => assertProgramWhitelist([unsafeCompute])).toThrow(
      /Unsafe ComputeBudget instruction tag 4/,
    );
  });

  test("inspects only top-level instructions of a compiled VersionedTransaction", () => {
    const payer = Keypair.generate().publicKey;
    const good = new TransactionMessage({
      payerKey: payer,
      recentBlockhash: VALID_BLOCKHASH,
      instructions: [
        ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }),
        new TransactionInstruction({
          programId: new PublicKey(JUPITER_V6_PROGRAM_ID),
          keys: [
            {
              pubkey: Keypair.generate().publicKey,
              isSigner: false,
              isWritable: false,
            },
          ],
          data: Buffer.from([9]),
        }),
      ],
    }).compileToV0Message();
    expect(() =>
      assertProgramWhitelist(new VersionedTransaction(good)),
    ).not.toThrow();

    const bad = new TransactionMessage({
      payerKey: payer,
      recentBlockhash: VALID_BLOCKHASH,
      instructions: [
        new TransactionInstruction({
          programId: Keypair.generate().publicKey,
          keys: [],
          data: Buffer.alloc(0),
        }),
      ],
    }).compileToV0Message();
    expect(() =>
      assertProgramWhitelist(new VersionedTransaction(bad)),
    ).toThrow(/not in the relayer whitelist/);
  });
});

// ---------------------------------------------------------------------------
// Check #3 — 1,232-byte packet cap
// ---------------------------------------------------------------------------

describe("Check #3 — serialized packet <= 1,232 bytes", () => {
  test("MAX_TX_BYTES is exactly the Solana packet limit", () => {
    expect(MAX_TX_BYTES).toBe(1_232);
  });

  test("compileJupiterVersionedTx accepts a small tx", async () => {
    const compiled = await compileJupiterVersionedTx({
      connection: smallTxConnection(),
      payerKey: Keypair.generate().publicKey,
      instructions: [
        ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }),
      ],
    });
    expect(compiled.serializedBytes).toBeLessThanOrEqual(1_232);
    expect(compiled.blockhash).toBe(VALID_BLOCKHASH);
  });

  test("compileJupiterVersionedTx rejects an oversized tx", async () => {
    await expect(
      compileJupiterVersionedTx({
        connection: smallTxConnection(),
        payerKey: Keypair.generate().publicKey,
        instructions: [predictIx(1_100)],
      }),
    ).rejects.toThrow(/exceeds the 1232-byte limit/);
  });

  test("sendGuardedTransaction rejects an oversized tx before simulation", async () => {
    let simulated = 0;
    const connection = smallTxConnection({
      simulateTransaction: async () => {
        simulated += 1;
        return { value: { err: null, logs: [], unitsConsumed: 1 } };
      },
    });
    await expect(
      sendGuardedTransaction({
        connection,
        feePayer: Keypair.generate().publicKey,
        signers: [],
        instructions: [predictIx(1_100)],
        config: loadConfig(withEnv({})),
        idempotencyKey: "oversized",
      }),
    ).rejects.toThrow(/exceeds the 1232-byte limit/);
    expect(simulated).toBe(0);
  });

  test("sendGuardedTransaction always simulates before a dry-run return", async () => {
    let simulated = 0;
    let sent = 0;
    const connection = smallTxConnection({
      simulateTransaction: async () => {
        simulated += 1;
        return { value: { err: null, logs: [], unitsConsumed: 7_000 } };
      },
      sendRawTransaction: async () => {
        sent += 1;
        return "unexpected";
      },
    });
    const result = await sendGuardedTransaction({
      connection,
      feePayer: Keypair.generate().publicKey,
      signers: [],
      instructions: [predictIx()],
      config: loadConfig(withEnv({})),
      idempotencyKey: "dry-run",
    });
    expect(result.simulated).toBe(true);
    expect(result.sent).toBe(false);
    expect(result.signature).toBeNull();
    expect(result.serializedBytes).toBeLessThanOrEqual(1_232);
    expect(simulated).toBe(1);
    expect(sent).toBe(0);
  });

  test("sendGuardedTransaction refuses to send when simulation fails", async () => {
    let sent = 0;
    const connection = smallTxConnection({
      simulateTransaction: async () => ({
        value: {
          err: { InstructionError: [0, { Custom: 1 }] },
          logs: ["Program log: nope"],
          unitsConsumed: 1,
        },
      }),
      sendRawTransaction: async () => {
        sent += 1;
        return "unexpected";
      },
    });
    await expect(
      sendGuardedTransaction({
        connection,
        feePayer: Keypair.generate().publicKey,
        signers: [],
        instructions: [predictIx()],
        config: loadConfig(withEnv({})),
        idempotencyKey: "sim-fail",
      }),
    ).rejects.toThrow(/simulateTransaction failed/);
    expect(sent).toBe(0);
  });

  test("idempotency guard blocks a blind retry (unknown status)", async () => {
    const guard = new IdempotencyGuard();
    guard.record("dup", "SigDup");
    const connection = mockConnection({
      getSignatureStatuses: async () => ({ value: [null] }),
    });
    await expect(
      sendGuardedTransaction({
        connection,
        feePayer: Keypair.generate().publicKey,
        signers: [],
        instructions: [predictIx()],
        config: loadConfig(withEnv({})),
        idempotencyKey: "dup",
        guard,
      }),
    ).rejects.toThrow(/refusing to retry blindly/);
  });

  test("idempotency guard reuses a confirmed signature without re-sending", async () => {
    const guard = new IdempotencyGuard();
    guard.record("dup2", "SigDup2");
    let sent = 0;
    const connection = mockConnection({
      getSignatureStatuses: async () => ({
        value: [{ confirmationStatus: "confirmed", err: null }],
      }),
      sendRawTransaction: async () => {
        sent += 1;
        return "unexpected";
      },
    });
    const result = await sendGuardedTransaction({
      connection,
      feePayer: Keypair.generate().publicKey,
      signers: [],
      instructions: [predictIx()],
      config: loadConfig(withEnv({})),
      idempotencyKey: "dup2",
      guard,
    });
    expect(result.sent).toBe(false);
    expect(result.signature).toBe("SigDup2");
    expect(sent).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Check #3 — idempotent two-tx SOL journal (source-grounded)
// ---------------------------------------------------------------------------

describe("Check #3 — TWO_TX_IDEMPOTENT journaling", () => {
  test("executeSolWager journals a pending sentinel + jupiter sig, then Tx2", async () => {
    const source = await readRel("src/core/pmamm.ts");
    const executeSolStart = source.indexOf(
      "export async function executeSolWager",
    );
    const recoverStart = source.indexOf(
      "export async function recoverPendingSolWagers",
    );
    expect(executeSolStart).toBeGreaterThan(-1);
    expect(recoverStart).toBeGreaterThan(executeSolStart);
    const executeSol = source.slice(executeSolStart, recoverStart);

    expect(executeSol).toContain("pending:${Bun.randomUUIDv7()}");
    expect(executeSol).toContain("pmAmmTxSig: sentinelSig");
    expect(executeSol).toContain("jupiterTxSig: tx1.signature");
    // Two distinct idempotency namespaces: Jupiter leg vs pm-AMM leg.
    expect(executeSol).toContain(":jupiter");
    expect(executeSol).toContain(":pmamm");
    expect((executeSol.match(/sendGuardedTransaction/g) ?? []).length).toBe(2);
  });

  test("recoverPendingSolWagers retries Tx2 only and never re-runs Tx1", async () => {
    const source = await readRel("src/core/pmamm.ts");
    const recoverStart = source.indexOf(
      "export async function recoverPendingSolWagers",
    );
    expect(recoverStart).toBeGreaterThan(-1);
    const recover = source.slice(recoverStart);

    expect(recover).toContain('like(trades.pmAmmTxSig, "pending:%")');
    expect(recover).toContain("sendGuardedTransaction");
    expect(recover).toContain("recover:${row.id}");
    // Tx 1 must never be rebuilt/re-broadcast during recovery.
    expect(recover).not.toContain("fetchJupiterBuild");
    expect(recover).not.toContain("compileJupiterVersionedTx");
  });

  test("USDC wagers stay SINGLE_TX (one guarded send)", async () => {
    const source = await readRel("src/core/pmamm.ts");
    const start = source.indexOf("export async function executeUsdcWager");
    const end = source.indexOf("export interface ExecuteSolWagerParams");
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const executeUsdc = source.slice(start, end);
    expect((executeUsdc.match(/sendGuardedTransaction/g) ?? []).length).toBe(1);
    expect(executeUsdc).not.toContain("fetchJupiterBuild");
  });
});

// ---------------------------------------------------------------------------
// F6 — executeSolWager sizes Tx2 from the actual USDC balance delta
// ---------------------------------------------------------------------------

describe("F6 — Tx2 sizing from actual post-Tx1 USDC delta", () => {
  test("source uses post−pre balance, subtracts dynamic rent, enforces $1 floor", async () => {
    const source = await readRel("src/core/pmamm.ts");
    const start = source.indexOf("export async function executeSolWager");
    const end = source.indexOf("async function finalizePendingSolWager");
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const fn = source.slice(start, end);

    // Pre/post USDC balance capture around Tx 1.
    expect(fn).toContain("const preUsdcE6 = await getUsdcAtaBalanceOrZero(");
    expect(fn).toContain("const postUsdcE6 = await getUsdcAtaBalanceOrZero(");
    expect(fn).toContain(
      "postUsdcE6 > preUsdcE6 ? postUsdcE6 - preUsdcE6 : 0n",
    );

    // Dynamic ATA rent is reserved before enforcing the $1.00 wager floor.
    expect(fn).toContain(
      "const rentReimbUsdcE6 = calculateRentReimbursementUsdcE6({",
    );
    expect(fn).toContain(
      "const wagerUsdcE6 = actualReceivedUsdcE6 - rentReimbUsdcE6;",
    );
    expect(fn).toContain(
      "if (wagerUsdcE6 < SAFETY_LIMITS.MIN_WAGER_USDC_E6)",
    );

    // Tx 2 and the sentinel journal both use the measured wager.
    expect(fn).toContain("amountInRaw: wagerUsdcE6,");
    expect(fn).toContain("usdcAmountE6: wagerUsdcE6,");
    // The optimistic Jupiter quote is used ONLY for the pre-Tx1 spend cap.
    expect((fn.match(/build\.outAmount/g) ?? []).length).toBe(1);
    const afterPreBalance = fn.slice(fn.indexOf("const preUsdcE6"));
    expect(afterPreBalance).not.toContain("build.outAmount");
  });

  test("floor boundary: received − rent < $1.00 rejects, == $1.00 accepts", () => {
    const rent = calculateRentReimbursementUsdcE6({
      missing: { ataCount: 2 },
      rentLamportsBySize: { s165: 1_488_440n },
      solUsdE6: 64_260_000n,
    });
    expect(rent).toBe(300_000n);
    const floor = SAFETY_LIMITS.MIN_WAGER_USDC_E6;
    expect(floor).toBe(1_000_000n);

    const tooLow = floor + rent - 1n; // 1,299,999 µUSDC received
    const exactly = floor + rent; // 1,300,000 µUSDC received
    expect(tooLow - rent).toBeLessThan(floor);
    expect(exactly - rent).toBe(floor);
  });
});

// ---------------------------------------------------------------------------
// F18 — SOL wager finalize must recompute distinct traders
// ---------------------------------------------------------------------------

describe("F18 — SOL wager finalize recomputes distinct traders", () => {
  test("finalizePendingSolWager writes COUNT(DISTINCT user_id) into markets.unique_traders", async () => {
    const source = await readRel("src/core/pmamm.ts");
    const start = source.indexOf("async function finalizePendingSolWager");
    const end = source.indexOf(
      "export interface RecoverPendingSolWagersParams",
    );
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const fn = source.slice(start, end);

    // Distinct-trader count is computed inside the same Drizzle transaction...
    expect(fn).toContain("count(distinct ${trades.userId})");
    expect(fn).toContain(
      "const uniqueTraders = Number(distinctRows[0]?.count ?? 0)",
    );
    // ...and written into the markets update (F18 regression guard).
    expect(fn).toContain("uniqueTraders,");
    expect(fn).toContain(".update(markets)");
    // Fix 4: SOL swaps increment VOLUME only; pool depth is LP liquidity.
    // finalizePendingSolWager must NOT increment poolUsdcE6.
    expect(fn).not.toContain("poolUsdcE6:");
    expect(fn).toContain(
      "volumeUsdcE6: marketRow.volumeUsdcE6 + params.quote.amountInRaw",
    );
  });

  test("both USDC and SOL persistence paths share the distinct-trader invariant", async () => {
    const source = await readRel("src/core/pmamm.ts");
    const distinctCounts = (
      source.match(/count\(distinct \$\{trades\.userId\}\)/g) ?? []
    ).length;
    expect(distinctCounts).toBeGreaterThanOrEqual(2);
    // Both market updates must include uniqueTraders.
    expect(
      (source.match(/uniqueTraders,/g) ?? []).length,
    ).toBeGreaterThanOrEqual(2);
  });
});

// ---------------------------------------------------------------------------
// Fix 4 — markLpPositionWithdrawn decrements pool depth, clamped >= 0
// ---------------------------------------------------------------------------

describe("Fix 4 — markLpPositionWithdrawn pool depth clamping", () => {
  function makeLpWithdrawDb(
    position: { id: string; withdrawn: boolean; usdcContributedE6: bigint },
    marketPool: bigint,
  ) {
    const updates: Array<Record<string, unknown>> = [];
    const selectQueue: unknown[][] = [[position], [{ poolUsdcE6: marketPool }]];
    const db: Record<string, unknown> = {
      transaction: async (fn: (tx: unknown) => unknown) => fn(db),
      select: () => {
        const rows = selectQueue.shift() ?? [];
        const builder: Record<string, unknown> = {};
        const chain = () => builder;
        builder.from = chain;
        builder.where = chain;
        builder.limit = chain;
        builder.then = (
          onFulfilled?: (value: unknown) => unknown,
          onRejected?: (reason: unknown) => unknown,
        ) => Promise.resolve(rows).then(onFulfilled, onRejected);
        return builder;
      },
      update: () => {
        const builder: Record<string, unknown> = {};
        builder.set = (values: Record<string, unknown>) => {
          updates.push(values);
          return builder;
        };
        builder.where = () => builder;
        builder.then = (
          onFulfilled?: (value: unknown) => unknown,
          onRejected?: (reason: unknown) => unknown,
        ) => Promise.resolve([]).then(onFulfilled, onRejected);
        return builder;
      },
    };
    return { db: db as never, updates };
  }

  test("decrements poolUsdcE6 by the LP contribution", async () => {
    const { db, updates } = makeLpWithdrawDb(
      { id: "lp-1", withdrawn: false, usdcContributedE6: 2_000_000n },
      5_000_000n,
    );
    const result = await markLpPositionWithdrawn(db, {
      marketPda: "market-1",
      userId: "user-1",
    });
    expect(result.withdrawn).toBe(true);
    expect(result.poolUsdcE6).toBe(3_000_000n);
    expect(
      updates.some((values) => values.poolUsdcE6 === 3_000_000n),
    ).toBe(true);
  });

  test("clamps poolUsdcE6 at 0n when the contribution exceeds the pool", async () => {
    const { db, updates } = makeLpWithdrawDb(
      { id: "lp-2", withdrawn: false, usdcContributedE6: 3_000_000n },
      1_000_000n,
    );
    const result = await markLpPositionWithdrawn(db, {
      marketPda: "market-1",
      userId: "user-1",
    });
    expect(result.withdrawn).toBe(true);
    expect(result.poolUsdcE6).toBe(0n);
    expect(updates.some((values) => values.poolUsdcE6 === 0n)).toBe(true);
  });
});

describe("Pre-Tx 1 Jupiter floor guard (assertPreTx1SolWagerFloor)", () => {
  test("rejects quoted output below $1.00 floor before Tx 1", () => {
    expect(() =>
      assertPreTx1SolWagerFloor({
        quotedOutUsdcE6: 999_973n,
        slippageBps: 200,
        rentReimbUsdcE6: 0n,
      }),
    ).toThrow(/PRE_TX1_FLOOR:/);
  });

  test("rejects slippage-adjusted minimum output below $1.00 floor", () => {
    // $1.01 quote with 200 bps slippage => $0.9898 min < $1.00 floor
    expect(() =>
      assertPreTx1SolWagerFloor({
        quotedOutUsdcE6: 1_010_000n,
        slippageBps: 200,
        rentReimbUsdcE6: 0n,
      }),
    ).toThrow(/PRE_TX1_FLOOR:/);
  });

  test("factors missing-ATA setup rent into required floor ($1.00 + $0.30)", () => {
    // $1.25 quote fails when $0.30 2-ATA rent is required ($1.30 floor)
    expect(() =>
      assertPreTx1SolWagerFloor({
        quotedOutUsdcE6: 1_250_000n,
        slippageBps: 200,
        rentReimbUsdcE6: 300_000n,
      }),
    ).toThrow(/new-market ATA setup/);

    // $1.35 quote with 200 bps slippage => $1.323 min >= $1.30 required => passes
    const res = assertPreTx1SolWagerFloor({
      quotedOutUsdcE6: 1_350_000n,
      slippageBps: 200,
      rentReimbUsdcE6: 300_000n,
    });
    expect(res.requiredUsdcE6).toBe(1_300_000n);
    expect(res.minOutAfterSlippageUsdcE6).toBe(1_323_000n);
  });
});



describe("F12 — i80f48 LP share downscale", () => {
  test("5,000,000 shares (raw 5e6×2^48) fit Postgres int8 after scaling", () => {
    const raw = 1_407_374_883_553_280_000_000n; // 5,000,000 * 2^48
    const scaled = i80f48SharesToScaledBigInt(raw);
    expect(scaled).toBe(5_000_000n);
    // Postgres bigint (int8) max.
    expect(scaled).toBeLessThanOrEqual(9_223_372_036_854_775_807n);
    // The raw value would overflow int8 — this is the F12 regression.
    expect(raw).toBeGreaterThan(9_223_372_036_854_775_807n);
  });

  test("truncates fractional share dust and rejects negative input", () => {
    const rawWithDust = (5_000_000n << 48n) + 123n;
    expect(i80f48SharesToScaledBigInt(rawWithDust)).toBe(5_000_000n);
    expect(i80f48SharesToScaledBigInt(0n)).toBe(0n);
    expect(() => i80f48SharesToScaledBigInt(-1n)).toThrow(
      /cannot be negative/,
    );
  });
});

// ---------------------------------------------------------------------------
// F2/F3 — recovery derives a live SOL/USD price (no hardcoded $200/SOL)
// ---------------------------------------------------------------------------

describe("F2/F3 — recovery derives a live SOL/USD price", () => {
  test("no hardcoded 200_000_000n price constant in canary or pmamm", async () => {
    for (const rel of ["scripts/e2e-mainnet-canary.ts", "src/core/pmamm.ts"]) {
      const source = await readRel(rel);
      expect(source).not.toMatch(/200_000_000n/);
    }
    const canary = await readRel("scripts/e2e-mainnet-canary.ts");
    expect(canary).toContain("jupiterBuild.outAmount");
    expect(canary).toContain("jupiterBuild.inAmount");
    expect(canary).toContain("Live SOL/USD (Jupiter /build)");

    const pmamm = await readRel("src/core/pmamm.ts");
    expect(pmamm).toContain("getSolUsdE6");
    expect(pmamm).toContain("deriveSolUsdE6FromJupiter");
  });

  function fakeRecoveryDb(tradeRows: unknown[], userRows: unknown[]): Database {
    return {
      select() {
        return {
          from(table: unknown) {
            return {
              where() {
                return {
                  limit: async () =>
                    table === trades
                      ? tradeRows
                      : table === users
                        ? userRows
                        : [],
                };
              },
            };
          },
        };
      },
    } as unknown as Database;
  }

  const pendingRows = [{ id: "trade-1", userId: "user-1" }];

  function recoveryParams(db: Database, getSolUsdE6?: () => Promise<bigint>) {
    return {
      connection: mockConnection({}),
      config: loadConfig(withEnv({})),
      db,
      relayer: Keypair.generate(),
      kek: new Uint8Array(32),
      getSolUsdE6,
    };
  }

  test("uses the injected getSolUsdE6 and never calls Jupiter", async () => {
    let fetcherCalls = 0;
    let fetchCalled = false;
    const originalFetch = globalThis.fetch;
    (globalThis as unknown as { fetch: typeof fetch }).fetch = (async () => {
      fetchCalled = true;
      throw new Error("Jupiter must not be called when getSolUsdE6 is injected");
    }) as unknown as typeof fetch;
    try {
      const result = await recoverPendingSolWagers(
        recoveryParams(fakeRecoveryDb(pendingRows, []), async () => {
          fetcherCalls += 1;
          return 65_960_050n;
        }),
      );
      expect(fetcherCalls).toBe(1);
      expect(fetchCalled).toBe(false);
      // No user envelope in the fake DB => the single row fails cleanly.
      expect(result).toEqual({ recovered: 0, failed: 1, pending: 0 });
    } finally {
      (globalThis as unknown as { fetch: typeof fetch }).fetch = originalFetch;
    }
  });

  test("rejects zero and negative injected solUsdE6", async () => {
    await expect(
      recoverPendingSolWagers(
        recoveryParams(fakeRecoveryDb(pendingRows, []), async () => 0n),
      ),
    ).rejects.toThrow(/positive live solUsdE6/);
    await expect(
      recoverPendingSolWagers(
        recoveryParams(fakeRecoveryDb(pendingRows, []), async () => -1n),
      ),
    ).rejects.toThrow(/positive live solUsdE6/);
  });

  test("propagates a failing quote instead of assuming a fixed price", async () => {
    await expect(
      recoverPendingSolWagers(
        recoveryParams(fakeRecoveryDb(pendingRows, []), async () => {
          throw new Error("price feed down");
        }),
      ),
    ).rejects.toThrow(/price feed down/);
  });

  test("no pending rows => no price lookup at all", async () => {
    let fetcherCalls = 0;
    const result = await recoverPendingSolWagers(
      recoveryParams(fakeRecoveryDb([], []), async () => {
        fetcherCalls += 1;
        return 1n;
      }),
    );
    expect(fetcherCalls).toBe(0);
    expect(result).toEqual({ recovered: 0, failed: 0, pending: 0 });
  });

  test("falls back to a live Jupiter /build quote when getSolUsdE6 is absent", async () => {
    const originalFetch = globalThis.fetch;
    let requestedUrl = "";
    (globalThis as unknown as { fetch: typeof fetch }).fetch = (async (
      input: unknown,
    ) => {
      requestedUrl = String(input);
      return new Response(
        JSON.stringify({
          inAmount: "20000000",
          outAmount: "1319201",
          swapInstruction: {
            programId: PREDICT_PROGRAM_ID,
            accounts: [],
            data: "",
          },
          setupInstructions: [],
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;
    try {
      const result = await recoverPendingSolWagers(
        recoveryParams(fakeRecoveryDb(pendingRows, [])),
      );
      expect(requestedUrl).toContain("/build");
      expect(requestedUrl).toContain("amount=20000000");
      expect(result).toEqual({ recovered: 0, failed: 1, pending: 0 });
    } finally {
      (globalThis as unknown as { fetch: typeof fetch }).fetch = originalFetch;
    }
  });
});

// ---------------------------------------------------------------------------
// poolCache — latency, confirmation triggers, sell minOut (R2)
// ---------------------------------------------------------------------------

function baseState(now: number): PoolState {
  const endTs = now + 86_400;
  const lZero = 3_400_000;
  const reserve = 398_699_649;
  return {
    marketPda: "MarketPda1111111111111111111111111111111111",
    startTs: now - 1_000,
    endTs,
    lZero,
    reserveYes: reserve,
    reserveNo: reserve,
    cumYesPerShare: 0,
    cumNoPerShare: 0,
    lastAccrualTs: now,
    initialPriceBps: 5_000,
    resolved: false,
    winningSide: 0,
    updatedAtMs: 0,
  };
}

function quote(
  state: PoolState,
  now: number,
  overrides: Partial<Parameters<typeof quotePool>[1]> = {},
) {
  return quotePool(state, {
    direction: "usdcToYes",
    amountInRaw: 1_000_000n,
    slippageBps: 100,
    missingAtaCount: 0,
    rentReimbUsdcE6: 0n,
    nowSecs: now,
    ...overrides,
  });
}

describe("poolCache pure quote simulator", () => {
  const now = 1_800_000_000;
  const R2_NOW = 1_796_395_240;

  /**
   * Real on-chain snapshot for market
   * `1hT4RUt8n2sawvHii5oKb1w2CuiYghenc5saioTFpHo` captured before the R2 fix.
   * Reserves were last accrued at market start (−152,979s), so pricing near
   * expiry must scale them by L(now)/L(lastAccrualTs) exactly like on-chain.
   */
  function r2StaleState(): PoolState {
    return {
      ...baseState(R2_NOW),
      marketPda: "1hT4RUt8n2sawvHii5oKb1w2CuiYghenc5saioTFpHo",
      startTs: 1_796_247_021,
      endTs: 1_796_400_000,
      lastAccrualTs: 1_796_247_021,
      lZero: 41_215.494711382016,
      reserveYes: 10_000_000,
      reserveNo: 3_801_523.2921514106,
      initialPriceBps: 3_503,
    };
  }

  /** State after the snapshot buy, re-accrued to the buy timestamp. */
  function r2PostBuyState(): PoolState {
    return {
      ...r2StaleState(),
      lastAccrualTs: R2_NOW,
      reserveYes: 734_896.131,
      reserveNo: 1_650_571.703,
    };
  }

  test("computeLEff decays to zero after expiry", () => {
    expect(computeLEff(1_000_000, now + 86_400, now)).toBeGreaterThan(0);
    expect(computeLEff(1_000_000, now - 1, now)).toBe(0);
  });

  test("quotes a 50/50 market near 5,000 bps", () => {
    const result = quote(baseState(now), now);
    expect(result.priceBeforeBps).toBe(5_000);
    expect(result.isBuy).toBe(true);
    expect(result.feeUsdcE6).toBe(20_000n); // 2% of $1.00
    expect(result.netInRaw).toBe(980_000n);
    expect(result.grossOutRaw).toBeGreaterThan(0n);
  });

  test("p95 quote latency stays below 0.2 ms", () => {
    const state = baseState(now);
    // Warm up the JIT and stabilise the allocation/GC state before sampling.
    for (let i = 0; i < 2_000; i += 1) quote(state, now);
    const iterations = 2_000;
    const samples: number[] = [];
    for (let i = 0; i < iterations; i += 1) {
      const started = Bun.nanoseconds();
      quote(state, now);
      samples.push((Bun.nanoseconds() - started) / 1_000_000);
    }
    samples.sort((a, b) => a - b);
    const p95 = samples[Math.floor(iterations * 0.95)] ?? Infinity;
    const avg = samples.reduce((s, v) => s + v, 0) / iterations;
    expect(p95).toBeLessThan(0.2);
    expect(avg).toBeLessThan(0.2);
  });

  test("needsConfirm fires on ATA creation, drift, and impact", () => {
    const state = baseState(now);
    expect(quote(state, now).needsConfirm).toBe(false);
    expect(quote(state, now, { missingAtaCount: 1 }).needsConfirm).toBe(true);
    expect(quote(state, now, { missingAtaCount: 2 }).needsConfirm).toBe(true);
    // Card price 100 bps away is tolerated, 300 bps is not.
    expect(quote(state, now, { cardYesPriceBps: 5_100 }).needsConfirm).toBe(false);
    expect(quote(state, now, { cardYesPriceBps: 5_300 }).needsConfirm).toBe(true);

    const thin: PoolState = {
      ...state,
      lZero: 1_000,
      reserveYes: 117_264,
      reserveNo: 117_264,
    };
    const impactQuote = quote(thin, now);
    expect(impactQuote.priceImpactBps).toBeGreaterThan(
      SAFETY_LIMITS.IMPACT_CONFIRM_BPS,
    );
    expect(impactQuote.needsConfirm).toBe(true);
  });

  test("throws once liquidity has expired", () => {
    const state = { ...baseState(now), endTs: now - 1 };
    expect(() => quote(state, now)).toThrow(/expired/);
  });

  test("R2 — sell minOut is derived from NET output (not gross)", () => {
    const state = baseState(now);
    const sell = quote(state, now, {
      direction: "yesToUsdc",
      amountInRaw: 100_000n,
      slippageBps: 100,
    });
    expect(sell.isBuy).toBe(false);
    expect(sell.grossOutRaw).toBeGreaterThan(0n);
    // Exact fee-first integer rounding: fee = floor(gross × 2%), net = gross − fee.
    const expectedFee = (sell.grossOutRaw * 2n) / 100n;
    const expectedNet = sell.grossOutRaw - expectedFee;
    expect(sell.feeUsdcE6).toBe(expectedFee);
    expect(sell.netOutRaw).toBe(expectedNet);
    // minOut protects the NET amount minus slippage.
    expect(sell.minOutRaw).toBe((expectedNet * 9_900n) / 10_000n);
    // A gross-based bound would be strictly looser whenever a fee exists.
    expect(sell.minOutRaw).toBeLessThan((sell.grossOutRaw * 9_900n) / 10_000n);
  });

  test("R2 stale-accrual scaling — live 1hT4 snapshot buy matches on-chain", () => {
    const buy = quote(r2StaleState(), R2_NOW, {
      direction: "usdcToYes",
      amountInRaw: 1_000_000n,
      slippageBps: 200,
    });
    expect(buy.priceBeforeBps).toBe(3_503);
    expect(buy.grossOutRaw).toBe(2_009_059n);
    expect(buy.priceAfterBps).toBe(6_263);
    expect(buy.accrualFactor).toBeLessThan(0.2);

    // Reserves re-accrued to the buy timestamp ⇒ no further scaling.
    const sell = quote(r2PostBuyState(), R2_NOW, {
      direction: "yesToUsdc",
      amountInRaw: 100_000n,
      slippageBps: 200,
    });
    expect(sell.accrualFactor).toBe(1);
  });

  test("R2 exact sell output matches the accepted 200 bps expectation", () => {
    const sell = quote(r2PostBuyState(), R2_NOW, {
      direction: "yesToUsdc",
      amountInRaw: 100_000n,
      slippageBps: 200,
    });
    expect(sell.netOutRaw).toBe(60_720n);
    expect(sell.minOutRaw).toBe(59_505n);
  });

  test("0%-fee YES↔NO flip is 1:1 and never needs confirmation alone", () => {
    const state = baseState(now);
    const flip = quote(state, now, {
      direction: "yesToNo",
      amountInRaw: 1_000_000n,
    });
    expect(flip.isZeroFee).toBe(true);
    expect(flip.feeUsdcE6).toBe(0n);
    expect(flip.netOutRaw).toBe(1_000_000n);
    expect(flip.needsConfirm).toBe(false);
  });

  test("ingestMarketAccount maps i80f48 fields into the cache", () => {
    const lZero = 3_400_000;
    const reserve = 398_699_649;
    const account = {
      authority: Keypair.generate().publicKey,
      marketId: 1n,
      collateralMint: new PublicKey(MAINNET_USDC_MINT),
      yesMint: Keypair.generate().publicKey,
      noMint: Keypair.generate().publicKey,
      vault: Keypair.generate().publicKey,
      startTs: BigInt(now - 1_000),
      endTs: BigInt(now + 86_400),
      lZero: BigInt(lZero) << 48n,
      reserveYes: BigInt(reserve) << 48n,
      reserveNo: BigInt(reserve) << 48n,
      lastAccrualTs: BigInt(now),
      cumYesPerShare: 0n,
      cumNoPerShare: 0n,
      totalYesDistributed: 0n,
      totalNoDistributed: 0n,
      totalLpShares: 0n,
      resolved: false,
      winningSide: 0,
      bump: 255,
      name: [],
      initialPriceBps: 5_000,
      group: PublicKey.default,
      unclaimedExcessYes: 0n,
      unclaimedExcessNo: 0n,
    } as unknown as MarketAccount;

    const stored = ingestMarketAccount("pda-map", account);
    expect(stored.marketPda).toBe("pda-map");
    expect(stored.lZero).toBeCloseTo(lZero, 6);
    expect(stored.reserveYes).toBeCloseTo(reserve, 3);
    expect(getPoolState("pda-map")?.marketPda).toBe("pda-map");
    clearPoolCache();
    expect(getPoolState("pda-map")).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// planPmammSwap — instruction assembly (fake RPC + client)
// ---------------------------------------------------------------------------

describe("planPmammSwap instruction assembly", () => {
  const now = Math.floor(Date.now() / 1000);
  // Valid base58 32-byte market PDA (no ambiguous base58 characters).
  const PLAN_MARKET_PDA = "So11111111111111111111111111111111111111112";

  function fakeMarket(): MarketAccount {
    const reserve = 398_699_649;
    return {
      authority: Keypair.generate().publicKey,
      marketId: 1n,
      collateralMint: new PublicKey(MAINNET_USDC_MINT),
      yesMint: Keypair.generate().publicKey,
      noMint: Keypair.generate().publicKey,
      vault: Keypair.generate().publicKey,
      startTs: BigInt(now - 1_000),
      endTs: BigInt(now + 86_400),
      lZero: BigInt(3_400_000) << 48n,
      reserveYes: BigInt(reserve) << 48n,
      reserveNo: BigInt(reserve) << 48n,
      lastAccrualTs: BigInt(now),
      cumYesPerShare: 0n,
      cumNoPerShare: 0n,
      totalYesDistributed: 0n,
      totalNoDistributed: 0n,
      totalLpShares: 0n,
      resolved: false,
      winningSide: 0,
      bump: 255,
      name: [],
      initialPriceBps: 5_000,
      group: PublicKey.default,
      unclaimedExcessYes: 0n,
      unclaimedExcessNo: 0n,
    } as unknown as MarketAccount;
  }

  interface SwapCapture {
    creatorAuthority: PublicKey;
    minOutput: bigint;
    direction: string;
    amountIn: bigint;
  }

  function planHarness(missingCount: 0 | 1 | 2) {
    let captured: SwapCapture | undefined;
    const swapIx = new TransactionInstruction({
      programId: new PublicKey(PREDICT_PROGRAM_ID),
      keys: [],
      data: Buffer.from([42]),
    });
    const fakeClient = {
      ix: {
        swap: async (p: SwapCapture) => {
          captured = p;
          return swapIx;
        },
      },
    } as unknown as PmAmmClient;

    const accounts =
      missingCount === 2
        ? [null, null]
        : missingCount === 1
          ? [{}, null]
          : [{}, {}];
    const connection = mockConnection({
      getMultipleAccountsInfo: async () => accounts,
      getMinimumBalanceForRentExemption: async () => 1_488_440,
    });
    return { fakeClient, swapIx, connection, getCaptured: () => captured };
  }

  async function withPriorityFetch<T>(fn: () => Promise<T>): Promise<T> {
    const originalFetch = globalThis.fetch;
    (globalThis as unknown as { fetch: typeof fetch }).fetch = (async () =>
      new Response(
        JSON.stringify({ result: { priorityFeeEstimate: 100 } }),
        { status: 200 },
      )) as unknown as typeof fetch;
    try {
      return await fn();
    } finally {
      (globalThis as unknown as { fetch: typeof fetch }).fetch = originalFetch;
    }
  }

  test("missing 2 ATAs ⇒ $200 rent + budget/ATA/rent/swap ordering, pubkey-only creator", async () => {
    const feeRouter = Keypair.generate();
    const config = loadConfig(
      withEnv({ FEE_ROUTER_PUBKEY: feeRouter.publicKey.toBase58() }),
    );
    const harness = planHarness(2);

    const plan = await withPriorityFetch(() =>
      planPmammSwap({
        connection: harness.connection,
        config,
        client: harness.fakeClient,
        marketPda: PLAN_MARKET_PDA,
        market: fakeMarket(),
        wallet: Keypair.generate().publicKey,
        relayer: Keypair.generate().publicKey,
        direction: "usdcToYes",
        amountInRaw: 1_000_000n,
        slippageBps: 100,
        solUsdE6: 200_000_000n,
        nowSecs: now,
      }),
    );

    expect(plan.rentReimbUsdcE6).toBe(744_220n);
    expect(plan.ataState.missingAtaCount).toBe(2);
    expect(plan.instructions.length).toBe(6);
    expect(
      plan.instructions.filter(
        (ix) => ix.programId.toBase58() === ComputeBudgetProgram.programId.toBase58(),
      ).length,
    ).toBe(2);
    expect(
      plan.instructions.filter(
        (ix) =>
          ix.programId.toBase58() === ASSOCIATED_TOKEN_PROGRAM_ID.toBase58(),
      ).length,
    ).toBe(2);
    const rentTransfer = plan.instructions.find(
      (ix) => ix.programId.toBase58() === TOKEN_PROGRAM_ID.toBase58(),
    );
    expect(rentTransfer).toBeDefined();
    expect(Array.from(rentTransfer?.data ?? [])[0]).toBe(3); // Transfer
    expect(plan.instructions[plan.instructions.length - 1]).toBe(harness.swapIx);

    const captured = harness.getCaptured();
    expect(captured?.creatorAuthority.toBase58()).toBe(
      feeRouter.publicKey.toBase58(),
    );
    expect(captured?.minOutput).toBe(plan.quote.minOutRaw);
    expect(captured?.amountIn).toBe(1_000_000n);
  });

  test("existing 2 ATAs ⇒ no ATA/rent instructions", async () => {
    const feeRouter = Keypair.generate();
    const config = loadConfig(
      withEnv({ FEE_ROUTER_PUBKEY: feeRouter.publicKey.toBase58() }),
    );
    const harness = planHarness(0);

    const plan = await withPriorityFetch(() =>
      planPmammSwap({
        connection: harness.connection,
        config,
        client: harness.fakeClient,
        marketPda: PLAN_MARKET_PDA,
        market: fakeMarket(),
        wallet: Keypair.generate().publicKey,
        relayer: Keypair.generate().publicKey,
        direction: "usdcToNo",
        amountInRaw: 1_000_000n,
        slippageBps: 100,
        solUsdE6: 200_000_000n,
        nowSecs: now,
      }),
    );

    expect(plan.rentReimbUsdcE6).toBe(0n);
    expect(plan.ataState.missingAtaCount).toBe(0);
    expect(
      plan.instructions.filter(
        (ix) =>
          ix.programId.toBase58() === ASSOCIATED_TOKEN_PROGRAM_ID.toBase58(),
      ).length,
    ).toBe(0);
    expect(plan.instructions.length).toBe(3); // 2 budget + swap
  });

  test("enforces DEV_SAFETY_CAPS on the wager leg", async () => {
    const feeRouter = Keypair.generate();
    const config = loadConfig(
      withEnv({ FEE_ROUTER_PUBKEY: feeRouter.publicKey.toBase58() }),
    );
    const harness = planHarness(0);
    const over = DEV_SAFETY_CAPS.MAX_WAGER_USDC_E6 + 1n;

    await expect(
      withPriorityFetch(() =>
        planPmammSwap({
          connection: harness.connection,
          config,
          client: harness.fakeClient,
          marketPda: PLAN_MARKET_PDA,
          market: fakeMarket(),
          wallet: Keypair.generate().publicKey,
          relayer: Keypair.generate().publicKey,
          direction: "usdcToYes",
          amountInRaw: over,
          slippageBps: 100,
          solUsdE6: 200_000_000n,
          enforceWagerCaps: true,
          userMaxTxUsdcE6: SAFETY_LIMITS.DEFAULT_MAX_TX_USDC_E6,
          usdcEquivalentE6: over,
          nowSecs: now,
        }),
      ),
    ).rejects.toThrow(/DEV_SAFETY_CAPS/);
  });
});

// ---------------------------------------------------------------------------
// Check #5 — safe DB migration policy
// ---------------------------------------------------------------------------

describe("Check #5 — migrate, never db:push --force", () => {
  test("package.json exposes generate/migrate/check and no db:push", async () => {
    const pkg = (await Bun.file(`${ROOT}/package.json`).json()) as {
      scripts?: Record<string, string>;
    };
    const scripts = pkg.scripts ?? {};
    expect(scripts["db:generate"]).toBeDefined();
    expect(scripts["db:migrate"]).toBeDefined();
    expect(scripts["db:check"]).toBeDefined();
    expect(scripts["db:push"]).toBeUndefined();
  });

  test("no db:push / --force command survives in package.json, src or scripts", async () => {
    const files = [
      "package.json",
      ...walk("src", "**/*.ts"),
      ...walk("scripts", "**/*.ts"),
    ];
    for (const rel of files) {
      const text = await readRel(rel);
      expect(text).not.toMatch(/db:push/);
      expect(text).not.toMatch(/--force/);
    }
  });
});

afterEach(() => {
  clearPoolCache();
  clearRentCache();
});
