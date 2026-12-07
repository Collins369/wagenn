/**
 * Phase 13 — create-then-seed orchestration (`src/bots/authorityOps.ts`).
 *
 * Strictly offline: injected PM-AMM create, injected Hermes feed, injected seed
 * executor + balance reader, table-aware fake DB. Proves:
 *   - a sufficient wallet/$5 seed creates once, persists the market row BEFORE
 *     seeding, then seeds once with `seed:<pda>`;
 *   - missing wallet / insufficient USDC / $1.99 / $10.01 / 50 / user-cap all
 *     reject before create with zero create/seed/DB writes;
 *   - a dedup hit with a pool does not seed (EXISTING_MARKET hint);
 *   - a seed failure keeps the created market and returns `executed: false`.
 */
import { beforeEach, describe, expect, test } from "bun:test";

import type { Connection } from "@solana/web3.js";
import type { PriceFeedMetadata, PriceUpdate } from "@pythnetwork/hermes-client";

import {
  createMarketFromSpec,
  type CreateMarketFromSpecParams,
  type CreatePythMarketErrorCode,
  type SeedLiquidityRequest,
} from "../src/bots/authorityOps";
import { loadConfig } from "../src/config";
import type { Database } from "../src/db";
import { groupSyndications, lpPositions, markets, users } from "../src/db/schema";
import { __resetPythFeedCacheForTests, type PythFeedClient } from "../src/core/pythFeeds";
import type { AuthorityTransactionResult } from "../src/wallet/authoritySigner";

const MINIMAL_ENV = {
  DATABASE_URL: "postgresql://user:pass@localhost:5432/wagenn",
  HELIUS_RPC_URL: "https://mainnet.helius-rpc.com/?api_key=test-key",
  HELIUS_WS_URL: "wss://mainnet.helius-rpc.com/?api_key=test-key",
} as const;

const config = loadConfig({ ...MINIMAL_ENV });
const FAKE_CONNECTION = {} as unknown as Connection;
const XRP_ID = `0x${"ab".repeat(32)}`;
const NOW = Math.floor(Date.now() / 1000);

const USER_ROW = {
  id: "user-1",
  tgId: 700n,
  discordId: null,
  walletPubkey: "WalletPubkey11111111111111111111111111111111",
  username: "alice",
  encSecretKeyB64: "x",
  encIvB64: "y",
  encAuthTagB64: "z",
  maxTxUsdcE6: 25_000_000n,
  defaultAsset: "USDC" as const,
};

type Row = Record<string, unknown>;

interface FakeState {
  markets: Row[];
  syndications: Row[];
  users: Row[];
  lpPositions: Row[];
  marketInserts: number;
  syndicationWrites: number;
  insertAttempts: number;
}

function makeFakeDb(options: { user?: Row | null } = {}) {
  const state: FakeState = {
    markets: [],
    syndications: [],
    users: options.user === null ? [] : [options.user ?? USER_ROW],
    lpPositions: [],
    marketInserts: 0,
    syndicationWrites: 0,
    insertAttempts: 0,
  };

  function selectBuilder(): Record<string, unknown> {
    let table: unknown = null;
    const builder: Record<string, unknown> = {};
    const chain = () => builder;
    builder.from = (t: unknown) => {
      table = t;
      return builder;
    };
    builder.where = chain;
    builder.limit = chain;
    builder.orderBy = chain;
    builder.innerJoin = chain;
    builder.then = (
      onFulfilled?: (value: unknown) => unknown,
      onRejected?: (reason: unknown) => unknown,
    ) => {
      const rows =
        table === markets
          ? state.markets.slice()
          : table === groupSyndications
            ? state.syndications.slice()
            : table === users
              ? state.users.slice()
              : table === lpPositions
                ? state.lpPositions.slice()
                : [];
      return Promise.resolve(rows).then(onFulfilled, onRejected);
    };
    return builder;
  }

  function insertBuilder(table: unknown): Record<string, unknown> {
    const builder: Record<string, unknown> = {};
    let insertedRow: Row | null = null;
    builder.values = (values: Row) => {
      state.insertAttempts += 1;
      if (table === markets) {
        const conflict = state.markets.some(
          (row) =>
            row.marketPda === values.marketPda ||
            row.shortCode === values.shortCode ||
            (values.canonicalHash != null &&
              row.canonicalHash === values.canonicalHash),
        );
        if (!conflict) {
          state.marketInserts += 1;
          insertedRow = { ...values };
          state.markets.push({ ...values });
        }
      } else if (table === groupSyndications) {
        state.syndicationWrites += 1;
        const index = state.syndications.findIndex(
          (row) =>
            row.marketPda === values.marketPda &&
            row.platform === values.platform &&
            row.chatId === values.chatId,
        );
        if (index >= 0) {
          state.syndications[index] = { ...state.syndications[index], ...values };
        } else {
          state.syndications.push({ ...values });
        }
      } else if (table === lpPositions) {
        state.lpPositions.push({ ...values });
      }
      return builder;
    };
    builder.onConflictDoNothing = () => builder;
    builder.onConflictDoUpdate = () => builder;
    builder.returning = () =>
      Promise.resolve(table === markets && insertedRow ? [insertedRow] : []);
    builder.then = (
      onFulfilled?: (value: unknown) => unknown,
      onRejected?: (reason: unknown) => unknown,
    ) => Promise.resolve([]).then(onFulfilled, onRejected);
    return builder;
  }

  function updateBuilder(table: unknown): Record<string, unknown> {
    const builder: Record<string, unknown> = {};
    let values: Row = {};
    const apply = () => {
      if (table === markets) {
        state.markets = state.markets.map((row) => ({ ...row, ...values }));
      } else if (table === groupSyndications) {
        state.syndications = state.syndications.map((row) => ({
          ...row,
          ...values,
        }));
      }
    };
    const chain = () => {
      apply();
      return builder;
    };
    builder.set = (next: Row) => {
      values = next;
      return builder;
    };
    builder.where = chain;
    builder.returning = () => Promise.resolve([]);
    builder.then = (
      onFulfilled?: (value: unknown) => unknown,
      onRejected?: (reason: unknown) => unknown,
    ) => {
      apply();
      return Promise.resolve([]).then(onFulfilled, onRejected);
    };
    return builder;
  }

  const db: Record<string, unknown> = {
    select: () => selectBuilder(),
    insert: (table: unknown) => insertBuilder(table),
    update: (table: unknown) => updateBuilder(table),
    transaction: async (fn: (tx: unknown) => unknown) => fn(db),
    execute: async () => [],
  };

  return { db: db as unknown as Database, state };
}

function sentResult(signature: string): AuthorityTransactionResult {
  return {
    authorityOp: "initializeMarket",
    simulated: false,
    sent: true,
    unitsConsumed: 1,
    serializedBytes: 100,
    signature,
    blockhash: "fake-blockhash",
    lastValidBlockHeight: 1,
  };
}

function simulatedResult(): AuthorityTransactionResult {
  return {
    authorityOp: "initializeMarket",
    simulated: true,
    sent: false,
    unitsConsumed: 1,
    serializedBytes: 100,
    signature: null,
    blockhash: "fake-blockhash",
    lastValidBlockHeight: 1,
  };
}

function makeXrpFeedClient(): PythFeedClient {
  return {
    async getPriceFeeds(): Promise<PriceFeedMetadata[]> {
      return [
        {
          id: XRP_ID,
          attributes: {
            asset_type: "Crypto",
            description: "XRP / US Dollar",
            display_symbol: "XRP/USD",
            quote_currency: "USD",
            symbol: "Crypto.XRP/USD",
            schedule: "America/New_York",
          },
        },
      ];
    },
    async getLatestPriceUpdates(): Promise<PriceUpdate> {
      return {
        binary: { data: [], encoding: "hex" },
        parsed: [
          {
            id: XRP_ID,
            price: { price: "250000000", conf: "1", expo: -8, publish_time: NOW },
            ema_price: {
              price: "250000000",
              conf: "1",
              expo: -8,
              publish_time: NOW,
            },
            metadata: {},
          },
        ],
      } as PriceUpdate;
    },
  };
}

let marketIdCounter = 1;

function baseParams(
  overrides: Partial<CreateMarketFromSpecParams> & {
    db: Database;
    raw: string;
    chatId: string;
  },
): CreateMarketFromSpecParams {
  return {
    config,
    connection: FAKE_CONNECTION,
    platform: "TELEGRAM",
    platformUserId: "700",
    idempotencyKey: `test:${marketIdCounter}`,
    nowSecs: NOW,
    feedClient: makeXrpFeedClient(),
    marketIdFactory: () => marketIdCounter++,
    createMarketFn: async () => sentResult("sig-create"),
    readUsdcBalance: async () => 10_000_000n,
    ...overrides,
  } as CreateMarketFromSpecParams;
}

beforeEach(() => {
  __resetPythFeedCacheForTests();
  marketIdCounter = 1;
});

const SEEDED_XRP = "$5 XRP above 0.50 in 15m";
const PLAIN_XRP = "XRP above 0.50 in 15m";

// ---------------------------------------------------------------------------
// Success: create → persist → seed
// ---------------------------------------------------------------------------

describe("phase 13 — create-then-seed success", () => {
  test("sufficient wallet/$5 seed creates once, persists, then seeds once", async () => {
    const { db, state } = makeFakeDb();
    const createCalls: number[] = [];
    const seedRequests: SeedLiquidityRequest[] = [];
    let marketsAtSeed = -1;

    const result = await createMarketFromSpec(
      baseParams({
        db,
        raw: SEEDED_XRP,
        chatId: "-1001",
        createMarketFn: async () => {
          createCalls.push(1);
          return sentResult("sig-create");
        },
        seedLiquidity: async (request) => {
          seedRequests.push(request);
          marketsAtSeed = state.markets.length;
          state.lpPositions.push({
            marketPda: request.marketPda,
            userId: request.userId,
            usdcContributedE6: request.amountUsdcE6,
            withdrawn: false,
          });
          return { executed: true, signature: "sig-seed" };
        },
      }),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(createCalls).toHaveLength(1);
    expect(seedRequests).toHaveLength(1);
    // The market row exists BEFORE seeding (correct ordering).
    expect(marketsAtSeed).toBe(1);
    expect(state.markets).toHaveLength(1);
    expect(state.lpPositions).toHaveLength(1);

    const seedRequest = seedRequests[0]!;
    expect(seedRequest.amountUsdcE6).toBe(5_000_000n);
    expect(seedRequest.idempotencyKey).toBe(`seed:${result.marketPda}`);
    expect(seedRequest.userId).toBe(USER_ROW.id);
    expect(seedRequest.marketPda).toBe(result.marketPda);

    expect(result.seed).toBeDefined();
    expect(result.seed!.executed).toBe(true);
    expect(result.seed!.signature).toBe("sig-seed");
    expect(result.seed!.amountUsdcE6).toBe(5_000_000n);
    expect(result.seed!.warning).toBeUndefined();
  });

  test("seeded SOCIAL create persists and seeds", async () => {
    const { db, state } = makeFakeDb();
    const seedRequests: SeedLiquidityRequest[] = [];
    const result = await createMarketFromSpec(
      baseParams({
        db,
        raw: '5 "Will it rain?" 15m',
        chatId: "-1001",
        seedLiquidity: async (request) => {
          seedRequests.push(request);
          state.lpPositions.push({
            marketPda: request.marketPda,
            userId: request.userId,
            usdcContributedE6: request.amountUsdcE6,
            withdrawn: false,
          });
          return { executed: true, signature: "sig-seed-social" };
        },
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(state.markets).toHaveLength(1);
    expect(result.seed?.executed).toBe(true);
    expect(seedRequests[0]!.amountUsdcE6).toBe(5_000_000n);
  });

  test("seed executor success but missing ledger row surfaces a warning", async () => {
    const { db } = makeFakeDb();
    const result = await createMarketFromSpec(
      baseParams({
        db,
        raw: SEEDED_XRP,
        chatId: "-1001",
        seedLiquidity: async () => ({ executed: true, signature: "sig-seed" }),
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.seed?.executed).toBe(true);
    expect(result.seed?.warning).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Pre-flight rejections: zero create/seed/DB writes
// ---------------------------------------------------------------------------

describe("phase 13 — pre-flight rejections", () => {
  const cases: Array<{
    name: string;
    raw: string;
    user?: Row | null;
    balance: bigint;
    code: CreatePythMarketErrorCode;
  }> = [
    {
      name: "missing wallet",
      raw: SEEDED_XRP,
      user: { ...USER_ROW, walletPubkey: null },
      balance: 10_000_000n,
      code: "SEED_WALLET_REQUIRED",
    },
    {
      name: "insufficient USDC",
      raw: SEEDED_XRP,
      balance: 1_000_000n,
      code: "INSUFFICIENT_USDC",
    },
    {
      name: "$1.99 below minimum",
      raw: "1.99 XRP above 0.50 in 15m",
      balance: 10_000_000n,
      code: "SEED_BELOW_MIN",
    },
    {
      name: "$10.01 above maximum",
      raw: "10.01 XRP above 0.50 in 15m",
      balance: 50_000_000n,
      code: "SEED_EXCEEDS_CAP",
    },
    {
      name: "50 exceeds maximum",
      raw: "50 XRP above 0.50 in 15m",
      balance: 100_000_000n,
      code: "SEED_EXCEEDS_CAP",
    },
    {
      name: "above user per-tx cap",
      raw: SEEDED_XRP,
      user: { ...USER_ROW, maxTxUsdcE6: 3_000_000n },
      balance: 10_000_000n,
      code: "SEED_EXCEEDS_USER_CAP",
    },
  ];

  for (const testCase of cases) {
    test(`${testCase.name} → ${testCase.code} with no create/seed/write`, async () => {
      const { db, state } = makeFakeDb({ user: testCase.user });
      let createCalls = 0;
      let seedCalls = 0;
      const result = await createMarketFromSpec(
        baseParams({
          db,
          raw: testCase.raw,
          chatId: "-1001",
          readUsdcBalance: async () => testCase.balance,
          createMarketFn: async () => {
            createCalls += 1;
            return sentResult("sig-create");
          },
          seedLiquidity: async () => {
            seedCalls += 1;
            return { executed: true, signature: "sig-seed" };
          },
        }),
      );

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.code).toBe(testCase.code);
      expect(createCalls).toBe(0);
      expect(seedCalls).toBe(0);
      expect(state.marketInserts).toBe(0);
      expect(state.insertAttempts).toBe(0);
      expect(state.markets).toHaveLength(0);
    });
  }
});

// ---------------------------------------------------------------------------
// Dedup + seed failure
// ---------------------------------------------------------------------------

describe("phase 13 — dedup and seed failure", () => {
  test("dedup hit with a pool does not seed (EXISTING_MARKET hint)", async () => {
    const { db, state } = makeFakeDb();
    let createCalls = 0;
    let seedCalls = 0;

    const first = await createMarketFromSpec(
      baseParams({
        db,
        raw: PLAIN_XRP,
        chatId: "-1001",
        createMarketFn: async () => {
          createCalls += 1;
          return sentResult("sig-create");
        },
      }),
    );
    expect(first.ok).toBe(true);

    const second = await createMarketFromSpec(
      baseParams({
        db,
        raw: SEEDED_XRP,
        chatId: "-2002",
        createMarketFn: async () => {
          createCalls += 1;
          return sentResult("sig-create-2");
        },
        seedLiquidity: async () => {
          seedCalls += 1;
          return { executed: true, signature: "sig-seed" };
        },
      }),
    );

    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.existing).toBe(true);
    expect(second.seed?.executed).toBe(false);
    expect(second.seed?.reason).toBe("EXISTING_MARKET");
    expect(createCalls).toBe(1);
    expect(seedCalls).toBe(0);
    expect(state.markets).toHaveLength(1);
  });

  test("seed failure after create keeps the market and returns executed:false", async () => {
    const { db, state } = makeFakeDb();
    const result = await createMarketFromSpec(
      baseParams({
        db,
        raw: SEEDED_XRP,
        chatId: "-1001",
        seedLiquidity: async () => ({
          executed: false,
          reason: "rpc down",
        }),
      }),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.seed?.executed).toBe(false);
    expect(result.seed?.reason).toBe("rpc down");
    // The created market/card is never thrown away on a seed failure.
    expect(state.markets).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Affirmative seed boundaries ($2.00 and $10.00 accepted)
// ---------------------------------------------------------------------------

describe("phase 13 — affirmative seed boundaries", () => {
  const accepted: Array<[string, bigint]> = [
    ["$2 XRP above 0.50 in 15m", 2_000_000n],
    ["$10 XRP above 0.50 in 15m", 10_000_000n],
  ];

  for (const [raw, expectedSeedE6] of accepted) {
    test(`${raw.split(" ")[0]} seed is accepted (create 1, seed 1)`, async () => {
      const { db, state } = makeFakeDb();
      const seedRequests: SeedLiquidityRequest[] = [];
      let createCalls = 0;

      const result = await createMarketFromSpec(
        baseParams({
          db,
          raw,
          chatId: "-1001",
          readUsdcBalance: async () => 10_000_000n,
          createMarketFn: async () => {
            createCalls += 1;
            return sentResult("sig-create");
          },
          seedLiquidity: async (request) => {
            seedRequests.push(request);
            state.lpPositions.push({
              marketPda: request.marketPda,
              userId: request.userId,
              usdcContributedE6: request.amountUsdcE6,
              withdrawn: false,
            });
            return { executed: true, signature: "sig-seed" };
          },
        }),
      );

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(createCalls).toBe(1);
      expect(seedRequests).toHaveLength(1);
      expect(seedRequests[0]!.amountUsdcE6).toBe(expectedSeedE6);
      expect(result.seed?.executed).toBe(true);
      expect(result.seed?.amountUsdcE6).toBe(expectedSeedE6);
      expect(state.markets).toHaveLength(1);
      expect(state.lpPositions).toHaveLength(1);
    });
  }

  test("$1.99 / $10.01 / 50 are rejected with 0 create/seed/DB writes", async () => {
    const rejected: Array<[string, CreatePythMarketErrorCode]> = [
      ["1.99 XRP above 0.50 in 15m", "SEED_BELOW_MIN"],
      ["10.01 XRP above 0.50 in 15m", "SEED_EXCEEDS_CAP"],
      ["50 XRP above 0.50 in 15m", "SEED_EXCEEDS_CAP"],
    ];
    for (const [raw, expectedCode] of rejected) {
      const { db, state } = makeFakeDb();
      let createCalls = 0;
      let seedCalls = 0;
      const result = await createMarketFromSpec(
        baseParams({
          db,
          raw,
          chatId: "-1001",
          readUsdcBalance: async () => 100_000_000n,
          createMarketFn: async () => {
            createCalls += 1;
            return sentResult("sig-create");
          },
          seedLiquidity: async () => {
            seedCalls += 1;
            return { executed: true, signature: "sig-seed" };
          },
        }),
      );
      expect(result.ok).toBe(false);
      if (result.ok) continue;
      expect(result.code).toBe(expectedCode);
      expect(createCalls).toBe(0);
      expect(seedCalls).toBe(0);
      expect(state.insertAttempts).toBe(0);
      expect(state.markets).toHaveLength(0);
    }
  });
});

// ---------------------------------------------------------------------------
// Simulated / dry-run create: no seed, no DB writes
// ---------------------------------------------------------------------------

describe("phase 13 — simulated create never seeds", () => {
  test("PRICE_PYTH simulated create ⇒ SIMULATED, no seed, no DB writes", async () => {
    const { db, state } = makeFakeDb();
    let seedCalls = 0;
    const result = await createMarketFromSpec(
      baseParams({
        db,
        raw: SEEDED_XRP,
        chatId: "-1001",
        createMarketFn: async () => simulatedResult(),
        seedLiquidity: async () => {
          seedCalls += 1;
          return { executed: true, signature: "sig-seed" };
        },
      }),
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("SIMULATED");
    expect(seedCalls).toBe(0);
    expect(state.marketInserts).toBe(0);
    expect(state.insertAttempts).toBe(0);
    expect(state.markets).toHaveLength(0);
    expect(state.lpPositions).toHaveLength(0);
  });

  test("SOCIAL simulated create ⇒ SIMULATED, no seed, no DB writes", async () => {
    const { db, state } = makeFakeDb();
    let seedCalls = 0;
    const result = await createMarketFromSpec(
      baseParams({
        db,
        raw: '5 "Will it rain?" 15m',
        chatId: "-1001",
        createMarketFn: async () => simulatedResult(),
        seedLiquidity: async () => {
          seedCalls += 1;
          return { executed: true, signature: "sig-seed" };
        },
      }),
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("SIMULATED");
    expect(seedCalls).toBe(0);
    expect(state.marketInserts).toBe(0);
    expect(state.insertAttempts).toBe(0);
    expect(state.markets).toHaveLength(0);
    expect(state.lpPositions).toHaveLength(0);
  });
});
