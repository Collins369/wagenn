/**
 * Phase 15 — deposit transaction validity + failure semantics.
 *
 * Strictly offline: injected pm-AMM client, guarded-send seam, on-chain read
 * seams, and a fake LP ledger. Proves:
 *   - the transaction carries 1.4M CU + a priority-fee instruction;
 *   - a priority-fee RPC failure falls back to 25k (with a redacted warning);
 *   - the idempotent USDC ATA create is added only when the ATA is missing;
 *   - relayer rent funding is added only when the LpPosition PDA is absent and
 *     the user is short, for the exact shortfall, capped at 2M lamports;
 *   - the worst-case serialized transaction stays ≤ 1,232 bytes;
 *   - a simulation failure logs exactly one redacted error, returns a stable
 *     reason, and writes no ledger row;
 *   - a confirmed signature with a failed ledger write stays `executed:true`.
 */
import { describe, expect, test } from "bun:test";
import { ASSOCIATED_TOKEN_PROGRAM_ID } from "@solana/spl-token";
import type { PmAmmClient } from "@pm-amm/sdk";
import {
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
  type AccountInfo,
  type Connection,
} from "@solana/web3.js";

import { loadConfig } from "../src/config";
import {
  DEPOSIT_COMPUTE_UNITS,
  MAX_RENT_SUBSIDY_LAMPORTS,
  executeDepositLiquidity,
  type DepositLiquidityExecutionResult,
  type ExecuteDepositLiquidityParams,
  type PersistLiquidityContributionResult,
} from "../src/core/pmamm";
import type {
  GuardedTransactionParams,
  GuardedTransactionResult,
} from "../src/wallet/manager";

const MINIMAL_ENV = {
  DATABASE_URL: "postgresql://user:pass@localhost:5432/wagenn",
  HELIUS_RPC_URL: "https://mainnet.helius-rpc.com/?api_key=test-key",
  HELIUS_WS_URL: "wss://mainnet.helius-rpc.com/?api_key=test-key",
} as const;

function liveConfig() {
  return loadConfig({
    ...MINIMAL_ENV,
    LIVE_TRADING_ENABLED: "true",
    RELAYER_PRIVATE_KEY: "dummy-relayer-key",
    FEE_ROUTER_PUBKEY: "dummy-fee-router",
    WAGENN_MASTER_KEK_HEX: "a".repeat(64),
    DEV_SAFETY_CAPS: "false",
  });
}

const MARKET = "MarketPda1111111111111111111111111111111111";
const RENT_145 = 1_386_840n;

const DEPOSIT_PROGRAM = Keypair.generate().publicKey;

function fakeDepositInstruction(): TransactionInstruction {
  return new TransactionInstruction({
    programId: DEPOSIT_PROGRAM,
    keys: [
      { pubkey: Keypair.generate().publicKey, isSigner: true, isWritable: true },
      { pubkey: Keypair.generate().publicKey, isSigner: false, isWritable: true },
      { pubkey: Keypair.generate().publicKey, isSigner: false, isWritable: true },
      { pubkey: Keypair.generate().publicKey, isSigner: false, isWritable: true },
      { pubkey: Keypair.generate().publicKey, isSigner: false, isWritable: true },
      { pubkey: Keypair.generate().publicKey, isSigner: false, isWritable: false },
      { pubkey: Keypair.generate().publicKey, isSigner: false, isWritable: false },
    ],
    data: Buffer.from([11, 0, 0, 0, 0, 0, 0, 0, 0]),
  });
}

function fakeClient(): PmAmmClient {
  return {
    fetchMarket: async () => ({ marketPda: MARKET }),
    fetchLpPosition: async () => ({ shares: { toString: () => "5000000" } }),
    ix: { depositLiquidity: async () => fakeDepositInstruction() },
  } as unknown as PmAmmClient;
}

interface CapturedSend {
  params: GuardedTransactionParams | null;
}

interface HarnessOptions {
  ataExists?: boolean;
  lpExists?: boolean;
  userLamports?: bigint;
  rentLamports?: bigint;
  priorityFee?: number | (() => Promise<number>);
  send?: (params: GuardedTransactionParams) => Promise<GuardedTransactionResult>;
  persistLedger?: () => Promise<PersistLiquidityContributionResult>;
  logger?: {
    error: (message: string, meta?: unknown) => void;
    warn: (message: string, meta?: unknown) => void;
  };
}

function makeParams(options: HarnessOptions = {}) {
  const captured: CapturedSend = { params: null };
  const user = Keypair.generate();
  const relayer = Keypair.generate();
  const fixedFee =
    typeof options.priorityFee === "number" ? options.priorityFee : 50_000;
  const prioritise: () => Promise<number> =
    typeof options.priorityFee === "function"
      ? options.priorityFee
      : async () => fixedFee;

  const ataExists = options.ataExists ?? true;
  const lpExists = options.lpExists ?? false;
  let reads = 0;

  const params: ExecuteDepositLiquidityParams = {
    connection: {} as unknown as Connection,
    config: liveConfig(),
    db: {} as ExecuteDepositLiquidityParams["db"],
    user: { userId: "user-1", wallet: user, userMaxTxUsdcE6: 25_000_000n },
    relayer,
    marketPda: MARKET,
    amountUsdcE6: 5_000_000n,
    idempotencyKey: `phase15:${Bun.randomUUIDv7()}`,
    createClient: () => fakeClient(),
    sendGuarded: async (sendParams) => {
      captured.params = sendParams;
      if (options.send) return options.send(sendParams);
      return {
        simulated: true,
        sent: true,
        unitsConsumed: 900_000,
        serializedBytes: 626,
        signature: "DepositSig11111111111111111111111111111111111",
        blockhash: "11111111111111111111111111111111",
        lastValidBlockHeight: 1,
      };
    },
    // Reads happen as [LpPosition, USDC ATA] inside Promise.all, in order.
    getAccountInfo: async (): Promise<AccountInfo<Buffer> | null> => {
      const isFirst = reads % 2 === 0;
      reads += 1;
      const exists = isFirst ? lpExists : ataExists;
      return exists
        ? ({ data: Buffer.alloc(0) } as unknown as AccountInfo<Buffer>)
        : null;
    },
    getBalanceLamports: async () => Number(options.userLamports ?? 5_000_000n),
    getRentLamports: async () => options.rentLamports ?? RENT_145,
    getPriorityFee: prioritise,
    persistLedger:
      options.persistLedger ??
      (async () => ({ persisted: true, attempts: 1 })),
    ...(options.logger ? { logger: options.logger } : {}),
  };

  return { params, captured, user, relayer };
}

function instructionKinds(send: CapturedSend) {
  const instructions = send.params?.instructions ?? [];
  const isBudget = (ix: TransactionInstruction) =>
    ix.programId.equals(ComputeBudgetProgram.programId);
  const limitIx = instructions.find(
    (ix) => isBudget(ix) && Buffer.from(ix.data)[0] === 2,
  );
  const priceIx = instructions.find(
    (ix) => isBudget(ix) && Buffer.from(ix.data)[0] === 3,
  );
  return {
    instructions,
    limit: limitIx ? Buffer.from(limitIx.data).readUInt32LE(1) : null,
    price: priceIx
      ? Number(Buffer.from(priceIx.data).readBigUInt64LE(1))
      : null,
    firstIsLimit: instructions[0] != null && isBudget(instructions[0]) &&
      Buffer.from(instructions[0].data)[0] === 2,
    ataCreates: instructions.filter((ix) =>
      ix.programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID),
    ),
    rentTransfers: instructions.filter((ix) =>
      ix.programId.equals(SystemProgram.programId),
    ),
    deposit: instructions.filter((ix) => ix.programId.equals(DEPOSIT_PROGRAM)),
  };
}

describe("phase 15 — deposit transaction construction", () => {
  test("sets 1.4M CU and the injected priority fee", async () => {
    const { params, captured } = makeParams({ priorityFee: 75_000 });
    const result = await executeDepositLiquidity(params);
    expect(result.executed).toBe(true);

    const kinds = instructionKinds(captured);
    expect(kinds.firstIsLimit).toBe(true);
    expect(kinds.limit).toBe(DEPOSIT_COMPUTE_UNITS);
    expect(kinds.price).toBe(75_000);
    // Budget instructions are first, deposit is last.
    expect(kinds.deposit).toHaveLength(1);
    expect(kinds.instructions.at(-1)).toBe(kinds.deposit[0]);
  });

  test("priority-fee RPC failure falls back to 25k and still deposits", async () => {
    const warnings: Array<{ message: string; meta?: unknown }> = [];
    const { params, captured } = makeParams({
      priorityFee: async () => {
        throw new Error(
          "getPriorityFeeEstimate failed: HTTP 502 https://mainnet.helius-rpc.com/?api_key=SECRET",
        );
      },
      logger: {
        error: () => undefined,
        warn: (message, meta) => warnings.push({ message, meta }),
      },
    });
    const result = await executeDepositLiquidity(params);
    expect(result.executed).toBe(true);
    expect(instructionKinds(captured).price).toBe(25_000);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.message).toBe("DEPOSIT_PRIORITY_FEE_FALLBACK");
    expect(JSON.stringify(warnings[0]!.meta)).not.toContain("SECRET");
    expect(JSON.stringify(warnings[0]!.meta)).toContain("[redacted-url]");
  });

  test("prepends idempotent USDC ATA create only when the ATA is missing", async () => {
    const missing = makeParams({ ataExists: false, lpExists: true, userLamports: RENT_145 });
    await executeDepositLiquidity(missing.params);
    expect(instructionKinds(missing.captured).ataCreates).toHaveLength(1);

    const present = makeParams({ ataExists: true, lpExists: true, userLamports: RENT_145 });
    await executeDepositLiquidity(present.params);
    const kinds = instructionKinds(present.captured);
    expect(kinds.ataCreates).toHaveLength(0);
    expect(kinds.rentTransfers).toHaveLength(0);
  });

  test("funds rent only when the LpPosition PDA is absent and the user is short", async () => {
    const shortfall = makeParams({ ataExists: true, lpExists: false, userLamports: 0n });
    await executeDepositLiquidity(shortfall.params);
    const funded = instructionKinds(shortfall.captured);
    expect(funded.rentTransfers).toHaveLength(1);
    const transfer = funded.rentTransfers[0]!;
    const transferData = Buffer.from(transfer.data);
    expect(transferData.readUInt32LE(0)).toBe(2); // SystemInstruction::Transfer
    expect(transferData.readBigUInt64LE(4)).toBe(RENT_145);
    expect(transfer.keys[1]!.pubkey.equals(shortfall.user.publicKey)).toBe(true);
    expect(transfer.keys[0]!.pubkey.equals(shortfall.relayer.publicKey)).toBe(true);

    // PDA already exists ⇒ no transfer even with 0 SOL.
    const existing = makeParams({ ataExists: true, lpExists: true, userLamports: 0n });
    await executeDepositLiquidity(existing.params);
    expect(instructionKinds(existing.captured).rentTransfers).toHaveLength(0);

    // User already has enough SOL ⇒ no transfer.
    const enough = makeParams({ ataExists: true, lpExists: false, userLamports: RENT_145 + 1n });
    await executeDepositLiquidity(enough.params);
    expect(instructionKinds(enough.captured).rentTransfers).toHaveLength(0);
  });

  test("rent shortfall above the 2M cap rejects before any send or ledger write", async () => {
    let sent = 0;
    let persisted = 0;
    const { params } = makeParams({
      ataExists: true,
      lpExists: false,
      userLamports: 0n,
      rentLamports: MAX_RENT_SUBSIDY_LAMPORTS + 1n,
      send: async () => {
        sent += 1;
        throw new Error("must not send");
      },
      persistLedger: async () => {
        persisted += 1;
        return { persisted: true, attempts: 1 };
      },
    });
    const result = await executeDepositLiquidity(params);
    expect(result.executed).toBe(false);
    expect(result.reason).toBe("RENT_SUBSIDY_EXCEEDS_CAP");
    expect(sent).toBe(0);
    expect(persisted).toBe(0);
  });

  test("worst-case serialized transaction stays under 1,232 bytes", async () => {
    const fresh = makeParams({ ataExists: false, lpExists: false, userLamports: 0n });
    await executeDepositLiquidity(fresh.params);
    const instructions = fresh.captured.params!.instructions;
    const message = new TransactionMessage({
      payerKey: fresh.relayer.publicKey,
      recentBlockhash: "11111111111111111111111111111111",
      instructions,
    }).compileToV0Message();
    const serialized = new VersionedTransaction(message).serialize();
    // eslint-disable-next-line no-console
    console.log(`[phase15] worst-case deposit tx bytes = ${serialized.length}`);
    expect(serialized.length).toBeLessThanOrEqual(1_232);
    // Sanity: the worst case really is the full ATA + rent + deposit shape.
    expect(instructionKinds(fresh.captured).ataCreates).toHaveLength(1);
    expect(instructionKinds(fresh.captured).rentTransfers).toHaveLength(1);
  });
});

describe("phase 15 — deposit failure semantics", () => {
  test("simulation failure logs exactly one redacted error and writes no ledger", async () => {
    const errors: Array<{ message: string; meta?: unknown }> = [];
    let persisted = 0;
    const { params } = makeParams({
      send: async () => {
        throw new Error(
          "simulateTransaction failed: {\"InstructionError\":[0,{\"Custom\":6001}]} (log: insufficient lamports) https://api.mainnet-beta.solana.com/?api_key=LEAK",
        );
      },
      persistLedger: async () => {
        persisted += 1;
        return { persisted: true, attempts: 1 };
      },
      logger: {
        error: (message, meta) => errors.push({ message, meta }),
        warn: () => undefined,
      },
    });
    const result: DepositLiquidityExecutionResult =
      await executeDepositLiquidity(params);
    expect(result.executed).toBe(false);
    expect(result.signature).toBeNull();
    expect(result.reason).toBe("DEPOSIT_EXECUTION_FAILED");
    expect(persisted).toBe(0);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toBe("DEPOSIT_EXECUTION_FAILED");
    const meta = errors[0]!.meta as Record<string, unknown>;
    expect(String(meta.reason)).toContain("insufficient lamports");
    expect(JSON.stringify(meta)).not.toContain("LEAK");
    expect(JSON.stringify(meta)).toContain("[redacted-url]");
    expect(String(result.reason)).not.toContain("simulateTransaction");
  });

  test("blockhash expiry is reported as unconfirmed, never as a clean failure", async () => {
    const { params } = makeParams({
      send: async () => {
        throw new Error("BlockhashExpired: transaction expired before confirmation");
      },
    });
    const result = await executeDepositLiquidity(params);
    expect(result.executed).toBe(false);
    expect(result.reason).toBe("DEPOSIT_UNCONFIRMED");
  });

  test("ledger throw after a confirmed signature keeps executed:true and redacts the cause", async () => {
    const errors: Array<{ message: string; meta?: unknown }> = [];
    const { params } = makeParams({
      persistLedger: async () => {
        throw new Error(
          "insert failed for postgresql://user:pass@db.internal:5432/wagenn key=SECRET_KEY_VALUE",
        );
      },
      logger: {
        error: (message, meta) => errors.push({ message, meta }),
        warn: () => undefined,
      },
    });
    const result = await executeDepositLiquidity(params);
    expect(result.executed).toBe(true);
    expect(result.signature).toBe("DepositSig11111111111111111111111111111111111");
    expect(result.ledgerPersisted).toBe(false);
    expect(result.reason).toBe("LEDGER_WRITE_FAILED");

    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toContain("LIQUIDITY_LEDGER_WRITE_FAILED");
    const meta = errors[0]!.meta as Record<string, unknown>;
    expect(JSON.stringify(meta)).not.toContain("SECRET_KEY_VALUE");
    expect(String(meta.reason)).not.toContain("postgresql://");
    expect(String(meta.reason)).toContain("[redacted-db]");
  });

  test("ledger returning persisted:false is also executed:true with a redacted error", async () => {
    const errors: Array<{ message: string; meta?: unknown }> = [];
    const { params } = makeParams({
      persistLedger: async () => ({
        persisted: false,
        attempts: 3,
        error: new Error("deadlock at https://rpc.example.test/?api_key=HIDDEN"),
      }),
      logger: {
        error: (message, meta) => errors.push({ message, meta }),
        warn: () => undefined,
      },
    });
    const result = await executeDepositLiquidity(params);
    expect(result.executed).toBe(true);
    expect(result.ledgerPersisted).toBe(false);
    expect(result.reason).toBe("LEDGER_WRITE_FAILED");
    expect(errors).toHaveLength(1);
    expect(JSON.stringify(errors[0]!.meta)).not.toContain("HIDDEN");
    expect(JSON.stringify(errors[0]!.meta)).toContain("[redacted-url]");
  });
});
