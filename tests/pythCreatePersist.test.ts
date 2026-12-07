/**
 * Phase 7 — PRICE_PYTH create orchestration + persistence tests.
 *
 * Exercises the shared `createPythMarketFromSpec` orchestrator against an
 * in-memory Drizzle-shaped fake:
 *   - successful create persists one `markets` row + a syndication,
 *   - dedup across chats reuses the market (one insert, two syndications),
 *   - a simulated on-chain create writes NOTHING,
 *   - unsupported tickers surface the exact user message,
 *   - `xrp` vs `$XRP` collapse to one canonical market,
 *   - OperatorDisabledError keeps propagating.
 *
 * Strictly offline: the on-chain create and Hermes discovery are injected fakes.
 */
import { beforeEach, describe, expect, test } from "bun:test";

import type { Connection } from "@solana/web3.js";
import type { PriceFeedMetadata, PriceUpdate } from "@pythnetwork/hermes-client";

import {
  createPythMarketFromSpec,
  OperatorDisabledError,
  type CreatePythMarketFromSpecParams,
} from "../src/bots/authorityOps";
import { loadConfig } from "../src/config";
import type { Database } from "../src/db";
import { groupSyndications, markets } from "../src/db/schema";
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
// Phase 10: the create-spec parser now honors the injected `nowSecs`, so the
// feed timestamp and the spec date must share one clock. Anchor it to real time.
const NOW = Math.floor(Date.now() / 1000);

function futureDate(daysAhead = 2): string {
  return new Date(Date.now() + daysAhead * 86_400_000).toISOString().slice(0, 10);
}

type Row = Record<string, unknown>;

interface FakeState {
  markets: Row[];
  syndications: Row[];
  marketInserts: number;
  syndicationWrites: number;
  insertAttempts: number;
}

function makeFakeDb() {
  const state: FakeState = {
    markets: [],
    syndications: [],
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
            row.canonicalHash === values.canonicalHash ||
            row.marketPda === values.marketPda ||
            row.shortCode === values.shortCode,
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
          state.syndications[index] = {
            ...state.syndications[index],
            ...values,
          };
        } else {
          state.syndications.push({ ...values });
        }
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

  function updateBuilder(): Record<string, unknown> {
    const builder: Record<string, unknown> = {};
    const chain = () => builder;
    builder.set = chain;
    builder.where = chain;
    builder.returning = () => Promise.resolve([]);
    builder.then = (
      onFulfilled?: (value: unknown) => unknown,
      onRejected?: (reason: unknown) => unknown,
    ) => Promise.resolve([]).then(onFulfilled, onRejected);
    return builder;
  }

  const db: Record<string, unknown> = {
    select: () => selectBuilder(),
    insert: (table: unknown) => insertBuilder(table),
    update: () => updateBuilder(),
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
          // Real live Hermes attribute shape: no `base`, `asset_type: "Crypto"`.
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
  overrides: Partial<CreatePythMarketFromSpecParams> & {
    db: Database;
    raw: string;
    chatId: string;
  },
): CreatePythMarketFromSpecParams {
  return {
    config,
    connection: FAKE_CONNECTION,
    platform: "TELEGRAM",
    platformUserId: "700",
    idempotencyKey: `test:${marketIdCounter}`,
    marketIdFactory: () => marketIdCounter++,
    createMarketFn: async () => sentResult("sig-default"),
    ...overrides,
  } as CreatePythMarketFromSpecParams;
}

beforeEach(() => {
  __resetPythFeedCacheForTests();
  marketIdCounter = 1;
});

const DATE = futureDate(2);

// ---------------------------------------------------------------------------
// Successful create + persistence
// ---------------------------------------------------------------------------

describe("createPythMarketFromSpec — successful create", () => {
  test("persists one PRICE_PYTH market and one syndication", async () => {
    const { db, state } = makeFakeDb();
    const result = await createPythMarketFromSpec(
      baseParams({
        db,
        raw: `PRICE_PYTH SOL ABOVE 200 ${DATE}`,
        chatId: "-1001",
        createMarketFn: async () => sentResult("sig-sol"),
      }),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.existing).toBe(false);
    expect(result.signature).toBe("sig-sol");
    expect(result.feedId).toBe(
      "0xef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d",
    );

    expect(state.marketInserts).toBe(1);
    expect(state.markets).toHaveLength(1);
    const row = state.markets[0]!;
    expect(row.marketType).toBe("PRICE_PYTH");
    expect(row.priceOperator).toBe("ABOVE");
    expect(row.strikePriceE6).toBe(200_000_000n);
    expect(row.pythFeedId).toBe(result.feedId);
    expect(typeof row.canonicalHash).toBe("string");
    expect(row.marketPda).toBe(result.marketPda);

    expect(state.syndications).toHaveLength(1);
    expect(state.syndications[0]!.platform).toBe("TELEGRAM");
    expect(state.syndications[0]!.chatId).toBe("-1001");
    expect(state.syndications[0]!.marketPda).toBe(result.marketPda);
  });
});

// ---------------------------------------------------------------------------
// Dedup across chats
// ---------------------------------------------------------------------------

describe("createPythMarketFromSpec — dedup across chats", () => {
  test("two chats share one market: one insert, two syndications", async () => {
    const { db, state } = makeFakeDb();
    let createCalls = 0;
    const createMarketFn = async () => {
      createCalls += 1;
      return sentResult("sig-shared");
    };

    const first = await createPythMarketFromSpec(
      baseParams({
        db,
        raw: `PRICE_PYTH SOL ABOVE 200 ${DATE}`,
        chatId: "-1001",
        platform: "TELEGRAM",
        createMarketFn,
      }),
    );
    const second = await createPythMarketFromSpec(
      baseParams({
        db,
        raw: `PRICE_PYTH SOL ABOVE 200 ${DATE}`,
        chatId: "discord-channel-2",
        platform: "DISCORD",
        createMarketFn,
      }),
    );

    expect(first.ok && first.existing).toBe(false);
    expect(second.ok && second.existing).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(first.marketPda).toBe(second.marketPda);
    expect(createCalls).toBe(1);
    expect(state.marketInserts).toBe(1);
    expect(state.markets).toHaveLength(1);
    expect(state.syndications).toHaveLength(2);
    expect(state.syndications.map((row) => row.chatId).sort()).toEqual([
      "-1001",
      "discord-channel-2",
    ]);
  });
});

// ---------------------------------------------------------------------------
// Simulated create writes nothing
// ---------------------------------------------------------------------------

describe("createPythMarketFromSpec — simulation guard", () => {
  test("a simulated on-chain create persists nothing", async () => {
    const { db, state } = makeFakeDb();
    const result = await createPythMarketFromSpec(
      baseParams({
        db,
        raw: `PRICE_PYTH SOL ABOVE 200 ${DATE}`,
        chatId: "-1001",
        createMarketFn: async () => simulatedResult(),
      }),
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("SIMULATED");
    expect(result.message).toBe(
      "Market creation simulated; no market was persisted.",
    );
    expect(state.marketInserts).toBe(0);
    expect(state.markets).toHaveLength(0);
    expect(state.syndications).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Unsupported ticker message
// ---------------------------------------------------------------------------

describe("createPythMarketFromSpec — unsupported ticker", () => {
  test("surfaces the exact user message and persists nothing", async () => {
    const { db, state } = makeFakeDb();
    const emptyFeedClient: PythFeedClient = {
      async getPriceFeeds(): Promise<PriceFeedMetadata[]> {
        return [];
      },
      async getLatestPriceUpdates(): Promise<PriceUpdate> {
        throw new Error("should not be called");
      },
    };

    const result = await createPythMarketFromSpec(
      baseParams({
        db,
        raw: `PRICE_PYTH ZZZZ ABOVE 1 ${DATE}`,
        chatId: "-1001",
        feedClient: emptyFeedClient,
        nowSecs: NOW,
      }),
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("NO_ACTIVE_FEED");
    expect(result.message).toBe(
      "No active Pyth USD price feed found for ZZZZ",
    );
    expect(state.marketInserts).toBe(0);
    expect(state.syndications).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Canonical determinism through the orchestrator
// ---------------------------------------------------------------------------

describe("createPythMarketFromSpec — canonical dedup for xrp vs $XRP", () => {
  test("xrp and $XRP resolve to the same canonical market", async () => {
    const { db, state } = makeFakeDb();
    let createCalls = 0;
    const createMarketFn = async () => {
      createCalls += 1;
      return sentResult("sig-xrp");
    };
    const feedClient = makeXrpFeedClient();

    const first = await createPythMarketFromSpec(
      baseParams({
        db,
        raw: `PRICE_PYTH xrp ABOVE 1.25 ${DATE}`,
        chatId: "-1001",
        feedClient,
        nowSecs: NOW,
        createMarketFn,
      }),
    );
    const second = await createPythMarketFromSpec(
      baseParams({
        db,
        raw: `PRICE_PYTH $XRP ABOVE 1.25 ${DATE}`,
        chatId: "-1002",
        feedClient,
        nowSecs: NOW + 1,
        createMarketFn,
      }),
    );

    expect(first.ok && first.existing).toBe(false);
    expect(second.ok && second.existing).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(first.marketPda).toBe(second.marketPda);
    expect(createCalls).toBe(1);
    expect(state.marketInserts).toBe(1);
    expect(state.syndications).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// Invalid spec + operator-disabled propagation
// ---------------------------------------------------------------------------

describe("createPythMarketFromSpec — errors", () => {
  test("invalid spec returns a typed INVALID_SPEC error with no persistence", async () => {
    const { db, state } = makeFakeDb();
    const result = await createPythMarketFromSpec(
      baseParams({
        db,
        raw: `PRICE_PYTH SOL MAYBE 200 ${DATE}`,
        chatId: "-1001",
      }),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("INVALID_SPEC");
    expect(state.insertAttempts).toBe(0);
  });

  test("OperatorDisabledError is propagated unchanged", async () => {
    const { db } = makeFakeDb();
    await expect(
      createPythMarketFromSpec(
        baseParams({
          db,
          raw: `PRICE_PYTH SOL ABOVE 200 ${DATE}`,
          chatId: "-1001",
          createMarketFn: async () => {
            throw new OperatorDisabledError("AUTHORITY_OPS_ENABLED is false");
          },
        }),
      ),
    ).rejects.toBeInstanceOf(OperatorDisabledError);
  });
});

// ---------------------------------------------------------------------------
// Phase 10 — natural PRICE_PYTH persistence + dedup (fixed nowSecs)
// ---------------------------------------------------------------------------

describe("createPythMarketFromSpec — natural PRICE_PYTH", () => {
  const FIXED_NOW = Date.UTC(2026, 11, 7, 10, 0, 0) / 1000;

  test("persists a natural spec and dedups a repeated natural create", async () => {
    const { db, state } = makeFakeDb();
    let createCalls = 0;
    const createMarketFn = async () => {
      createCalls += 1;
      return sentResult("sig-natural");
    };

    const first = await createPythMarketFromSpec(
      baseParams({
        db,
        raw: "SOL above 200 in 15m",
        chatId: "-1001",
        nowSecs: FIXED_NOW,
        createMarketFn,
      }),
    );
    const second = await createPythMarketFromSpec(
      baseParams({
        db,
        raw: "SOL above 200 in 15m",
        chatId: "-1002",
        nowSecs: FIXED_NOW,
        createMarketFn,
      }),
    );

    expect(first.ok && first.existing).toBe(false);
    expect(second.ok && second.existing).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(first.marketPda).toBe(second.marketPda);
    expect(first.expiryTs).toBe(BigInt(FIXED_NOW + 15 * 60));
    expect(first.question).toBe(
      "Will SOL/USD be above $200 by 2026-12-07 10:15 UTC?",
    );
    expect(createCalls).toBe(1);
    expect(state.marketInserts).toBe(1);
    expect(state.syndications).toHaveLength(2);
  });
});
