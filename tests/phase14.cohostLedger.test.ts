/**
 * Phase 14 — reliable LP ledger (`src/core/pmamm.ts`).
 *
 * Strictly offline: an in-memory Drizzle-shaped fake DB plus injected pm-AMM
 * client / guarded-send seams. Proves:
 *   - one `lp_positions` row per (market, user) with accumulated contributions;
 *   - repeated deposits accumulate; three distinct users produce three rows;
 *   - transient DB errors retry (bounded), non-transient do not;
 *   - an ambiguous commit is verified and never double-counted;
 *   - `ledgerPersisted:false` yields a loud secret-free error and never throws;
 *   - success marks every syndication dirty; `countActiveCohosts` is distinct.
 */
import { describe, expect, test } from "bun:test";
import { Keypair, TransactionInstruction } from "@solana/web3.js";
import type { PmAmmClient } from "@pm-amm/sdk";

import { loadConfig } from "../src/config";
import {
  countActiveCohosts,
  executeDepositLiquidity,
  persistLiquidityContribution,
} from "../src/core/pmamm";
import { groupSyndications, lpPositions, markets } from "../src/db/schema";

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
const USER_A = "user-a";
const USER_B = "user-b";
const USER_C = "user-c";

// ---------------------------------------------------------------------------
// Minimal Drizzle-shaped fake DB
// ---------------------------------------------------------------------------

interface LpRow {
  id: string;
  marketPda: string;
  userId: string;
  sourceChatId: string | null;
  lpSharesRaw: bigint;
  usdcContributedE6: bigint;
  withdrawn: boolean;
  createdAt: Date;
  updatedAt: Date;
}
interface MarketRow {
  marketPda: string;
  poolUsdcE6: bigint;
  updatedAt: Date;
}
interface SyndicationRow {
  id: string;
  marketPda: string;
  isDirty: boolean;
  lastActivityAt: Date | null;
}

interface TransactionFailure {
  error: unknown;
  /** Apply the body first, then throw (ambiguous commit). */
  applyFirst?: boolean;
}

const COLUMN_PROPS: Record<string, string> = {
  market_pda: "marketPda",
  user_id: "userId",
  withdrawn: "withdrawn",
  id: "id",
};

function collectSql(node: unknown, acc: { columns: Set<string>; values: unknown[] }) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const child of node) collectSql(child, acc);
    return;
  }
  const record = node as Record<string, unknown>;
  if (
    typeof record.name === "string" &&
    record.name.length > 0 &&
    !("queryChunks" in record)
  ) {
    acc.columns.add(record.name);
  }
  if (
    "value" in record &&
    (typeof record.value !== "object" || record.value === null)
  ) {
    acc.values.push(record.value);
  }
  if (Array.isArray(record.queryChunks)) {
    collectSql(record.queryChunks, acc);
  }
}

function makeLedgerDb(seed?: { markets?: string[] }) {
  let idCounter = 0;
  const state = {
    markets: new Map<string, MarketRow>(),
    lp: [] as LpRow[],
    syndications: [] as SyndicationRow[],
    failures: [] as TransactionFailure[],
    transactions: 0,
  };
  for (const pda of seed?.markets ?? [MARKET]) {
    state.markets.set(pda, { marketPda: pda, poolUsdcE6: 0n, updatedAt: new Date() });
  }
  state.syndications = [
    { id: "syn-tg", marketPda: MARKET, isDirty: false, lastActivityAt: null },
    { id: "syn-dc", marketPda: MARKET, isDirty: false, lastActivityAt: null },
  ];

  const tableRows = (table: unknown): Array<Record<string, unknown>> => {
    if (table === markets) return [...state.markets.values()] as never;
    if (table === lpPositions) return state.lp as never;
    if (table === groupSyndications) return state.syndications as never;
    return [];
  };

  const matches = (row: Record<string, unknown>, cond: unknown): boolean => {
    if (cond == null) return true;
    const acc = { columns: new Set<string>(), values: [] as unknown[] };
    collectSql(cond, acc);
    for (const [column, prop] of Object.entries(COLUMN_PROPS)) {
      if (!acc.columns.has(column)) continue;
      if (!Object.prototype.hasOwnProperty.call(row, prop)) continue;
      if (!acc.values.some((value) => value === row[prop])) return false;
    }
    return true;
  };

  const select = (projection?: unknown) => {
    const aggregate =
      projection != null &&
      typeof projection === "object" &&
      !Array.isArray(projection) &&
      "count" in (projection as Record<string, unknown>);
    const builder: Record<string, unknown> = {};
    let table: unknown = null;
    let cond: unknown = null;
    let limit: number | null = null;
    builder.from = (t: unknown) => {
      table = t;
      return builder;
    };
    builder.where = (c: unknown) => {
      cond = c;
      return builder;
    };
    builder.limit = (n: number) => {
      limit = n;
      return builder;
    };
    builder.for = () => builder;
    builder.orderBy = () => builder;
    builder.innerJoin = () => builder;
    builder.then = (
      resolve?: (value: unknown) => unknown,
      reject?: (reason: unknown) => unknown,
    ) => {
      const rows = tableRows(table).filter((row) => matches(row, cond));
      if (aggregate) {
        const distinct = new Set(
          rows
            .filter((row) => row.withdrawn === false)
            .map((row) => row.userId),
        );
        return Promise.resolve([{ count: distinct.size }]).then(resolve, reject);
      }
      const sliced = limit != null ? rows.slice(0, limit) : rows;
      return Promise.resolve(sliced.map((row) => ({ ...row }))).then(
        resolve,
        reject,
      );
    };
    return builder;
  };

  const insert = (table: unknown) => {
    const builder: Record<string, unknown> = {};
    let values: Record<string, unknown> = {};
    builder.values = (v: Record<string, unknown>) => {
      values = v;
      return builder;
    };
    builder.onConflictDoUpdate = () => builder;
    builder.returning = () => Promise.resolve([]);
    builder.then = (
      resolve?: (value: unknown) => unknown,
      reject?: (reason: unknown) => unknown,
    ) => {
      if (table === lpPositions) {
        state.lp.push({
          id: `lp-${++idCounter}`,
          marketPda: String(values.marketPda),
          userId: String(values.userId),
          sourceChatId: (values.sourceChatId as string | null) ?? null,
          lpSharesRaw: (values.lpSharesRaw as bigint) ?? 0n,
          usdcContributedE6: (values.usdcContributedE6 as bigint) ?? 0n,
          withdrawn: values.withdrawn === true,
          createdAt: (values.updatedAt as Date) ?? new Date(),
          updatedAt: (values.updatedAt as Date) ?? new Date(),
        });
      }
      return Promise.resolve([]).then(resolve, reject);
    };
    return builder;
  };

  const update = (table: unknown) => {
    const builder: Record<string, unknown> = {};
    let values: Record<string, unknown> = {};
    let cond: unknown = null;
    builder.set = (v: Record<string, unknown>) => {
      values = v;
      return builder;
    };
    builder.where = (c: unknown) => {
      cond = c;
      return builder;
    };
    builder.returning = () => Promise.resolve([]);
    builder.then = (
      resolve?: (value: unknown) => unknown,
      reject?: (reason: unknown) => unknown,
    ) => {
      const rows = tableRows(table);
      for (const row of rows) {
        if (!matches(row, cond)) continue;
        Object.assign(row, values);
        if (table === markets && "poolUsdcE6" in values) {
          const mapRow = state.markets.get(String(row.marketPda));
          if (mapRow) mapRow.poolUsdcE6 = values.poolUsdcE6 as bigint;
        }
      }
      return Promise.resolve([]).then(resolve, reject);
    };
    return builder;
  };

  const runTransaction = async (fn: (tx: unknown) => unknown): Promise<unknown> => {
    state.transactions += 1;
    const failure = state.failures.shift();
    if (failure?.applyFirst) {
      await fn(db);
      throw failure.error;
    }
    if (failure) throw failure.error;
    return fn(db);
  };

  const db = {
    select,
    insert,
    update,
    transaction: runTransaction,
  } as never;

  return { db, state };
}

function fakeClient(): PmAmmClient {
  return {
    fetchMarket: async () => ({ marketPda: MARKET }),
    fetchLpPosition: async () => ({ shares: { toString: () => "5000000" } }),
    ix: {
      depositLiquidity: async () =>
        new TransactionInstruction({
          programId: Keypair.generate().publicKey,
          keys: [],
          data: Buffer.from("deposit"),
        }),
    },
  } as unknown as PmAmmClient;
}

// ---------------------------------------------------------------------------
// persistLiquidityContribution
// ---------------------------------------------------------------------------

describe("persistLiquidityContribution — one logical row, reliable", () => {
  test("repeated deposits accumulate on a single (market,user) row", async () => {
    const { db, state } = makeLedgerDb();
    const first = await persistLiquidityContribution({
      db,
      marketPda: MARKET,
      userId: USER_A,
      amountUsdcE6: 2_000_000n,
      sharesRaw: 100n,
    });
    const second = await persistLiquidityContribution({
      db,
      marketPda: MARKET,
      userId: USER_A,
      amountUsdcE6: 3_000_000n,
      sharesRaw: 250n,
    });
    expect(first.persisted).toBe(true);
    expect(second.persisted).toBe(true);
    expect(state.lp).toHaveLength(1);
    expect(state.lp[0]!.usdcContributedE6).toBe(5_000_000n);
    expect(state.lp[0]!.lpSharesRaw).toBe(250n);
    expect(state.markets.get(MARKET)!.poolUsdcE6).toBe(5_000_000n);
  });

  test("three distinct users produce three rows and a distinct count", async () => {
    const { db, state } = makeLedgerDb();
    for (const [userId, amount] of [
      [USER_A, 2_000_000n],
      [USER_B, 3_000_000n],
      [USER_C, 4_000_000n],
    ] as const) {
      const res = await persistLiquidityContribution({
        db,
        marketPda: MARKET,
        userId,
        amountUsdcE6: amount,
        sharesRaw: 0n,
      });
      expect(res.persisted).toBe(true);
    }
    expect(state.lp).toHaveLength(3);
    expect(await countActiveCohosts(db, MARKET)).toBe(3);
    // A repeat deposit by an existing user does not inflate the count.
    await persistLiquidityContribution({
      db,
      marketPda: MARKET,
      userId: USER_A,
      amountUsdcE6: 1_000_000n,
      sharesRaw: 0n,
    });
    expect(await countActiveCohosts(db, MARKET)).toBe(3);
  });

  test("retries a transient DB error, then succeeds exactly once", async () => {
    const { db, state } = makeLedgerDb();
    state.failures.push({ error: { code: "40001" } });
    const res = await persistLiquidityContribution({
      db,
      marketPda: MARKET,
      userId: USER_A,
      amountUsdcE6: 5_000_000n,
      sharesRaw: 0n,
    });
    expect(res.persisted).toBe(true);
    expect(res.attempts).toBe(2);
    expect(state.lp).toHaveLength(1);
    expect(state.lp[0]!.usdcContributedE6).toBe(5_000_000n);
    expect(state.markets.get(MARKET)!.poolUsdcE6).toBe(5_000_000n);
  });

  test("does NOT retry a non-transient error", async () => {
    const { db, state } = makeLedgerDb();
    state.failures.push({ error: { code: "23505" } });
    const res = await persistLiquidityContribution({
      db,
      marketPda: MARKET,
      userId: USER_A,
      amountUsdcE6: 5_000_000n,
      sharesRaw: 0n,
    });
    expect(res.persisted).toBe(false);
    expect(res.attempts).toBe(1);
    expect(state.lp).toHaveLength(0);
  });

  test("an ambiguous commit is verified, not double-counted", async () => {
    const { db, state } = makeLedgerDb();
    // Body applies, then the connection drops before the ack (non-transient
    // classification here to force the verify path without a retry).
    state.failures.push({ error: { code: "XX000" }, applyFirst: true });
    const res = await persistLiquidityContribution({
      db,
      marketPda: MARKET,
      userId: USER_A,
      amountUsdcE6: 5_000_000n,
      sharesRaw: 0n,
    });
    expect(res.persisted).toBe(true);
    expect(state.lp).toHaveLength(1);
    expect(state.lp[0]!.usdcContributedE6).toBe(5_000_000n);
  });

  test("success marks every syndication dirty", async () => {
    const { db, state } = makeLedgerDb();
    await persistLiquidityContribution({
      db,
      marketPda: MARKET,
      userId: USER_A,
      amountUsdcE6: 2_000_000n,
      sharesRaw: 0n,
    });
    expect(state.syndications.every((row) => row.isDirty)).toBe(true);
    expect(state.syndications.every((row) => row.lastActivityAt != null)).toBe(
      true,
    );
  });
});

// ---------------------------------------------------------------------------
// executeDepositLiquidity — ledgerPersisted mapping
// ---------------------------------------------------------------------------

function executeParams(db: unknown, logger?: { error: (m: string, meta?: unknown) => void }) {
  return {
    connection: {} as never,
    config: liveConfig(),
    db: db as never,
    user: {
      userId: USER_A,
      wallet: Keypair.generate(),
      userMaxTxUsdcE6: 25_000_000n,
    },
    relayer: Keypair.generate(),
    marketPda: MARKET,
    amountUsdcE6: 5_000_000n,
    idempotencyKey: "test:ledger:1",
    createClient: () => fakeClient(),
    sendGuarded: async () => ({
      simulated: true,
      sent: true,
      unitsConsumed: null,
      serializedBytes: 0,
      signature: "LedgerSig1111111111111111111111111111111111111",
      blockhash: "11111111111111111111111111111111",
      lastValidBlockHeight: 1,
    }),
    // Phase 15 on-chain preflight seams (no live connection in this fake).
    getAccountInfo: async () => null,
    getBalanceLamports: async () => 5_000_000,
    getRentLamports: async () => 1_386_840n,
    getPriorityFee: async () => 25_000,
    ...(logger ? { logger } : {}),
  };
}

describe("executeDepositLiquidity — ledger outcome", () => {
  test("success returns ledgerPersisted:true and persists the row", async () => {
    const { db, state } = makeLedgerDb();
    const result = await executeDepositLiquidity(executeParams(db));
    expect(result.executed).toBe(true);
    expect(result.signature).toBeTruthy();
    expect(result.ledgerPersisted).toBe(true);
    expect(state.lp).toHaveLength(1);
  });

  test("ledger failure returns ledgerPersisted:false, loud error, never throws", async () => {
    const { db, state } = makeLedgerDb();
    state.failures.push({ error: { code: "23505" } });
    const logged: Array<{ message: string; meta?: unknown }> = [];
    const result = await executeDepositLiquidity(
      executeParams(db, {
        error: (message, meta) => logged.push({ message, meta }),
      }),
    );
    expect(result.executed).toBe(true);
    expect(result.signature).toBeTruthy();
    expect(result.ledgerPersisted).toBe(false);
    expect(result.reason).toBe("LEDGER_WRITE_FAILED");
    expect(state.lp).toHaveLength(0);
    expect(logged).toHaveLength(1);
    expect(logged[0]!.message).toContain("LIQUIDITY_LEDGER_WRITE_FAILED");
    const meta = logged[0]!.meta as Record<string, unknown>;
    expect(Object.keys(meta).sort()).toEqual([
      "amountUsdcE6",
      "marketPda",
      "reason",
      "signature",
      "userId",
    ]);
    // No secrets / key material in the structured meta.
    expect(JSON.stringify(meta)).not.toContain("secret");
  });
});
