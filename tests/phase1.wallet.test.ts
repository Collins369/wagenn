/**
 * Phase 1 — Wallet / relayer / authority unit + adversarial suites.
 *
 * Covers the Stage A mandatory checks owned by the wallet layer:
 *   - Check #1: grounded non-ATA rent, classic SPL Token program, CloseAccount.
 *   - Check #2: FEE_ROUTER_PRIVATE_KEY blast-radius isolation + authority guard.
 *   - Check #4: Bun-native AES-256-GCM custody + buffer scrubbing.
 * Plus Section 7 relayer guardrails (caps, velocity, idempotency, low balance,
 * priority-fee clamp).
 *
 * No network calls, no real `.env`, no signing/broadcast of live transactions.
 * All connection objects are fakes; the authority "live send" tests use a fully
 * mocked RPC surface so spend is strictly $0.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import {
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionMessage,
  VersionedTransaction,
  type Connection,
  type TransactionInstruction,
} from "@solana/web3.js";
import bs58 from "bs58";

import {
  DEV_SAFETY_CAPS,
  MARKET_CREATION_MAX_SOL_LAMPORTS,
  MAX_AUTHORITY_SOL_LAMPORTS_PROD,
  MAX_PRIORITY_FEE_MICRO_LAMPORTS_DEV,
  PREDICT_PROGRAM_ID,
  SAFETY_LIMITS,
  loadConfig,
} from "../src/config";
import {
  ACCOUNT_SIZES,
  RELAYER_PROGRAM_WHITELIST,
  VelocityLimiter,
  IdempotencyGuard,
  assertProgramWhitelist,
  assertSeedSpendCap,
  assertSponsoredDirectionAllowed,
  assertValidTransactionSignatures,
  assertWagerSpendCaps,
  broadcastAndConfirmIdempotent,
  buildCloseOutcomeAtaInstructions,
  buildIdempotentAtaInstruction,
  calculateRentReimbursementUsdcE6,
  checkRelayerBalance,
  clearRentCache,
  computeCanaryFundingRequirements,
  getDynamicRentLamports,
  getPriorityFeeMicroLamports,
  loadRelayerKeypair,
  sendGuardedTransaction,
} from "../src/wallet/manager";
import {
  loadAuthorityKeypair,
  resetAuthorityGuards,
  sendAuthorityTransaction,
} from "../src/wallet/authoritySigner";
import {
  AUTH_TAG_BYTES,
  IV_BYTES,
  KEK_BYTES,
  SECRET_KEY_BYTES,
  type EncryptedKeyEnvelope,
  decryptSecretKey,
  encryptSecretKey,
  generateEncryptedWallet,
  parseKekHex,
  withDecryptedKeypair,
} from "../src/wallet/crypto";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const ROOT = `${import.meta.dir}/..`;

const MINIMAL_ENV = {
  DATABASE_URL: "postgresql://user:pass@localhost:5432/wagenn",
  HELIUS_RPC_URL: "https://mainnet.helius-rpc.com/?api_key=test-key",
  HELIUS_WS_URL: "wss://mainnet.helius-rpc.com/?api_key=test-key",
} as const;

function withEnv(overrides: Record<string, string | undefined>) {
  return { ...MINIMAL_ENV, ...overrides };
}

function jsonSecret(kp: Keypair): string {
  return JSON.stringify(Array.from(kp.secretKey));
}

function authorityConfig(
  feeRouter: Keypair,
  overrides: Record<string, string | undefined> = {},
) {
  return loadConfig(
    withEnv({
      AUTHORITY_OPS_ENABLED: "true",
      FEE_ROUTER_PRIVATE_KEY: jsonSecret(feeRouter),
      FEE_ROUTER_PUBKEY: feeRouter.publicKey.toBase58(),
      ...overrides,
    }),
  );
}

function liveConfig(
  feeRouter: Keypair,
  relayer: Keypair,
  overrides: Record<string, string | undefined> = {},
) {
  return loadConfig(
    withEnv({
      LIVE_TRADING_ENABLED: "true",
      AUTHORITY_OPS_ENABLED: "true",
      RELAYER_PRIVATE_KEY: jsonSecret(relayer),
      FEE_ROUTER_PRIVATE_KEY: jsonSecret(feeRouter),
      FEE_ROUTER_PUBKEY: feeRouter.publicKey.toBase58(),
      WAGENN_MASTER_KEK_HEX: "a".repeat(64),
      ...overrides,
    }),
  );
}

function captureError(fn: () => unknown): Error {
  try {
    fn();
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
  throw new Error("expected the function to throw, but it returned normally");
}

const VALID_BLOCKHASH = "11111111111111111111111111111111";

function mockConnection(partial: Record<string, unknown>): Connection {
  return partial as unknown as Connection;
}

function listTs(relDir: string): string[] {
  return Array.from(
    new Bun.Glob("*.ts").scanSync({ cwd: `${ROOT}/${relDir}` }),
  ).map((file) => `${relDir}/${file}`);
}

async function readRel(relPath: string): Promise<string> {
  return Bun.file(`${ROOT}/${relPath}`).text();
}

beforeEach(() => {
  clearRentCache();
  resetAuthorityGuards();
});

afterEach(() => {
  resetAuthorityGuards();
});

// ---------------------------------------------------------------------------
// Check #1 — grounded non-ATA rent, token program, CloseAccount
// ---------------------------------------------------------------------------

describe("Check #1 — grounded rent + classic SPL Token", () => {
  test("ACCOUNT_SIZES exactly match the live grounding", () => {
    expect(ACCOUNT_SIZES.ATA).toBe(165);
    expect(ACCOUNT_SIZES.COMMIT_POSITION).toBe(106);
    expect(ACCOUNT_SIZES.LP_POSITION).toBe(145);
    expect(ACCOUNT_SIZES.MARKET).toBe(443);
    expect(ACCOUNT_SIZES.COMMITMENT_VAULT).toBe(288);
    // F4: launch-created accounts (measured live: 82B mint, 607B metadata).
    expect(ACCOUNT_SIZES.MINT).toBe(82);
    expect(ACCOUNT_SIZES.METAPLEX_METADATA).toBe(607);
  });

  test("relayer whitelist uses classic SPL Token, never Token-2022", () => {
    const classicToken = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
    const token2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
    expect(TOKEN_PROGRAM_ID.toBase58()).toBe(classicToken);
    expect(RELAYER_PROGRAM_WHITELIST.has(classicToken)).toBe(true);
    expect(RELAYER_PROGRAM_WHITELIST.has(ASSOCIATED_TOKEN_PROGRAM_ID.toBase58())).toBe(
      true,
    );
    expect(RELAYER_PROGRAM_WHITELIST.has(token2022)).toBe(false);
  });

  test("no source file references the Token-2022 program", async () => {
    const files = [...listTs("src/wallet"), ...listTs("src/core")];
    for (const rel of files) {
      const source = await readRel(rel);
      expect(source).not.toMatch(/TokenzQd|TOKEN_2022_PROGRAM_ID/);
    }
  });

  const S165 = 1_488_440n;
  const S106 = 1_188_720n;
  const S145 = 1_386_840n;
  const SOL_6593E6 = 65_930_000n;
  const SOL_200E6 = 200_000_000n;

  function rent(
    solUsdE6: bigint,
    ataCount: 0 | 1 | 2 | 3,
    commitPosition = false,
    lpPosition = false,
  ): bigint {
    return calculateRentReimbursementUsdcE6({
      missing: { ataCount, commitPosition, lpPosition },
      rentLamportsBySize: { s165: S165, s106: S106, s145: S145 },
      solUsdE6,
    });
  }

  test("$65.93/SOL — the $0.15 floor dominates", () => {
    expect(rent(SOL_6593E6, 0)).toBe(0n);
    expect(rent(SOL_6593E6, 1)).toBe(150_000n);
    expect(rent(SOL_6593E6, 2)).toBe(300_000n);
    expect(rent(SOL_6593E6, 0, true)).toBe(150_000n);
    expect(rent(SOL_6593E6, 0, false, true)).toBe(150_000n);
    expect(rent(SOL_6593E6, 0, true, true)).toBe(300_000n);
  });

  test("$200/SOL — the 1.25x live-rent multiplier dominates", () => {
    // 1 ATA: ceil(floor(1_488_440 * 0.2) * 1.25) = 372_110
    expect(rent(SOL_200E6, 1)).toBe(372_110n);
    expect(rent(SOL_200E6, 2)).toBe(744_220n);
    expect(rent(SOL_200E6, 0, true)).toBe(297_180n);
    expect(rent(SOL_200E6, 0, false, true)).toBe(346_710n);
    expect(rent(SOL_200E6, 0, true, true)).toBe(643_890n);
    expect(rent(SOL_200E6, 2, true, true)).toBe(1_388_110n);
  });

  test("rejects malformed rent parameters", () => {
    expect(() => rent(0n, 2)).toThrow(/positive/);
    expect(() =>
      calculateRentReimbursementUsdcE6({
        missing: { ataCount: 4 as unknown as 0 },
        rentLamportsBySize: { s165: S165 },
        solUsdE6: SOL_200E6,
      }),
    ).toThrow(/between 0 and 3/);
    expect(() =>
      calculateRentReimbursementUsdcE6({
        missing: { ataCount: 0, commitPosition: true },
        rentLamportsBySize: { s165: S165 },
        solUsdE6: SOL_200E6,
      }),
    ).toThrow(/s106 is required/);
    expect(() =>
      calculateRentReimbursementUsdcE6({
        missing: { ataCount: 0, lpPosition: true },
        rentLamportsBySize: { s165: S165 },
        solUsdE6: SOL_200E6,
      }),
    ).toThrow(/s145 is required/);
  });

  test("getDynamicRentLamports always calls the RPC (never hardcoded)", async () => {
    let calls = 0;
    const connection = mockConnection({
      getMinimumBalanceForRentExemption: async (size: number) => {
        calls += 1;
        expect(size).toBe(165);
        return 1_488_440;
      },
    });
    await expect(getDynamicRentLamports(connection, 165)).resolves.toBe(
      1_488_440n,
    );
    // Second read is served from the short TTL cache.
    await expect(getDynamicRentLamports(connection, 165)).resolves.toBe(
      1_488_440n,
    );
    expect(calls).toBe(1);
    clearRentCache();
    await getDynamicRentLamports(connection, 165);
    expect(calls).toBe(2);
  });

  test("CloseAccount builder emits ONLY SPL CloseAccount (never PREDICT PDAs)", () => {
    const owner = Keypair.generate().publicKey;
    const destination = Keypair.generate().publicKey;
    const yesAta = Keypair.generate().publicKey;
    const noAta = Keypair.generate().publicKey;
    const instructions = buildCloseOutcomeAtaInstructions({
      owner,
      destination,
      tokenAccounts: { yesAta, noAta },
    });

    expect(instructions.length).toBe(2);
    for (const ix of instructions) {
      // Classic SPL Token program, CloseAccount discriminator (9).
      expect(ix.programId.toBase58()).toBe(TOKEN_PROGRAM_ID.toBase58());
      expect(Array.from(ix.data)).toEqual([9]);
      // account / destination / authority — never a PREDICT PDA owner.
      expect(ix.keys.length).toBe(3);
      expect(ix.keys[0]?.pubkey.toBase58()).toBeDefined();
    }
    const programIds = new Set(instructions.map((ix) => ix.programId.toBase58()));
    expect(programIds.has(PREDICT_PROGRAM_ID)).toBe(false);
  });

  test("CloseAccount builder ignores absent token accounts", () => {
    const instructions = buildCloseOutcomeAtaInstructions({
      owner: Keypair.generate().publicKey,
      destination: Keypair.generate().publicKey,
      tokenAccounts: {},
    });
    expect(instructions).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Check #2 — FEE_ROUTER_PRIVATE_KEY blast-radius isolation
// ---------------------------------------------------------------------------

describe("Check #2 — authority key blast radius", () => {
  test("no src/core file or manager.ts reads the authority private key", async () => {
    const files = [...listTs("src/core"), "src/wallet/manager.ts"];
    for (const rel of files) {
      const source = await readRel(rel);
      expect(source).not.toMatch(/FEE_ROUTER_PRIVATE_KEY/);
      expect(source).not.toMatch(/feeRouterPrivateKey/);
      expect(source).not.toMatch(/authoritySigner/);
      expect(source).not.toMatch(/loadAuthorityKeypair/);
    }
  });

  test("manager never imports the isolated authority signer", async () => {
    const source = await readRel("src/wallet/manager.ts");
    expect(source).not.toMatch(/from\s+["'][^"']*authoritySigner["']/);
    // Hot path uses the PUBLIC fee-router key only.
    expect(source).toMatch(/getFeeRouterPubkey/);
  });

  test("loadAuthorityKeypair rejects when AUTHORITY_OPS_ENABLED=false", () => {
    const feeRouter = Keypair.generate();
    const config = loadConfig(
      withEnv({
        FEE_ROUTER_PRIVATE_KEY: jsonSecret(feeRouter),
        FEE_ROUTER_PUBKEY: feeRouter.publicKey.toBase58(),
      }),
    );
    expect(() => loadAuthorityKeypair(config)).toThrow(
      /AUTHORITY_OPS_ENABLED must be true/,
    );
  });

  test("loadAuthorityKeypair rejects a private key that does not derive the pubkey", () => {
    const feeRouter = Keypair.generate();
    const attacker = Keypair.generate();
    const config = authorityConfig(feeRouter, {
      FEE_ROUTER_PUBKEY: attacker.publicKey.toBase58(),
    });
    expect(() => loadAuthorityKeypair(config)).toThrow(/does not match/);
  });

  test("loadAuthorityKeypair accepts a matching keypair", () => {
    const feeRouter = Keypair.generate();
    const config = authorityConfig(feeRouter);
    const loaded = loadAuthorityKeypair(config);
    expect(loaded.publicKey.toBase58()).toBe(feeRouter.publicKey.toBase58());
    loaded.secretKey.fill(0);
    feeRouter.secretKey.fill(0);
  });

  test("loadAuthorityKeypair rejects malformed secret material", () => {
    const feeRouter = Keypair.generate();
    const badJson = authorityConfig(feeRouter, {
      FEE_ROUTER_PRIVATE_KEY: "not-json-or-base58!!",
    });
    expect(() => loadAuthorityKeypair(badJson)).toThrow(
      /neither base58 nor a JSON byte array/,
    );
    const shortJson = authorityConfig(feeRouter, {
      FEE_ROUTER_PRIVATE_KEY: JSON.stringify([1, 2, 3]),
    });
    expect(() => loadAuthorityKeypair(shortJson)).toThrow(/64 bytes/);
  });

  test("sendAuthorityTransaction refuses AUTHORITY_OPS_ENABLED=false", async () => {
    const feeRouter = Keypair.generate();
    const config = { ...authorityConfig(feeRouter), authorityOpsEnabled: false };
    await expect(
      sendAuthorityTransaction({
        connection: mockConnection({}),
        config,
        authorityOp: "resolveMarket",
        instructions: [],
        feePayer: feeRouter.publicKey,
        signers: [feeRouter],
        maxSolSpendLamports: 1_000_000n,
        idempotencyKey: "k1",
      }),
    ).rejects.toThrow(/AUTHORITY_OPS_ENABLED must be true/);
  });

  test("sendAuthorityTransaction allows prod-ceiling ops with DEV_SAFETY_CAPS=false and rejects >50M", async () => {
    const feeRouter = Keypair.generate();
    const config = { ...authorityConfig(feeRouter), devSafetyCaps: false };
    // A dry-run connection proves the request proceeds past the retired blanket
    // dev-caps refusal all the way to simulation (i.e. it is ALLOWED).
    const connection = mockConnection({
      getLatestBlockhash: async () => ({
        blockhash: VALID_BLOCKHASH,
        lastValidBlockHeight: 1,
      }),
      simulateTransaction: async () => ({
        value: { err: null, logs: [], unitsConsumed: 5_000 },
      }),
    });
    const allowed = await sendAuthorityTransaction({
      connection,
      config,
      authorityOp: "initializeMarket",
      instructions: [
        ComputeBudgetProgram.setComputeUnitLimit({ units: 100_000 }),
      ],
      feePayer: feeRouter.publicKey,
      signers: [feeRouter],
      maxAuthoritySolLamports: MAX_AUTHORITY_SOL_LAMPORTS_PROD,
      maxSolSpendLamports: MAX_AUTHORITY_SOL_LAMPORTS_PROD,
      idempotencyKey: "prod-allow",
    });
    expect(allowed.simulated).toBe(true);
    expect(allowed.sent).toBe(false);

    // One lamport above the production ceiling is rejected.
    await expect(
      sendAuthorityTransaction({
        connection,
        config,
        authorityOp: "initializeMarket",
        instructions: [],
        feePayer: feeRouter.publicKey,
        signers: [feeRouter],
        maxAuthoritySolLamports: MAX_AUTHORITY_SOL_LAMPORTS_PROD,
        maxSolSpendLamports: MAX_AUTHORITY_SOL_LAMPORTS_PROD + 1n,
        idempotencyKey: "prod-reject",
      }),
    ).rejects.toThrow(/production authority cap/);
  });

  test("sendAuthorityTransaction with DEV_SAFETY_CAPS=true allows market creation (40M) and rejects >40M", async () => {
    const feeRouter = Keypair.generate();
    const config = authorityConfig(feeRouter); // dev caps on
    const connection = mockConnection({
      getLatestBlockhash: async () => ({
        blockhash: VALID_BLOCKHASH,
        lastValidBlockHeight: 1,
      }),
      simulateTransaction: async () => ({
        value: { err: null, logs: [], unitsConsumed: 5_000 },
      }),
    });
    // Market creation passes both the opt-in and absolute dev ceilings at 40M.
    const allowed = await sendAuthorityTransaction({
      connection,
      config,
      authorityOp: "initializeMarket",
      instructions: [
        ComputeBudgetProgram.setComputeUnitLimit({ units: 100_000 }),
      ],
      feePayer: feeRouter.publicKey,
      signers: [feeRouter],
      maxAuthoritySolLamports: MARKET_CREATION_MAX_SOL_LAMPORTS,
      maxSolSpendLamports: MARKET_CREATION_MAX_SOL_LAMPORTS,
      idempotencyKey: "dev-allow-40m",
    });
    expect(allowed.simulated).toBe(true);
    expect(allowed.sent).toBe(false);

    await expect(
      sendAuthorityTransaction({
        connection,
        config,
        authorityOp: "initializeMarket",
        instructions: [],
        feePayer: feeRouter.publicKey,
        signers: [feeRouter],
        maxAuthoritySolLamports: MARKET_CREATION_MAX_SOL_LAMPORTS,
        maxSolSpendLamports: MARKET_CREATION_MAX_SOL_LAMPORTS + 1n,
        idempotencyKey: "dev-reject-40m",
      }),
    ).rejects.toThrow(/exceeds the dev cap/);
  });

  test("DEV_SAFETY_CAPS=false does not weaken whitelist / simulation / idempotency guards", async () => {
    const feeRouter = Keypair.generate();
    const config = { ...authorityConfig(feeRouter), devSafetyCaps: false };

    // Whitelist still enforced.
    const rogue = {
      programId: Keypair.generate().publicKey,
      keys: [],
      data: Buffer.alloc(0),
    } as unknown as TransactionInstruction;
    await expect(
      sendAuthorityTransaction({
        connection: mockConnection({}),
        config,
        authorityOp: "initializeMarket",
        instructions: [rogue],
        feePayer: feeRouter.publicKey,
        signers: [feeRouter],
        maxSolSpendLamports: 1_000_000n,
        idempotencyKey: "prod-whitelist",
      }),
    ).rejects.toThrow(/not in the relayer whitelist/);

    // Simulation gate still enforced.
    const simFail = mockConnection({
      getLatestBlockhash: async () => ({
        blockhash: VALID_BLOCKHASH,
        lastValidBlockHeight: 1,
      }),
      simulateTransaction: async () => ({
        value: {
          err: { InstructionError: [0, { Custom: 1 }] },
          logs: ["Program log: boom"],
          unitsConsumed: 1,
        },
      }),
    });
    await expect(
      sendAuthorityTransaction({
        connection: simFail,
        config,
        authorityOp: "initializeMarket",
        instructions: [
          ComputeBudgetProgram.setComputeUnitLimit({ units: 100_000 }),
        ],
        feePayer: feeRouter.publicKey,
        signers: [feeRouter],
        maxSolSpendLamports: 1_000_000n,
        idempotencyKey: "prod-sim",
      }),
    ).rejects.toThrow(/simulation failed/);

    // Idempotency guard still enforced.
    const guard = new IdempotencyGuard();
    guard.record("prod-idem", "ExistingProdSig");
    await expect(
      sendAuthorityTransaction({
        connection: mockConnection({
          getSignatureStatuses: async () => ({ value: [null] }),
        }),
        config,
        authorityOp: "initializeMarket",
        instructions: [],
        feePayer: feeRouter.publicKey,
        signers: [feeRouter],
        maxSolSpendLamports: 1_000_000n,
        idempotencyKey: "prod-idem",
        guard,
      }),
    ).rejects.toThrow(/refusing to retry blindly/);
  });

  test("sendAuthorityTransaction enforces the SOL spend cap", async () => {
    const feeRouter = Keypair.generate();
    const config = authorityConfig(feeRouter);
    await expect(
      sendAuthorityTransaction({
        connection: mockConnection({}),
        config,
        authorityOp: "initializeMarket",
        instructions: [],
        feePayer: feeRouter.publicKey,
        signers: [feeRouter],
        maxSolSpendLamports: DEV_SAFETY_CAPS.MAX_WAGER_LAMPORTS_E9 + 1n,
        idempotencyKey: "k3",
      }),
    ).rejects.toThrow(/exceeds the dev cap/);
    await expect(
      sendAuthorityTransaction({
        connection: mockConnection({}),
        config,
        authorityOp: "initializeMarket",
        instructions: [],
        feePayer: feeRouter.publicKey,
        signers: [feeRouter],
        maxSolSpendLamports: 0n,
        idempotencyKey: "k4",
      }),
    ).rejects.toThrow(/must be positive/);
  });

  test("sendAuthorityTransaction enforces the top-level whitelist", async () => {
    const feeRouter = Keypair.generate();
    const config = authorityConfig(feeRouter);
    const rogueProgram = Keypair.generate().publicKey;
    const rogue = {
      programId: rogueProgram,
      keys: [],
      data: Buffer.alloc(0),
    } as unknown as TransactionInstruction;
    await expect(
      sendAuthorityTransaction({
        connection: mockConnection({}),
        config,
        authorityOp: "initializeMarket",
        instructions: [rogue],
        feePayer: feeRouter.publicKey,
        signers: [feeRouter],
        maxSolSpendLamports: 1_000_000n,
        idempotencyKey: "k5",
      }),
    ).rejects.toThrow(/not in the relayer whitelist/);
  });

  test("sendAuthorityTransaction enforces the 1,232-byte cap", async () => {
    const feeRouter = Keypair.generate();
    const config = authorityConfig(feeRouter);
    const bigInstruction = {
      programId: new PublicKey(PREDICT_PROGRAM_ID),
      keys: [],
      data: Buffer.alloc(1_100),
    } as unknown as TransactionInstruction;
    const connection = mockConnection({
      getLatestBlockhash: async () => ({
        blockhash: VALID_BLOCKHASH,
        lastValidBlockHeight: 1,
      }),
    });
    await expect(
      sendAuthorityTransaction({
        connection,
        config,
        authorityOp: "initializeMarket",
        instructions: [bigInstruction],
        feePayer: feeRouter.publicKey,
        signers: [feeRouter],
        maxSolSpendLamports: 1_000_000n,
        idempotencyKey: "k6",
      }),
    ).rejects.toThrow(/exceeds 1232/);
  });

  test("sendAuthorityTransaction always gates on simulateTransaction()", async () => {
    const feeRouter = Keypair.generate();
    const config = authorityConfig(feeRouter);
    let simulated = 0;
    const connection = mockConnection({
      getLatestBlockhash: async () => ({
        blockhash: VALID_BLOCKHASH,
        lastValidBlockHeight: 1,
      }),
      simulateTransaction: async () => {
        simulated += 1;
        return {
          value: {
            err: { InstructionError: [0, { Custom: 1 }] },
            logs: ["Program log: boom"],
            unitsConsumed: 123,
          },
        };
      },
    });
    await expect(
      sendAuthorityTransaction({
        connection,
        config,
        authorityOp: "initializeMarket",
        instructions: [
          ComputeBudgetProgram.setComputeUnitLimit({ units: 100_000 }),
        ],
        feePayer: feeRouter.publicKey,
        signers: [feeRouter],
        maxSolSpendLamports: 1_000_000n,
        idempotencyKey: "k7",
      }),
    ).rejects.toThrow(/simulation failed/);
    expect(simulated).toBe(1);
  });

  test("dry-run authority op never signs or broadcasts ($0)", async () => {
    const feeRouter = Keypair.generate();
    const config = authorityConfig(feeRouter); // liveTradingEnabled=false
    let sendCalls = 0;
    const connection = mockConnection({
      getLatestBlockhash: async () => ({
        blockhash: VALID_BLOCKHASH,
        lastValidBlockHeight: 1,
      }),
      simulateTransaction: async () => ({
        value: { err: null, logs: [], unitsConsumed: 5_000 },
      }),
      sendRawTransaction: async () => {
        sendCalls += 1;
        return "unexpected";
      },
    });
    const result = await sendAuthorityTransaction({
      connection,
      config,
      authorityOp: "initializeMarket",
      instructions: [
        ComputeBudgetProgram.setComputeUnitLimit({ units: 100_000 }),
      ],
      feePayer: feeRouter.publicKey,
      signers: [feeRouter],
      maxSolSpendLamports: 1_000_000n,
      idempotencyKey: "k8",
    });
    expect(result.simulated).toBe(true);
    expect(result.sent).toBe(false);
    expect(result.signature).toBeNull();
    expect(result.serializedBytes).toBeLessThanOrEqual(1_232);
    expect(sendCalls).toBe(0);
  });

  test("idempotency guard blocks blind retries of an unknown-status signature", async () => {
    const feeRouter = Keypair.generate();
    const config = authorityConfig(feeRouter);
    const guard = new IdempotencyGuard();
    guard.record("idem-1", "ExistingSignature111");
    const connection = mockConnection({
      getSignatureStatuses: async () => ({ value: [null] }),
    });
    await expect(
      sendAuthorityTransaction({
        connection,
        config,
        authorityOp: "initializeMarket",
        instructions: [
          {
            programId: new PublicKey(PREDICT_PROGRAM_ID),
            keys: [],
            data: Buffer.alloc(0),
          } as unknown as TransactionInstruction,
        ],
        feePayer: feeRouter.publicKey,
        signers: [feeRouter],
        maxSolSpendLamports: 1_000_000n,
        idempotencyKey: "idem-1",
        guard,
      }),
    ).rejects.toThrow(/refusing to retry blindly/);
  });

  test("idempotency guard returns the already-confirmed signature (no re-send)", async () => {
    const feeRouter = Keypair.generate();
    const config = authorityConfig(feeRouter);
    const guard = new IdempotencyGuard();
    guard.record("idem-2", "ExistingSignature222");
    let sendCalls = 0;
    const connection = mockConnection({
      getSignatureStatuses: async () => ({
        value: [{ confirmationStatus: "confirmed", err: null }],
      }),
      sendRawTransaction: async () => {
        sendCalls += 1;
        return "unexpected";
      },
    });
    const result = await sendAuthorityTransaction({
      connection,
      config,
      authorityOp: "initializeMarket",
      instructions: [
        {
          programId: new PublicKey(PREDICT_PROGRAM_ID),
          keys: [],
          data: Buffer.alloc(0),
        } as unknown as TransactionInstruction,
      ],
      feePayer: feeRouter.publicKey,
      signers: [feeRouter],
      maxSolSpendLamports: 1_000_000n,
      idempotencyKey: "idem-2",
      guard,
    });
    expect(result.sent).toBe(false);
    expect(result.signature).toBe("ExistingSignature222");
    expect(sendCalls).toBe(0);
  });

  test("authority rate limiter caps live sends at 5/minute", async () => {
    const feeRouter = Keypair.generate();
    const relayer = Keypair.generate();
    const config = liveConfig(feeRouter, relayer);
    let sends = 0;
    const connection = mockConnection({
      getLatestBlockhash: async () => ({
        blockhash: VALID_BLOCKHASH,
        lastValidBlockHeight: 1,
      }),
      simulateTransaction: async () => ({
        value: { err: null, logs: [], unitsConsumed: 5_000 },
      }),
      getSignatureStatuses: async () => ({
        value: [{ confirmationStatus: "confirmed", slot: 1, err: null }],
      }),
      getBlockHeight: async () => 1,
      sendRawTransaction: async () => {
        sends += 1;
        return `MockSig${sends}`;
      },
      confirmTransaction: async () => ({ value: { err: null } }),
    });

    for (let i = 0; i < 5; i += 1) {
      const result = await sendAuthorityTransaction({
        connection,
        config,
        authorityOp: "resolveMarket",
        instructions: [
          ComputeBudgetProgram.setComputeUnitLimit({ units: 100_000 }),
        ],
        feePayer: feeRouter.publicKey,
        signers: [feeRouter],
        maxSolSpendLamports: 1_000_000n,
        idempotencyKey: `rate-${i}`,
      });
      expect(result.sent).toBe(true);
    }
    expect(sends).toBe(5);

    await expect(
      sendAuthorityTransaction({
        connection,
        config,
        authorityOp: "resolveMarket",
        instructions: [
          ComputeBudgetProgram.setComputeUnitLimit({ units: 100_000 }),
        ],
        feePayer: feeRouter.publicKey,
        signers: [feeRouter],
        maxSolSpendLamports: 1_000_000n,
        idempotencyKey: "rate-6",
      }),
    ).rejects.toThrow(/velocity limit/i);
    expect(sends).toBe(5);
  });
});

// ---------------------------------------------------------------------------
// Section 7 relayer guardrails (caps, velocity, balance, priority fee)
// ---------------------------------------------------------------------------

describe("Check #2 — LIVE_TRADING_ENABLED vs AUTHORITY_OPS_ENABLED split", () => {
  test("live trading needs the relayer key + PUBLIC fee-router key + KEK only", () => {
    const feeRouter = Keypair.generate();
    const config = loadConfig(
      withEnv({
        LIVE_TRADING_ENABLED: "true",
        RELAYER_PRIVATE_KEY: "relayer-test-secret",
        FEE_ROUTER_PUBKEY: feeRouter.publicKey.toBase58(),
        WAGENN_MASTER_KEK_HEX: "a".repeat(64),
      }),
    );
    expect(config.liveTradingEnabled).toBe(true);
    // The hot path must never carry the authority private key.
    expect(config.feeRouterPrivateKey).toBeUndefined();
  });

  test("authority ops require the private fee-router key and pubkey", () => {
    const feeRouter = Keypair.generate();
    expect(() =>
      loadConfig(withEnv({ AUTHORITY_OPS_ENABLED: "true" })),
    ).toThrow(/FEE_ROUTER_PRIVATE_KEY/);
    const config = loadConfig(
      withEnv({
        AUTHORITY_OPS_ENABLED: "true",
        FEE_ROUTER_PRIVATE_KEY: jsonSecret(feeRouter),
        FEE_ROUTER_PUBKEY: feeRouter.publicKey.toBase58(),
      }),
    );
    expect(config.authorityOpsEnabled).toBe(true);
  });
});

describe("relayer guardrails", () => {
  const config = loadConfig(withEnv({}));

  test("dust floor rejects $0.99 / 0.009 SOL and accepts the floor", () => {
    expect(() =>
      assertWagerSpendCaps({
        config,
        userMaxTxUsdcE6: SAFETY_LIMITS.DEFAULT_MAX_TX_USDC_E6,
        inputAsset: "USDC",
        amountRaw: 999_999n,
        usdcEquivalentE6: 999_999n,
      }),
    ).toThrow(/below the \$1.00 floor/);
    expect(() =>
      assertWagerSpendCaps({
        config,
        userMaxTxUsdcE6: SAFETY_LIMITS.DEFAULT_MAX_TX_USDC_E6,
        inputAsset: "USDC",
        amountRaw: 1_000_000n,
        usdcEquivalentE6: 1_000_000n,
      }),
    ).not.toThrow();

    expect(() =>
      assertWagerSpendCaps({
        config,
        userMaxTxUsdcE6: SAFETY_LIMITS.DEFAULT_MAX_TX_USDC_E6,
        inputAsset: "SOL",
        amountRaw: 9_999_999n,
        usdcEquivalentE6: 2_000_000n,
      }),
    ).toThrow(/below the 0.01 SOL floor/);
    expect(() =>
      assertWagerSpendCaps({
        config,
        userMaxTxUsdcE6: SAFETY_LIMITS.DEFAULT_MAX_TX_USDC_E6,
        inputAsset: "SOL",
        amountRaw: 10_000_000n,
        usdcEquivalentE6: 2_000_000n,
      }),
    ).not.toThrow();
  });

  test("DEV_SAFETY_CAPS rejects $2.01 USDC / 0.031 SOL / $10.01 seed", () => {
    expect(() =>
      assertWagerSpendCaps({
        config,
        userMaxTxUsdcE6: SAFETY_LIMITS.DEFAULT_MAX_TX_USDC_E6,
        inputAsset: "USDC",
        amountRaw: 2_000_001n,
        usdcEquivalentE6: 2_000_001n,
      }),
    ).toThrow(/exceeds \$2.00 USDC/);
    expect(() =>
      assertWagerSpendCaps({
        config,
        userMaxTxUsdcE6: SAFETY_LIMITS.DEFAULT_MAX_TX_USDC_E6,
        inputAsset: "SOL",
        amountRaw: 30_000_001n,
        usdcEquivalentE6: 2_000_000n,
      }),
    ).toThrow(/exceeds 0.03 SOL/);
    expect(() => assertSeedSpendCap({ config, seedUsdcE6: 10_000_001n })).toThrow(
      /exceeds \$10.00 USDC/,
    );
    expect(() =>
      assertSeedSpendCap({ config, seedUsdcE6: 10_000_000n }),
    ).not.toThrow();
  });

  test("per-user transaction cap is enforced before signing", () => {
    expect(() =>
      assertWagerSpendCaps({
        config,
        userMaxTxUsdcE6: 1_500_000n,
        inputAsset: "USDC",
        amountRaw: 1_500_001n,
        usdcEquivalentE6: 1_500_001n,
      }),
    ).toThrow(/per-transaction cap/);
  });

  test("0%-fee YES↔NO swaps are never sponsored", () => {
    expect(() => assertSponsoredDirectionAllowed("yesToNo")).toThrow(
      /Refusing to sponsor/,
    );
    expect(() => assertSponsoredDirectionAllowed("noToYes")).toThrow(
      /Refusing to sponsor/,
    );
    expect(() => assertSponsoredDirectionAllowed("usdcToYes")).not.toThrow();
    expect(() => assertSponsoredDirectionAllowed("usdcToNo")).not.toThrow();
  });

  test("velocity limiter enforces 5/minute and 40/day", () => {
    const limiter = new VelocityLimiter();
    const t0 = 1_000_000_000_000;
    for (let i = 0; i < 5; i += 1) limiter.consume("actor", t0 + i);
    expect(() => limiter.consume("actor", t0 + 5)).toThrow(/5 transactions\/minute/);

    const daily = new VelocityLimiter();
    // One transaction per minute for 40 minutes: never trips the minute cap.
    for (let i = 0; i < 40; i += 1) daily.consume("actor", t0 + i * 60_000);
    expect(() => daily.consume("actor", t0 + 40 * 60_000)).toThrow(
      /40 transactions\/day/,
    );
  });

  test("relayer low-balance alert fires below 0.25 SOL", async () => {
    let alerted = false;
    const low = mockConnection({ getBalance: async () => 249_999_999 });
    const info = await checkRelayerBalance(low, Keypair.generate().publicKey, () => {
      alerted = true;
    });
    expect(info.isLow).toBe(true);
    expect(alerted).toBe(true);

    let alertedOk = false;
    const ok = mockConnection({ getBalance: async () => 250_000_000 });
    const infoOk = await checkRelayerBalance(ok, Keypair.generate().publicKey, () => {
      alertedOk = true;
    });
    expect(infoOk.isLow).toBe(false);
    expect(alertedOk).toBe(false);
  });

  test("priority fee is clamped to the dev cap", async () => {
    const originalFetch = globalThis.fetch;
    const responses: Array<unknown> = [
      { result: { priorityFeeEstimate: 950_000 } },
      { result: { priorityFeeLevels: { medium: 42 } } },
      { result: {} },
    ];
    let call = 0;
    (globalThis as unknown as { fetch: typeof fetch }).fetch = (async () => {
      const body = responses[call] ?? {};
      call += 1;
      return new Response(JSON.stringify(body), { status: 200 });
    }) as unknown as typeof fetch;
    try {
      const high = await getPriorityFeeMicroLamports(
        config.heliusRpcUrl,
        ["acct"],
        config,
      );
      expect(high).toBe(MAX_PRIORITY_FEE_MICRO_LAMPORTS_DEV);
      const medium = await getPriorityFeeMicroLamports(
        config.heliusRpcUrl,
        ["acct"],
        config,
      );
      // Sane mainnet landing floor: 25,000 µLamports/CU even when `medium` is low.
      expect(medium).toBe(25_000);
      expect(medium).toBeGreaterThanOrEqual(25_000);
      expect(medium).toBeLessThanOrEqual(MAX_PRIORITY_FEE_MICRO_LAMPORTS_DEV);
      await expect(
        getPriorityFeeMicroLamports(config.heliusRpcUrl, ["acct"], config),
      ).rejects.toThrow(/no usable estimate/);
    } finally {
      (globalThis as unknown as { fetch: typeof fetch }).fetch = originalFetch;
    }
  });

  test("relayer keypair loader rejects malformed values", () => {
    const configNoKey = loadConfig(withEnv({}));
    expect(() => loadRelayerKeypair(configNoKey)).toThrow(/not configured/);
    const bad = loadConfig(withEnv({ RELAYER_PRIVATE_KEY: "!!!not-base58!!!" }));
    expect(() => loadRelayerKeypair(bad)).toThrow(/neither base58/);
    const short = loadConfig(withEnv({ RELAYER_PRIVATE_KEY: JSON.stringify([1]) }));
    expect(() => loadRelayerKeypair(short)).toThrow(/64-byte/);
  });
});

// ---------------------------------------------------------------------------
// Check #4 — Bun-native AES-256-GCM custody
// ---------------------------------------------------------------------------

describe("Check #4 — Bun-native crypto custody", () => {
  const KEK_HEX = "ab".repeat(32);

  test("package.json contains zero native C/Rust crypto bindings", async () => {
    const pkg = (await Bun.file(`${ROOT}/package.json`).json()) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const names = [
      ...Object.keys(pkg.dependencies ?? {}),
      ...Object.keys(pkg.devDependencies ?? {}),
    ]
      .join(" ")
      .toLowerCase();
    for (const banned of [
      "@napi-rs/",
      "argon2",
      "bcrypt",
      "libsodium",
      "sodium-native",
      "secp256k1",
      "scrypt",
      "node-gyp",
    ]) {
      expect(names).not.toContain(banned);
    }
  });

  test("crypto.ts uses only Bun/Node builtin crypto with no secret logging", async () => {
    const source = await readRel("src/wallet/crypto.ts");
    expect(source).toMatch(/from ["'](?:node:)?crypto["']/);
    for (const banned of [
      "@napi-rs",
      "argon2",
      "bcrypt",
      "libsodium",
      "sodium-native",
      "secp256k1",
      "scrypt",
      "node-gyp",
    ]) {
      expect(source.toLowerCase()).not.toContain(banned);
    }
    expect(source).not.toMatch(/console\.(log|error|warn|debug)/);
  });

  test("envelope constants match AES-256-GCM", () => {
    expect(KEK_BYTES).toBe(32);
    expect(IV_BYTES).toBe(12);
    expect(AUTH_TAG_BYTES).toBe(16);
    expect(SECRET_KEY_BYTES).toBe(64);
  });

  test("parseKekHex accepts 32 bytes and rejects malformed hex", () => {
    const kek = parseKekHex(KEK_HEX);
    expect(kek.length).toBe(32);
    kek.fill(0);
    expect(() => parseKekHex("zz".repeat(32))).toThrow(/64 hexadecimal/);
    expect(() => parseKekHex("ab")).toThrow(/64 hexadecimal/);
  });

  test("AES-256-GCM round-trip and unique IV/ciphertext per encryption", () => {
    const kek = parseKekHex(KEK_HEX);
    const kp = Keypair.generate();
    const original = Buffer.from(kp.secretKey);

    const envelopes = Array.from({ length: 5 }, () =>
      encryptSecretKey(kp.secretKey, kek),
    );
    // Encrypt never mutates the caller's secret.
    expect(Buffer.from(kp.secretKey).equals(original)).toBe(true);
    expect(new Set(envelopes.map((e) => e.encIvB64)).size).toBe(5);
    expect(new Set(envelopes.map((e) => e.encSecretKeyB64)).size).toBe(5);

    const decrypted = decryptSecretKey(envelopes[0] as EncryptedKeyEnvelope, kek);
    expect(decrypted.length).toBe(64);
    expect(Buffer.from(decrypted).equals(original)).toBe(true);
    decrypted.fill(0);
    kek.fill(0);
  });

  test("wrong KEK is rejected without leaking key material", () => {
    const kek = parseKekHex(KEK_HEX);
    const wrong = parseKekHex("cd".repeat(32));
    const kp = Keypair.generate();
    const envelope = encryptSecretKey(kp.secretKey, kek);

    const error = captureError(() => decryptSecretKey(envelope, wrong));
    expect(error.message).toMatch(/wrong KEK or tampered ciphertext/);
    expect(error.message).not.toContain(kek.toString("hex"));
    expect(error.message).not.toContain(wrong.toString("hex"));
    expect(error.message).not.toContain(Buffer.from(kp.secretKey).toString("hex"));
    kek.fill(0);
    wrong.fill(0);
  });

  test("tampered ciphertext / IV / auth tag are all rejected", () => {
    const kek = parseKekHex(KEK_HEX);
    const kp = Keypair.generate();
    const envelope = encryptSecretKey(kp.secretKey, kek);

    const ct = Buffer.from(envelope.encSecretKeyB64, "base64");
    ct[0] = (ct[0] as number) ^ 0xff;
    const tamperedCt: EncryptedKeyEnvelope = {
      ...envelope,
      encSecretKeyB64: ct.toString("base64"),
    };
    expect(() => decryptSecretKey(tamperedCt, kek)).toThrow(/tampered|wrong KEK/);

    const iv = Buffer.from(envelope.encIvB64, "base64");
    iv[0] = (iv[0] as number) ^ 0xff;
    const tamperedIv: EncryptedKeyEnvelope = {
      ...envelope,
      encIvB64: iv.toString("base64"),
    };
    expect(() => decryptSecretKey(tamperedIv, kek)).toThrow(/tampered|wrong KEK/);

    const tag = Buffer.from(envelope.encAuthTagB64, "base64");
    tag[0] = (tag[0] as number) ^ 0xff;
    const tamperedTag: EncryptedKeyEnvelope = {
      ...envelope,
      encAuthTagB64: tag.toString("base64"),
    };
    expect(() => decryptSecretKey(tamperedTag, kek)).toThrow(/tampered|wrong KEK/);
    kek.fill(0);
  });

  test("invalid IV length / malformed envelope / bad secret length rejected", () => {
    const kek = parseKekHex(KEK_HEX);
    const kp = Keypair.generate();
    const envelope = encryptSecretKey(kp.secretKey, kek);

    const shortIv = {
      ...envelope,
      encIvB64: Buffer.alloc(8).toString("base64"),
    };
    expect(() => decryptSecretKey(shortIv, kek)).toThrow(/invalid IV or auth tag/);

    expect(() =>
      decryptSecretKey({} as EncryptedKeyEnvelope, kek),
    ).toThrow(/Malformed/);

    expect(() => encryptSecretKey(new Uint8Array(63), kek)).toThrow(/64 bytes/);
    expect(() =>
      encryptSecretKey(kp.secretKey, new Uint8Array(31)),
    ).toThrow(/32-byte/);
    kek.fill(0);
  });

  test("generateEncryptedWallet produces a decryptable custody envelope", () => {
    const kek = parseKekHex(KEK_HEX);
    const { publicKey, envelope } = generateEncryptedWallet(kek);
    const secret = decryptSecretKey(envelope, kek);
    const kp = Keypair.fromSecretKey(secret);
    expect(kp.publicKey.toBase58()).toBe(publicKey);
    secret.fill(0);
    kp.secretKey.fill(0);
    kek.fill(0);
  });

  test("withDecryptedKeypair scrubs the keypair on normal return", async () => {
    const kek = parseKekHex(KEK_HEX);
    const kp = Keypair.generate();
    const envelope = encryptSecretKey(kp.secretKey, kek);
    let captured: Keypair | undefined;

    const pubkey = await withDecryptedKeypair(envelope, kek, (decrypted) => {
      captured = decrypted;
      return decrypted.publicKey.toBase58();
    });

    expect(pubkey).toBe(kp.publicKey.toBase58());
    expect(captured).toBeDefined();
    const allZero = Array.from(captured?.secretKey ?? []).every((b) => b === 0);
    expect(allZero).toBe(true);
    kek.fill(0);
  });

  test("withDecryptedKeypair scrubs the keypair when the callback throws", async () => {
    const kek = parseKekHex(KEK_HEX);
    const kp = Keypair.generate();
    const envelope = encryptSecretKey(kp.secretKey, kek);
    let captured: Keypair | undefined;

    await expect(
      withDecryptedKeypair(envelope, kek, (decrypted) => {
        captured = decrypted;
        throw new Error("callback failure");
      }),
    ).rejects.toThrow(/callback failure/);

    expect(captured).toBeDefined();
    const allZero = Array.from(captured?.secretKey ?? []).every((b) => b === 0);
    expect(allZero).toBe(true);
    kek.fill(0);
  });
});

// ---------------------------------------------------------------------------
// Option 1 — idempotent ATAs + code-backed canary funding requirements
// ---------------------------------------------------------------------------

describe("Option 1 — idempotent ATAs + canary funding", () => {
  const USDC_MINT = new PublicKey(
    "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  );
  const TOKEN_2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
  /** Grounded SIMD-0437 rent for the five account sizes. */
  const RENTS = {
    rentLamports165: 1_488_440n,
    rentLamports106: 1_188_720n,
    rentLamports145: 1_386_840n,
    rentLamports288: 2_113_280n,
    rentLamports443: 2_900_680n,
  } as const;

  test("buildIdempotentAtaInstruction targets the ATA program with idempotent data", () => {
    const payer = Keypair.generate().publicKey;
    // Simulates the four funded/owned wallets: W1, W2, User A, User B.
    const owners = Array.from({ length: 4 }, () => Keypair.generate().publicKey);

    for (const owner of owners) {
      const ix = buildIdempotentAtaInstruction({
        payer,
        owner,
        mint: USDC_MINT,
      });
      expect(ix.programId.toBase58()).toBe(
        ASSOCIATED_TOKEN_PROGRAM_ID.toBase58(),
      );
      // Associated-token idempotent create discriminator is byte 1.
      expect(Array.from(ix.data)).toEqual([1]);
      const expectedAta = getAssociatedTokenAddressSync(USDC_MINT, owner, true);
      // Keys: [payer, ata, owner, mint, system, token].
      expect(ix.keys[0]?.pubkey.toBase58()).toBe(payer.toBase58());
      expect(ix.keys[1]?.pubkey.toBase58()).toBe(expectedAta.toBase58());
      expect(ix.keys[2]?.pubkey.toBase58()).toBe(owner.toBase58());
      expect(ix.keys[3]?.pubkey.toBase58()).toBe(USDC_MINT.toBase58());
      expect(ix.keys.some((k) => k.pubkey.equals(SystemProgram.programId))).toBe(
        true,
      );
      // Classic SPL Token only — never Token-2022.
      expect(ix.keys.some((k) => k.pubkey.equals(TOKEN_PROGRAM_ID))).toBe(true);
      expect(ix.keys.some((k) => k.pubkey.toBase58() === TOKEN_2022)).toBe(false);
      expect(() => assertProgramWhitelist([ix])).not.toThrow();
    }
  });

  test("funding requirements are exact and deterministic at $64.26/SOL", () => {
    const f = computeCanaryFundingRequirements({
      solUsdE6: 64_260_000n,
      ...RENTS,
    });
    // F4/F14: min includes 2×82B mints + 2×607B metadata rents + 2×10M
    // Metaplex creation fee; W2 includes the fee-payer rent-exempt reserve.
    expect(f.relayer.minSolLamports).toBe(76_750_280n);
    expect(f.relayer.recommendedSolLamports).toBe(86_750_280n);
    expect(f.relayer.minUsdcE6).toBe(7_500_000n);
    expect(f.relayer.recommendedUsdcE6).toBe(9_000_000n);
    expect(f.feeRouter.minSolLamports).toBe(4_271_960n);
    expect(f.feeRouter.recommendedSolLamports).toBe(6_271_960n);
    expect(f.feeRouter.minUsdcE6).toBe(0n);
    expect(f.feeRouter.recommendedUsdcE6).toBe(0n);
    expect(f.breakdown.relayerMintRentLamports).toBe(2_133_600n);
    expect(f.breakdown.relayerMetadataRentLamports).toBe(7_467_600n);
    expect(f.breakdown.relayerMetadataCreationFeeLamports).toBe(20_000_000n);
    expect(f.breakdown.feeRouterRentExemptReserveLamports).toBe(650_240n);
    expect(f.breakdown.userARentReimbursementUsdcE6).toBe(300_000n);
    // F5: $1 wager + live 2-ATA rent ($0.30) + $0.20 buffer.
    expect(f.breakdown.userAFundingUsdcE6).toBe(1_500_000n);
    expect(f.breakdown.seedUsdcE6).toBe(5_000_000n);
    expect(f.breakdown.lpDepositUsdcE6).toBe(1_000_000n);
  });

  test("funding requirements are exact and deterministic at $200/SOL", () => {
    const f = computeCanaryFundingRequirements({
      solUsdE6: 200_000_000n,
      ...RENTS,
    });
    // SOL rent/fee components are price-independent; only USDC rent scales.
    expect(f.relayer.minSolLamports).toBe(76_750_280n);
    expect(f.relayer.recommendedSolLamports).toBe(86_750_280n);
    expect(f.feeRouter.minSolLamports).toBe(4_271_960n);
    expect(f.feeRouter.recommendedSolLamports).toBe(6_271_960n);
    expect(f.breakdown.userARentReimbursementUsdcE6).toBe(744_220n);
    expect(f.breakdown.userAFundingUsdcE6).toBe(1_944_220n);
    expect(f.relayer.minUsdcE6).toBe(7_944_220n);
    expect(f.relayer.recommendedUsdcE6).toBe(9_444_220n);
    expect(f.feeRouter.minUsdcE6).toBe(0n);
  });

  test("explicit 82B/607B rents match the SIMD-0437 fallback exactly", () => {
    const fallback = computeCanaryFundingRequirements({
      solUsdE6: 64_260_000n,
      ...RENTS,
    });
    const explicit = computeCanaryFundingRequirements({
      solUsdE6: 64_260_000n,
      ...RENTS,
      rentLamports82: 1_066_800n,
      rentLamports607: 3_733_800n,
    });
    expect(explicit).toEqual(fallback);
    expect(fallback.breakdown.relayerMintRentLamports).toBe(2_133_600n);
    expect(fallback.breakdown.relayerMetadataRentLamports).toBe(7_467_600n);
  });

  test("W2 recommended SOL budget stays below the 0.03 SOL authority cap", () => {
    for (const solUsdE6 of [64_260_000n, 200_000_000n]) {
      const f = computeCanaryFundingRequirements({ solUsdE6, ...RENTS });
      expect(f.feeRouter.recommendedSolLamports).toBeLessThan(
        DEV_SAFETY_CAPS.MAX_WAGER_LAMPORTS_E9,
      );
    }
  });

  test("W1 USDC covers $5 seed + $1 LP + dynamic User A funding", () => {
    const low = computeCanaryFundingRequirements({
      solUsdE6: 64_260_000n,
      ...RENTS,
    });
    expect(low.relayer.minUsdcE6).toBe(7_500_000n);
    expect(low.relayer.recommendedUsdcE6).toBe(9_000_000n);
    expect(low.relayer.minUsdcE6).toBe(
      low.breakdown.seedUsdcE6 +
        low.breakdown.lpDepositUsdcE6 +
        low.breakdown.userAFundingUsdcE6,
    );

    const high = computeCanaryFundingRequirements({
      solUsdE6: 200_000_000n,
      ...RENTS,
    });
    expect(high.relayer.minUsdcE6).toBe(7_944_220n);
    expect(high.relayer.recommendedUsdcE6).toBe(9_444_220n);
    expect(high.breakdown.userAFundingUsdcE6).toBe(1_944_220n);
    expect(high.feeRouter.minUsdcE6).toBe(0n);
  });

  test("F4/F14 — W1 MIN includes mint+metadata rent and Metaplex creation fee", () => {
    const f = computeCanaryFundingRequirements({
      solUsdE6: 64_260_000n,
      ...RENTS,
    });
    // Independently measured live: 82B mint = 1,066,800; 607B metadata rent = 3,733,800;
    // Metaplex creation fee = 2 × 10,000,000 (F14).
    const launchMintMetaRent = 2n * (1_066_800n + 3_733_800n);
    const metadataCreationFee = 2n * 10_000_000n;
    expect(launchMintMetaRent).toBe(9_601_200n);
    expect(metadataCreationFee).toBe(20_000_000n);
    expect(f.breakdown.relayerMetadataCreationFeeLamports).toBe(
      metadataCreationFee,
    );
    // min == pre-F4 base (47,149,080) + launch creation + creation fee.
    expect(f.relayer.minSolLamports).toBe(
      47_149_080n + launchMintMetaRent + metadataCreationFee,
    );
    expect(f.relayer.minSolLamports).toBe(76_750_280n);
    // rec adds exactly 10,000,000n priority/slippage headroom.
    expect(
      f.relayer.recommendedSolLamports - f.relayer.minSolLamports,
    ).toBe(10_000_000n);
    expect(f.relayer.recommendedSolLamports).toBe(86_750_280n);
  });

  test("rejects invalid rent or SOL-price inputs", () => {
    expect(() =>
      computeCanaryFundingRequirements({ solUsdE6: 0n, ...RENTS }),
    ).toThrow(/positive solUsdE6/);
    expect(() =>
      computeCanaryFundingRequirements({
        solUsdE6: 64_260_000n,
        ...RENTS,
        rentLamports165: -1n,
      }),
    ).toThrow(/negative/);
    expect(() =>
      computeCanaryFundingRequirements({
        solUsdE6: 64_260_000n,
        ...RENTS,
        rentLamports82: -1n,
      }),
    ).toThrow(/82B mint rent cannot be negative/);
    expect(() =>
      computeCanaryFundingRequirements({
        solUsdE6: 64_260_000n,
        ...RENTS,
        rentLamports607: -1n,
      }),
    ).toThrow(/607B metadata rent cannot be negative/);
  });
});

// ---------------------------------------------------------------------------
// Reliable idempotent broadcast + post-simulation blockhash (Stage B hardening)
// ---------------------------------------------------------------------------

describe("broadcastAndConfirmIdempotent + fresh post-simulation blockhash", () => {
  const RAW_TX = Uint8Array.from({ length: 80 }, (_, i) => (i + 1) & 0xff);

  test("rebroadcasts identical signed bytes to primary + secondary until confirmed", async () => {
    const primarySent: Buffer[] = [];
    const secondarySent: Buffer[] = [];
    let statusCalls = 0;

    const primary = mockConnection({
      sendRawTransaction: async (raw: Uint8Array) => {
        primarySent.push(Buffer.from(raw));
        return "SigIdem";
      },
      getSignatureStatuses: async () => {
        statusCalls += 1;
        return statusCalls === 1
          ? { value: [null] }
          : { value: [{ confirmationStatus: "confirmed", slot: 1, err: null }] };
      },
      getBlockHeight: async () => 50,
    });
    const secondary = mockConnection({
      sendRawTransaction: async (raw: Uint8Array) => {
        secondarySent.push(Buffer.from(raw));
        return "SigIdem";
      },
    });

    const result = await broadcastAndConfirmIdempotent({
      connection: primary,
      secondaryConnection: secondary,
      rawTx: RAW_TX,
      signature: "SigIdem",
      lastValidBlockHeight: 100,
      rebroadcastIntervalMs: 0,
      pollIntervalMs: 0,
      maxWaitMs: 5_000,
    });

    expect(result.confirmationStatus).toBe("confirmed");
    expect(result.rebroadcastCount).toBeGreaterThanOrEqual(1);
    expect(primarySent.length).toBeGreaterThanOrEqual(2);
    expect(secondarySent.length).toBe(primarySent.length);
    // Every broadcast on both paths is byte-identical to the signed payload.
    for (const sent of [...primarySent, ...secondarySent]) {
      expect(Buffer.compare(sent, Buffer.from(RAW_TX))).toBe(0);
    }
  });

  test("throws immediately on status.err and stops rebroadcasting", async () => {
    const primarySent: Buffer[] = [];
    const secondarySent: Buffer[] = [];
    const primary = mockConnection({
      sendRawTransaction: async (raw: Uint8Array) => {
        primarySent.push(Buffer.from(raw));
        return "SigErr";
      },
      getSignatureStatuses: async () => ({
        value: [
          {
            confirmationStatus: "confirmed",
            slot: 1,
            err: { InstructionError: [0, { Custom: 1 }] },
          },
        ],
      }),
      getBlockHeight: async () => 50,
    });
    const secondary = mockConnection({
      sendRawTransaction: async (raw: Uint8Array) => {
        secondarySent.push(Buffer.from(raw));
        return "SigErr";
      },
    });

    await expect(
      broadcastAndConfirmIdempotent({
        connection: primary,
        secondaryConnection: secondary,
        rawTx: RAW_TX,
        signature: "SigErr",
        lastValidBlockHeight: 100,
        rebroadcastIntervalMs: 0,
        pollIntervalMs: 0,
        maxWaitMs: 5_000,
      }),
    ).rejects.toThrow(/failed on-chain/);

    // Only the initial broadcast happened; no further rebroadcast.
    expect(primarySent.length).toBe(1);
    expect(secondarySent.length).toBe(1);
  });

  test("throws BlockhashExpired after final history lookup (never re-signs)", async () => {
    const primarySent: Buffer[] = [];
    const secondarySent: Buffer[] = [];
    const statusOptions: Array<{ searchTransactionHistory?: boolean }> = [];
    const primary = mockConnection({
      sendRawTransaction: async (raw: Uint8Array) => {
        primarySent.push(Buffer.from(raw));
        return "SigExp";
      },
      getSignatureStatuses: async (
        _sigs: string[],
        options: { searchTransactionHistory?: boolean },
      ) => {
        statusOptions.push(options);
        return { value: [null] };
      },
      getBlockHeight: async () => 101,
    });
    const secondary = mockConnection({
      sendRawTransaction: async (raw: Uint8Array) => {
        secondarySent.push(Buffer.from(raw));
        return "SigExp";
      },
    });

    await expect(
      broadcastAndConfirmIdempotent({
        connection: primary,
        secondaryConnection: secondary,
        rawTx: RAW_TX,
        signature: "SigExp",
        lastValidBlockHeight: 100,
        rebroadcastIntervalMs: 0,
        pollIntervalMs: 0,
        maxWaitMs: 5_000,
      }),
    ).rejects.toThrow(/BlockhashExpired[\s\S]*Refusing to re-sign/);

    // Exactly one identical broadcast per path; no re-sign/rebroadcast.
    expect(primarySent.length).toBe(1);
    expect(secondarySent.length).toBe(1);
    // The initial poll + the final pre-expiry history lookup, both with history.
    expect(statusOptions.length).toBe(2);
    expect(
      statusOptions.every((options) => options.searchTransactionHistory === true),
    ).toBe(true);
  });

  test("sendGuardedTransaction fetches a fresh blockhash AFTER simulateTransaction", async () => {
    const events: string[] = [];
    const relayer = Keypair.generate();
    const config = liveConfig(Keypair.generate(), relayer);
    let blockhashCalls = 0;

    const connection = mockConnection({
      getLatestBlockhash: async () => {
        events.push("blockhash");
        blockhashCalls += 1;
        return { blockhash: VALID_BLOCKHASH, lastValidBlockHeight: 100 };
      },
      simulateTransaction: async () => {
        events.push("simulate");
        return { value: { err: null, logs: [], unitsConsumed: 1_000 } };
      },
      sendRawTransaction: async () => {
        events.push("send");
        return "SigAfterSim";
      },
      getSignatureStatuses: async () => {
        events.push("status");
        return {
          value: [{ confirmationStatus: "confirmed", slot: 1, err: null }],
        };
      },
      getBlockHeight: async () => 50,
    });

    const result = await sendGuardedTransaction({
      connection,
      feePayer: relayer.publicKey,
      signers: [relayer],
      instructions: [
        ComputeBudgetProgram.setComputeUnitLimit({ units: 100_000 }),
      ],
      config,
      idempotencyKey: "after-sim",
    });

    expect(result.sent).toBe(true);
    // The signature is derived locally from the signed bytes (the mock's
    // sendRawTransaction return value is intentionally not trusted).
    expect(result.signature).toMatch(/^[1-9A-HJ-NP-Za-km-z]{80,90}$/);
    // Two blockhash fetches: one for the sim build, one fresh after simulation.
    expect(blockhashCalls).toBe(2);
    const blockhashIndexes = events
      .map((event, index) => (event === "blockhash" ? index : -1))
      .filter((index) => index >= 0);
    const simIndex = events.indexOf("simulate");
    expect(blockhashIndexes[0]).toBeLessThan(simIndex);
    expect(blockhashIndexes[1]).toBeGreaterThan(simIndex);
    // One initial send; confirmation returned immediately.
    expect(events.filter((event) => event === "send").length).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Stage B keypair integrity + local Ed25519 pre-broadcast guard
// ---------------------------------------------------------------------------

describe("Stage B keypair integrity + pre-broadcast Ed25519 guard", () => {
  function allZero(bytes: Uint8Array): boolean {
    return bytes.length > 0 && Array.from(bytes).every((b) => b === 0);
  }

  function dummySignedTx(kp: Keypair): VersionedTransaction {
    const message = new TransactionMessage({
      payerKey: kp.publicKey,
      recentBlockhash: VALID_BLOCKHASH,
      instructions: [
        ComputeBudgetProgram.setComputeUnitLimit({ units: 100_000 }),
      ],
    }).compileToV0Message();
    const tx = new VersionedTransaction(message);
    tx.sign([kp]);
    return tx;
  }

  /** Reproduces the Stage B bug: Keypair aliases its input buffer, then zero it. */
  function zeroedAliasedKeypair(): Keypair {
    const good = Keypair.generate();
    const input = Uint8Array.from(good.secretKey);
    const corrupt = Keypair.fromSecretKey(input, { skipValidation: true });
    input.fill(0);
    return corrupt;
  }

  test("loadRelayerKeypair (JSON) returns a usable, seed-consistent keypair", () => {
    const kp = Keypair.generate();
    const config = loadConfig(
      withEnv({ RELAYER_PRIVATE_KEY: jsonSecret(kp) }),
    );
    const loaded = loadRelayerKeypair(config);
    expect(allZero(loaded.secretKey)).toBe(false);
    expect(
      Keypair.fromSeed(loaded.secretKey.slice(0, 32)).publicKey.equals(
        loaded.publicKey,
      ),
    ).toBe(true);
    expect(loaded.publicKey.equals(kp.publicKey)).toBe(true);
    expect(() =>
      assertValidTransactionSignatures(dummySignedTx(loaded)),
    ).not.toThrow();
  });

  test("loadRelayerKeypair (Base58) returns a usable, seed-consistent keypair", () => {
    const kp = Keypair.generate();
    const config = loadConfig(
      withEnv({ RELAYER_PRIVATE_KEY: bs58.encode(kp.secretKey) }),
    );
    const loaded = loadRelayerKeypair(config);
    expect(allZero(loaded.secretKey)).toBe(false);
    expect(
      Keypair.fromSeed(loaded.secretKey.slice(0, 32)).publicKey.equals(
        loaded.publicKey,
      ),
    ).toBe(true);
    expect(loaded.publicKey.equals(kp.publicKey)).toBe(true);
    expect(() =>
      assertValidTransactionSignatures(dummySignedTx(loaded)),
    ).not.toThrow();
  });

  test("loadAuthorityKeypair (JSON) returns a usable, seed-consistent keypair", () => {
    const feeRouter = Keypair.generate();
    const config = authorityConfig(feeRouter);
    const loaded = loadAuthorityKeypair(config);
    expect(allZero(loaded.secretKey)).toBe(false);
    expect(
      Keypair.fromSeed(loaded.secretKey.slice(0, 32)).publicKey.equals(
        loaded.publicKey,
      ),
    ).toBe(true);
    expect(loaded.publicKey.equals(feeRouter.publicKey)).toBe(true);
    expect(() =>
      assertValidTransactionSignatures(dummySignedTx(loaded)),
    ).not.toThrow();
    loaded.secretKey.fill(0);
    feeRouter.secretKey.fill(0);
  });

  test("loadAuthorityKeypair (Base58) returns a usable, seed-consistent keypair", () => {
    const feeRouter = Keypair.generate();
    const config = authorityConfig(feeRouter, {
      FEE_ROUTER_PRIVATE_KEY: bs58.encode(feeRouter.secretKey),
    });
    const loaded = loadAuthorityKeypair(config);
    expect(allZero(loaded.secretKey)).toBe(false);
    expect(
      Keypair.fromSeed(loaded.secretKey.slice(0, 32)).publicKey.equals(
        loaded.publicKey,
      ),
    ).toBe(true);
    expect(loaded.publicKey.equals(feeRouter.publicKey)).toBe(true);
    expect(() =>
      assertValidTransactionSignatures(dummySignedTx(loaded)),
    ).not.toThrow();
    loaded.secretKey.fill(0);
    feeRouter.secretKey.fill(0);
  });

  test("withDecryptedKeypair signs validly inside fn and scrubs after", async () => {
    const kek = parseKekHex("ab".repeat(32));
    const kp = Keypair.generate();
    const envelope = encryptSecretKey(kp.secretKey, kek);
    let captured: Keypair | undefined;
    let insideValid = false;

    const pubkey = await withDecryptedKeypair(envelope, kek, (decrypted) => {
      captured = decrypted;
      try {
        assertValidTransactionSignatures(dummySignedTx(decrypted));
        insideValid = true;
      } catch {
        insideValid = false;
      }
      return decrypted.publicKey.toBase58();
    });

    expect(pubkey).toBe(kp.publicKey.toBase58());
    expect(insideValid).toBe(true);
    expect(captured).toBeDefined();
    // The decrypted buffer and keypair secret are the same backing buffer and
    // must both be zero after fn returns.
    expect(allZero(captured?.secretKey ?? new Uint8Array())).toBe(true);
    kek.fill(0);
  });

  test("sendGuardedTransaction rejects invalid signatures before any broadcast", async () => {
    const corrupt = zeroedAliasedKeypair();
    const config = liveConfig(Keypair.generate(), Keypair.generate());
    let sendCalls = 0;
    const connection = mockConnection({
      getLatestBlockhash: async () => ({
        blockhash: VALID_BLOCKHASH,
        lastValidBlockHeight: 100,
      }),
      simulateTransaction: async () => ({
        value: { err: null, logs: [], unitsConsumed: 1_000 },
      }),
      sendRawTransaction: async () => {
        sendCalls += 1;
        return "unexpected";
      },
      getSignatureStatuses: async () => ({
        value: [{ confirmationStatus: "confirmed", slot: 1, err: null }],
      }),
      getBlockHeight: async () => 50,
    });

    await expect(
      sendGuardedTransaction({
        connection,
        feePayer: corrupt.publicKey,
        signers: [corrupt],
        instructions: [
          ComputeBudgetProgram.setComputeUnitLimit({ units: 100_000 }),
        ],
        config,
        idempotencyKey: "corrupt-guarded",
        guard: new IdempotencyGuard(),
      }),
    ).rejects.toThrow(/FATAL: Invalid Ed25519 signature/);
    expect(sendCalls).toBe(0);
  });

  test("sendAuthorityTransaction rejects invalid signatures before any broadcast", async () => {
    const corrupt = zeroedAliasedKeypair();
    const config = liveConfig(Keypair.generate(), Keypair.generate());
    let sendCalls = 0;
    const connection = mockConnection({
      getLatestBlockhash: async () => ({
        blockhash: VALID_BLOCKHASH,
        lastValidBlockHeight: 100,
      }),
      simulateTransaction: async () => ({
        value: { err: null, logs: [], unitsConsumed: 1_000 },
      }),
      sendRawTransaction: async () => {
        sendCalls += 1;
        return "unexpected";
      },
      getSignatureStatuses: async () => ({
        value: [{ confirmationStatus: "confirmed", slot: 1, err: null }],
      }),
      getBlockHeight: async () => 50,
    });

    await expect(
      sendAuthorityTransaction({
        connection,
        config,
        authorityOp: "resolveMarket",
        instructions: [
          ComputeBudgetProgram.setComputeUnitLimit({ units: 100_000 }),
        ],
        feePayer: corrupt.publicKey,
        signers: [corrupt],
        maxSolSpendLamports: 1_000_000n,
        idempotencyKey: "corrupt-authority",
        guard: new IdempotencyGuard(),
      }),
    ).rejects.toThrow(/FATAL: Invalid Ed25519 signature/);
    expect(sendCalls).toBe(0);
  });
});
