/**
 * Phase 10 — SOCIAL `/create` end-to-end + `/create` dispatcher tests.
 *
 * Exercises `createMarketFromSpec` / `createSocialMarketFromSpec` and the
 * existing `resolveSocialMarket` against an in-memory Drizzle-shaped fake:
 *   - a real send persists exactly one SOCIAL row + one ORIGIN syndication,
 *   - canonicalHash is null (SOCIAL is intentionally not deduped),
 *   - simulation/dry-run writes NOTHING and returns SIMULATED,
 *   - a create throw → FAILED with zero writes,
 *   - a DB insert failure after a real send → FAILED (no false success),
 *   - missing returned row → FAILED,
 *   - a persisted SOCIAL market resolves through `/resolve` and fires onResolved,
 *   - natural PRICE_PYTH is not misrouted to SOCIAL,
 *   - the Pyth resolver never auto-resolves SOCIAL markets (static guard).
 *
 * Strictly offline: the on-chain create and resolve are injected fakes.
 */
import { beforeEach, describe, expect, test } from "bun:test";

import type { Connection } from "@solana/web3.js";

import {
  createMarketFromSpec,
  createSocialMarketFromSpec,
  resolveSocialMarket,
  type CreateMarketFromSpecParams,
} from "../src/bots/authorityOps";
import { loadConfig } from "../src/config";
import type { Database } from "../src/db";
import { groupSyndications, markets, users } from "../src/db/schema";
import type { AuthorityTransactionResult } from "../src/wallet/authoritySigner";

const ROOT = `${import.meta.dir}/..`;

const MINIMAL_ENV = {
  DATABASE_URL: "postgresql://user:pass@localhost:5432/wagenn",
  HELIUS_RPC_URL: "https://mainnet.helius-rpc.com/?api_key=test-key",
  HELIUS_WS_URL: "wss://mainnet.helius-rpc.com/?api_key=test-key",
  // Authority ops enabled so `/resolve` passes its flag gate (no key is loaded
  // because the on-chain resolve is injected).
  AUTHORITY_OPS_ENABLED: "true",
  FEE_ROUTER_PRIVATE_KEY: "test-fee-router-secret",
  FEE_ROUTER_PUBKEY: "test-fee-router-pubkey",
} as const;

const config = loadConfig({ ...MINIMAL_ENV });
const FAKE_CONNECTION = {} as unknown as Connection;
const NOW = Date.UTC(2026, 11, 7, 10, 0, 0) / 1000;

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
  marketInserts: number;
  syndicationWrites: number;
  insertAttempts: number;
  insertThrows: boolean;
  emptyReturning: boolean;
}

function makeFakeDb(options: { user?: Row | null } = {}) {
  const state: FakeState = {
    markets: [],
    syndications: [],
    users: options.user === null ? [] : [options.user ?? USER_ROW],
    marketInserts: 0,
    syndicationWrites: 0,
    insertAttempts: 0,
    insertThrows: false,
    emptyReturning: false,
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
        if (state.insertThrows) throw new Error("db insert failed");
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
    builder.returning = () => {
      if (table === markets && state.emptyReturning) return Promise.resolve([]);
      return Promise.resolve(table === markets && insertedRow ? [insertedRow] : []);
    };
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
    marketIdFactory: () => marketIdCounter++,
    createMarketFn: async () => sentResult("sig-social"),
    ...overrides,
  } as CreateMarketFromSpecParams;
}

beforeEach(() => {
  marketIdCounter = 1;
});

const SOCIAL_RAW = '"Will Wagenn complete live social auto-payout?" 15m';

// ---------------------------------------------------------------------------
// SOCIAL success + persistence
// ---------------------------------------------------------------------------

describe("createSocialMarketFromSpec — success", () => {
  test("persists one SOCIAL row + one ORIGIN syndication with exact fields", async () => {
    const { db, state } = makeFakeDb();
    const result = await createSocialMarketFromSpec(
      baseParams({
        db,
        raw: SOCIAL_RAW,
        chatId: "-1001",
        createMarketFn: async () => sentResult("sig-social"),
      }),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.marketType).toBe("SOCIAL");
    expect(result.signature).toBe("sig-social");
    expect(result.question).toBe(
      "Will Wagenn complete live social auto-payout?",
    );
    expect(result.expiryTs).toBe(BigInt(NOW + 15 * 60));
    expect(result.resolverHandle).toBe("alice");

    expect(state.marketInserts).toBe(1);
    expect(state.markets).toHaveLength(1);
    const row = state.markets[0]!;
    expect(row.marketType).toBe("SOCIAL");
    expect(row.canonicalHash).toBeNull();
    expect(row.pythFeedId).toBeNull();
    expect(row.priceOperator).toBeNull();
    expect(row.strikePriceE6).toBeNull();
    expect(row.question).toBe(
      "Will Wagenn complete live social auto-payout?",
    );
    expect(row.expiryTs).toBe(BigInt(NOW + 15 * 60));
    expect(row.resolverWallet).toBe(USER_ROW.walletPubkey);
    expect(row.resolverHandle).toBe("alice");
    expect(row.creatorUserId).toBe(USER_ROW.id);
    expect(row.status).toBe("FUNDING");
    expect(row.targetUsdcE6).toBe(0n);
    expect(row.poolUsdcE6).toBe(0n);
    expect(row.marketPda).toBe(result.marketPda);

    expect(state.syndications).toHaveLength(1);
    expect(state.syndications[0]!.joinTier).toBe("ORIGIN");
    expect(state.syndications[0]!.isDirty).toBe(true);
    expect(state.syndications[0]!.platform).toBe("TELEGRAM");
    expect(state.syndications[0]!.chatId).toBe("-1001");
    expect(state.syndications[0]!.marketPda).toBe(result.marketPda);
  });

  test("missing creator leaves a null resolver wallet and operator handle", async () => {
    const { db, state } = makeFakeDb({ user: null });
    const result = await createSocialMarketFromSpec(
      baseParams({ db, raw: SOCIAL_RAW, chatId: "-1001" }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.resolverHandle).toBe("operator");
    expect(state.markets).toHaveLength(1);
    expect(state.markets[0]!.resolverWallet).toBeNull();
    expect(state.markets[0]!.creatorUserId).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Simulation + failure guardrails (never a false success)
// ---------------------------------------------------------------------------

describe("createSocialMarketFromSpec — failure guardrails", () => {
  test("simulated create writes nothing and returns SIMULATED", async () => {
    const { db, state } = makeFakeDb();
    const result = await createSocialMarketFromSpec(
      baseParams({
        db,
        raw: SOCIAL_RAW,
        chatId: "-1001",
        createMarketFn: async () => simulatedResult(),
      }),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("SIMULATED");
    expect(state.marketInserts).toBe(0);
    expect(state.insertAttempts).toBe(0);
    expect(state.markets).toHaveLength(0);
  });

  test("create throw → FAILED and zero rows", async () => {
    const { db, state } = makeFakeDb();
    const result = await createSocialMarketFromSpec(
      baseParams({
        db,
        raw: SOCIAL_RAW,
        chatId: "-1001",
        createMarketFn: async () => {
          throw new Error("rpc exploded");
        },
      }),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("FAILED");
    expect(state.insertAttempts).toBe(0);
    expect(state.markets).toHaveLength(0);
  });

  test("DB insert throws after a real send → FAILED (no false success)", async () => {
    const { db, state } = makeFakeDb();
    state.insertThrows = true;
    const result = await createSocialMarketFromSpec(
      baseParams({
        db,
        raw: SOCIAL_RAW,
        chatId: "-1001",
        createMarketFn: async () => sentResult("sig-social"),
      }),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("FAILED");
    expect(result.message).toContain("created on-chain but could not be recorded");
    expect(state.markets).toHaveLength(0);
  });

  test("missing returned row → FAILED (never a false success)", async () => {
    const { db, state } = makeFakeDb();
    state.emptyReturning = true;
    const result = await createSocialMarketFromSpec(
      baseParams({
        db,
        raw: SOCIAL_RAW,
        chatId: "-1001",
        createMarketFn: async () => sentResult("sig-social"),
      }),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("FAILED");
  });
});

// ---------------------------------------------------------------------------
// /resolve compatibility
// ---------------------------------------------------------------------------

describe("resolveSocialMarket — SOCIAL compatibility", () => {
  test("a persisted SOCIAL market resolves and fires onResolved", async () => {
    const { db, state } = makeFakeDb();
    const created = await createSocialMarketFromSpec(
      baseParams({
        db,
        raw: SOCIAL_RAW,
        chatId: "-1001",
        createMarketFn: async () => sentResult("sig-social"),
      }),
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const resolvedEvents: Array<{ marketPda: string; winningSide: "YES" | "NO" }> =
      [];
    const resolved = await resolveSocialMarket({
      db,
      config,
      connection: FAKE_CONNECTION,
      platform: "TELEGRAM",
      platformUserId: "700",
      operatorIds: [],
      shortCode: created.shortCode,
      winningSide: "YES",
      resolveAuthority: async () => sentResult("sig-resolve"),
      onResolved: (event) => {
        resolvedEvents.push({ marketPda: event.marketPda, winningSide: event.winningSide });
      },
    });

    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.status).toBe("RESOLVED");
    expect(resolved.signature).toBe("sig-resolve");

    const row = state.markets[0]!;
    expect(row.status).toBe("RESOLVED");
    expect(row.winningSide).toBe("YES");

    // The Phase 9 auto-claim hook is fire-and-forget; allow a microtask tick.
    await Promise.resolve();
    expect(resolvedEvents).toHaveLength(1);
    expect(resolvedEvents[0]!.marketPda).toBe(created.marketPda);
  });
});

// ---------------------------------------------------------------------------
// Dispatcher routing
// ---------------------------------------------------------------------------

describe("createMarketFromSpec — routing", () => {
  test("natural PRICE_PYTH is not misrouted to SOCIAL", async () => {
    const { db, state } = makeFakeDb();
    const result = await createMarketFromSpec(
      baseParams({
        db,
        raw: "SOL above 200 in 15m",
        chatId: "-1001",
        createMarketFn: async () => sentResult("sig-sol"),
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const priceResult = result as { feedId?: string; marketType?: string };
    expect(priceResult.marketType).toBeUndefined();
    expect(priceResult.feedId?.startsWith("0x")).toBe(true);
    expect(state.markets).toHaveLength(1);
    expect(state.markets[0]!.marketType).toBe("PRICE_PYTH");
  });

  test("unquoted social-like returns SOCIAL_QUOTE_REQUIRED with the hint", async () => {
    const { db, state } = makeFakeDb();
    const result = await createMarketFromSpec(
      baseParams({ db, raw: "Will it rain? 15m", chatId: "-1001" }),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("SOCIAL_QUOTE_REQUIRED");
    expect(result.message).toContain("quotes");
    expect(state.insertAttempts).toBe(0);
  });

  test("garbage returns INVALID_SPEC with the usage text", async () => {
    const { db } = makeFakeDb();
    const result = await createMarketFromSpec(
      baseParams({ db, raw: "hello world", chatId: "-1001" }),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("INVALID_SPEC");
    expect(result.message).toContain("Usage: /create");
  });
});

// ---------------------------------------------------------------------------
// SOCIAL is not auto-resolved by the Pyth resolver
// ---------------------------------------------------------------------------

describe("pythResolver — SOCIAL guard (static)", () => {
  test("the resolver queries only PRICE_PYTH markets", async () => {
    const source = await Bun.file(`${ROOT}/src/workers/pythResolver.ts`).text();
    expect(source).toContain('eq(markets.marketType, "PRICE_PYTH")');
    expect(source).not.toContain('eq(markets.marketType, "SOCIAL")');
  });
});
