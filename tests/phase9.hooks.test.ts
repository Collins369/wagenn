/**
 * Phase 9 — non-blocking resolution hooks.
 *
 * Re-asserts:
 *   - The index-style PythResolver `onMarketResolved` handler (returns void,
 *     starts a background auto-claim) never blocks `pollOnce`.
 *   - The already-resolved reconcile branch fires the hook exactly once and a
 *     throwing hook cannot break the resolver.
 *   - SOCIAL `/resolve` fires `onResolved` after a real success without
 *     delaying the reply.
 *
 * Strictly offline: fake DB, fake oracle, injected resolve seams. No network.
 */
import { describe, expect, test } from "bun:test";

import { loadConfig } from "../src/config";
import { groupSyndications, markets } from "../src/db/schema";
import {
  PythResolver,
  type PythPriceSnapshot,
  type PriceOracleProvider,
} from "../src/workers/pythResolver";
import {
  resolveSocialMarket,
  type ResolveSocialMarketParams,
} from "../src/bots/authorityOps";
import type { AuthorityTransactionResult } from "../src/wallet/authoritySigner";

const MINIMAL_ENV = {
  DATABASE_URL: "postgresql://user:pass@localhost:5432/wagenn",
  HELIUS_RPC_URL: "https://mainnet.helius-rpc.com/?api_key=test-key",
  HELIUS_WS_URL: "wss://mainnet.helius-rpc.com/?api_key=test-key",
} as const;

function resolverConfig() {
  return loadConfig({
    ...MINIMAL_ENV,
    PYTH_RESOLVER_ENABLED: "true",
    AUTHORITY_OPS_ENABLED: "true",
    PYTH_API_KEY: "test-pyth-key",
    FEE_ROUTER_PRIVATE_KEY: "dummy-fee-router-private",
    FEE_ROUTER_PUBKEY: "dummy-fee-router-pubkey",
  });
}

const SOL_FEED_ID =
  "0xef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d";

interface UpdateRecord {
  table: unknown;
  values: Record<string, unknown>;
}

/** Drizzle-like fake that yields one select result per call. */
function makeResolverDb(selectSequence: unknown[][]) {
  const queue = [...selectSequence];
  const updates: UpdateRecord[] = [];
  const db: Record<string, unknown> = {};
  db.select = () => {
    const rows = queue.length > 0 ? queue.shift()! : [];
    const builder: Record<string, unknown> = {};
    const chain = () => builder;
    builder.from = chain;
    builder.where = chain;
    builder.limit = chain;
    builder.orderBy = chain;
    builder.innerJoin = chain;
    builder.then = (
      onFulfilled?: (value: unknown) => unknown,
      onRejected?: (reason: unknown) => unknown,
    ) => Promise.resolve(rows).then(onFulfilled, onRejected);
    return builder;
  };
  db.update = (table: unknown) => {
    const builder: Record<string, unknown> = {};
    builder.set = (values: Record<string, unknown>) => {
      updates.push({ table, values });
      return builder;
    };
    builder.where = () => builder;
    builder.returning = () => Promise.resolve([]);
    builder.then = (
      onFulfilled?: (value: unknown) => unknown,
      onRejected?: (reason: unknown) => unknown,
    ) => Promise.resolve([]).then(onFulfilled, onRejected);
    return builder;
  };
  db.transaction = async (fn: (tx: unknown) => unknown) => fn(db);
  db.execute = async () => [];
  return { db: db as never, updates };
}

function candidate(overrides: Record<string, unknown> = {}) {
  return {
    marketPda: "MarketPda1111111111111111111111111111111111",
    shortCode: "WGN-PY01",
    pythFeedId: SOL_FEED_ID,
    priceOperator: "ABOVE" as const,
    strikePriceE6: 190_000_000n,
    expiryTs: 1_800_000_000n,
    ...overrides,
  };
}

function validSnapshot(): PythPriceSnapshot {
  return {
    feedId: SOL_FEED_ID,
    price: 20_000_000_000n,
    conf: 1_000_000n,
    expo: -8,
    publishTime: 1_800_000_000,
  };
}

function fixedOracle(snapshot: PythPriceSnapshot | null): PriceOracleProvider {
  return {
    async getPriceAtTimestamp() {
      return snapshot;
    },
  };
}

function authorityResult(
  overrides: Partial<AuthorityTransactionResult> = {},
): AuthorityTransactionResult {
  return {
    authorityOp: "resolveMarket",
    simulated: false,
    sent: true,
    unitsConsumed: null,
    serializedBytes: 0,
    signature: "SigSocialResolve1111111111111111111111111111111111111",
    blockhash: "bh",
    lastValidBlockHeight: 1,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// PRICE_PYTH — normal branch non-blocking wiring
// ---------------------------------------------------------------------------

describe("phase 9 — PythResolver onMarketResolved wiring", () => {
  test("index-style (void) handler never blocks pollOnce, even if auto-claim hangs", async () => {
    const { db } = makeResolverDb([[candidate()]]);
    let hookCalls = 0;
    let autoClaimSettled = false;
    // A background auto-claim that never resolves — proves it is not awaited.
    const neverSettles = new Promise<void>(() => {});

    const resolver = new PythResolver({
      db,
      config: resolverConfig(),
      connection: {} as never,
      oracle: fixedOracle(validSnapshot()),
      now: () => 1_800_000_060_000,
      fetchOnChainWinningSide: async () => null,
      resolveMarket: async () => ({
        sent: true,
        signature: "SigResolve111111111111111111111111111111111111111111",
      }),
      onMarketResolved: () => {
        hookCalls += 1;
        // Return void (like the index handler); start background work.
        void neverSettles.then(() => {
          autoClaimSettled = true;
        });
      },
    });

    const counters = await resolver.pollOnce();
    expect(counters.resolved).toBe(1);
    expect(hookCalls).toBe(1);
    // Background auto-claim is still pending — pollOnce did not wait for it.
    expect(autoClaimSettled).toBe(false);
  });

  test("already-resolved reconcile branch fires the hook once and survives a throwing hook", async () => {
    // First poll sees the candidate; subsequent polls see none (now RESOLVED).
    const { db, updates } = makeResolverDb([
      [candidate()],
      [],
    ]);
    let hookCalls = 0;
    const events: Array<Record<string, unknown>> = [];

    const resolver = new PythResolver({
      db,
      config: resolverConfig(),
      connection: {} as never,
      oracle: fixedOracle(validSnapshot()),
      now: () => 1_800_000_060_000,
      fetchOnChainWinningSide: async () => "YES",
      resolveMarket: async () => ({ sent: false, signature: null }),
      onMarketResolved: (event) => {
        hookCalls += 1;
        events.push(event as unknown as Record<string, unknown>);
        throw new Error("hook blew up");
      },
    });

    const first = await resolver.pollOnce();
    expect(first.skipped).toBe(1);
    expect(hookCalls).toBe(1);
    expect(events[0]).toMatchObject({
      marketPda: "MarketPda1111111111111111111111111111111111",
      shortCode: "WGN-PY01",
      winningSide: "YES",
      signature: null,
    });
    // reconcile persisted RESOLVED so the candidate query will exclude it.
    const resolvedUpdate = updates
      .filter((u) => u.table === markets)
      .find((u) => u.values.status === "RESOLVED");
    expect(resolvedUpdate).toBeDefined();
    expect(
      updates.some((u) => u.table === groupSyndications && u.values.isDirty),
    ).toBe(true);

    // Second poll: no candidates ⇒ hook did not fire again.
    const second = await resolver.pollOnce();
    expect(second.checked).toBe(0);
    expect(hookCalls).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// SOCIAL `/resolve` onResolved
// ---------------------------------------------------------------------------

describe("phase 9 — resolveSocialMarket onResolved hook", () => {
  function socialMarketRow() {
    return {
      marketPda: "So11111111111111111111111111111111111111112",
      shortCode: "WGN-SOC1",
      marketType: "SOCIAL",
      status: "LIVE",
      winningSide: null,
      resolverWallet: null,
    };
  }

  test("fires after a real success without delaying the reply", async () => {
    const { db } = makeResolverDb([[socialMarketRow()], []]);
    let hookEvent: Record<string, unknown> | null = null;
    let hookSettled = false;
    const neverSettles = new Promise<void>(() => {});

    const params: ResolveSocialMarketParams = {
      db,
      config: resolverConfig(),
      connection: {} as never,
      platform: "TELEGRAM",
      platformUserId: "111",
      operatorIds: ["111"],
      shortCode: "WGN-SOC1",
      winningSide: "YES",
      client: {
        fetchMarket: async () => null,
      } as never,
      resolveAuthority: async () => authorityResult(),
      onResolved: (event) => {
        hookEvent = event as unknown as Record<string, unknown>;
        void neverSettles.then(() => {
          hookSettled = true;
        });
      },
    };

    const result = await resolveSocialMarket(params);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.status).toBe("RESOLVED");
      expect(result.winningSide).toBe("YES");
    }

    // The reply already returned while the hook's background work is pending.
    expect(hookSettled).toBe(false);
    await Promise.resolve();
    await Promise.resolve();
    expect(hookEvent).toMatchObject({
      marketPda: "So11111111111111111111111111111111111111112",
      shortCode: "WGN-SOC1",
      winningSide: "YES",
    });
  });
});
