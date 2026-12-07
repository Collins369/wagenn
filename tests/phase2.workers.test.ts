/**
 * Phase 2 — Helius WS 443B decode / staleness, multi-group syndication and the
 * 3-tier card broadcaster.
 *
 * Contract under test:
 *   `src/core/poolCache.ts`
 *     - POOL_STALE_MS, isPoolStale, priceBpsFromPoolState, getPoolCacheStatus
 *   `src/workers/heliusListener.ts`
 *     - HeliusMarketListener, decodeMarketAccountData, decodeAccountNotification
 *     - 443-byte validation (429/444 rejected), notification parsing, reconnect
 *       resync, poolCache + markets persistence, is_dirty syndication marking,
 *       malformed-frame containment, clean unsubscribe/close.
 *   `src/workers/cardBroadcaster.ts`
 *     - CardBroadcaster, tierFor, tierPolicy, shouldFlush,
 *       classifyTelegramEditError
 *     - Hot 5s/100bps, Warm 20s/200bps, Idle 60s/500bps, overrides,
 *       `message is not modified` suppression, 429 per-chat + global backoff,
 *       403 kicked-chat pruning WITHOUT blocking healthy sibling fan-out.
 *
 * Strictly $0 / offline: fake sockets + fake DB. No RPC, no `.env`.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import {
  POOL_STALE_MS,
  clearPoolCache,
  getPoolCacheStatus,
  isPoolStale,
  poolCache,
  priceBpsFromPoolState,
  type PoolState,
} from "../src/core/poolCache";
import {
  HeliusMarketListener,
  createPostgresMarketStateStore,
  decodeAccountNotification,
  decodeMarketAccountData,
} from "../src/workers/heliusListener";
import {
  CardBroadcaster,
  classifyTelegramEditError,
  createTelegramCardAdapter,
  shouldFlush,
  tierFor,
  tierPolicy,
  type BroadcastTarget,
} from "../src/workers/cardBroadcaster";

// ---------------------------------------------------------------------------
// 443-byte Market fixture (encoded with the installed @pm-amm/sdk coder)
// ---------------------------------------------------------------------------

const FIXTURE_443_B64 =
  "277VNwDjxppXQUdFTk5fUEhBU0UyX1RFU1RfRklYVFVSRV9QVUJLRQcAAAAAAAAAV0FHRU5OX1BIQVNFMl9URVNUX0ZJWFRVUkVfUFVCS0VXQUdFTk5fUEhBU0UyX1RFU1RfRklYVFVSRV9QVUJLRVdBR0VOTl9QSEFTRTJfVEVTVF9GSVhUVVJFX1BVQktFV0FHRU5OX1BIQVNFMl9URVNUX0ZJWFRVUkVfUFVCS0UA8VNlAAAAAADSSWsAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAgAAAAAAAAAAAAAAAAAAAAIAAAAAAAAAAAAAAAPFTZQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADoAwAAAAAAAAAAAAAAAAAAAAD/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAIgTV0FHRU5OX1BIQVNFMl9URVNUX0ZJWFRVUkVfUFVCS0UAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";

const FIXTURE_BYTES = Buffer.from(FIXTURE_443_B64, "base64");
const MARKET_PDA = "DozPPyVJ9tsQhR5AfjDnuVtqfPGFsVifQfsNLpHhm3cw";

function accountOf(decoded: unknown): Record<string, unknown> {
  const value = decoded as Record<string, unknown> | null;
  if (!value) throw new Error("decode returned null");
  const nested =
    (value.account as Record<string, unknown> | undefined) ??
    (value.value as Record<string, unknown> | undefined);
  return nested ?? value;
}

function notificationFor(
  dataB64: string,
  subscription = 1,
  slot = 123,
): Record<string, unknown> {
  return {
    jsonrpc: "2.0",
    method: "accountNotification",
    params: {
      subscription,
      result: {
        context: { slot },
        value: {
          data: [dataB64, "base64"],
          executable: false,
          lamports: 2_000_000,
          owner: "sp1ttrxW3rq2Q9n1r8hV8m2k3h4j5k6l7m8n9p0q",
          rentEpoch: 0,
          space: 443,
        },
      },
    },
  };
}

function freshState(overrides: Partial<PoolState> = {}): PoolState {
  return {
    marketPda: MARKET_PDA,
    startTs: 1_700_000_000,
    endTs: 1_800_000_000,
    lZero: 1,
    reserveYes: 0.5,
    reserveNo: 0.5,
    cumYesPerShare: 0,
    cumNoPerShare: 0,
    lastAccrualTs: 1_700_000_000,
    initialPriceBps: 5_000,
    resolved: false,
    winningSide: 0,
    updatedAtMs: 1_000_000,
    ...overrides,
  };
}

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 10));

// ---------------------------------------------------------------------------
// Fake DB
// ---------------------------------------------------------------------------

function makeFakeDb() {
  const updates: Array<{ table: unknown; values: Record<string, unknown> }> = [];
  const inserts: Array<{ table: unknown; values: Record<string, unknown> }> = [];
  const selectRows: unknown[] = [];

  function builderFor(kind: "update" | "insert", table: unknown) {
    const builder: Record<string, unknown> = {};
    builder.set = (values: Record<string, unknown>) => {
      updates.push({ table, values });
      return builder;
    };
    builder.values = (values: Record<string, unknown>) => {
      inserts.push({ table, values });
      return builder;
    };
    builder.where = () => builder;
    builder.returning = () => Promise.resolve([]);
    builder.onConflictDoNothing = () => builder;
    builder.then = (
      onFulfilled?: (value: unknown) => unknown,
      onRejected?: (reason: unknown) => unknown,
    ) => Promise.resolve([]).then(onFulfilled, onRejected);
    void kind;
    return builder;
  }

  const db: Record<string, unknown> = {
    update: (table: unknown) => builderFor("update", table),
    insert: (table: unknown) => builderFor("insert", table),
    select: () => {
      const builder: Record<string, unknown> = {};
      builder.from = () => builder;
      builder.where = () => builder;
      builder.limit = () => builder;
      builder.innerJoin = () => builder;
      builder.orderBy = () => builder;
      builder.then = (
        onFulfilled?: (value: unknown) => unknown,
        onRejected?: (reason: unknown) => unknown,
      ) => Promise.resolve(selectRows).then(onFulfilled, onRejected);
      return builder;
    },
    transaction: async (fn: (tx: unknown) => unknown) => fn(db),
    execute: async () => [],
  };

  return { db: db as never, updates, inserts };
}

// ---------------------------------------------------------------------------
// Fake WebSocket
// ---------------------------------------------------------------------------

class FakeSocket {
  readonly url: string;
  readonly sent: string[] = [];
  closed = false;
  onopen: ((event?: unknown) => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: ((error: unknown) => void) | null = null;
  onclose: ((event?: unknown) => void) | null = null;

  constructor(url: string) {
    this.url = url;
  }

  addEventListener(type: string, handler: (event: never) => void): void {
    this[`on${type}` as "onopen"] = handler as never;
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.onclose?.({ code: 1000, reason: "normal" });
  }

  // Test drivers
  open(): void {
    this.onopen?.({});
  }

  message(payload: unknown): void {
    this.onmessage?.({
      data: typeof payload === "string" ? payload : JSON.stringify(payload),
    });
  }

  fail(error: unknown): void {
    this.onerror?.(error);
  }
}

function makeListener(opts: {
  socket: FakeSocket;
  db?: never;
  now?: () => number;
  fetchAccountData?: (pda: string) => Promise<string | null>;
}) {
  const { db, updates, inserts } = makeFakeDb();
  const loggerCalls: string[] = [];
  const logger = {
    trace: (...a: unknown[]) => loggerCalls.push(a.map(String).join(" ")),
    debug: (...a: unknown[]) => loggerCalls.push(a.map(String).join(" ")),
    info: (...a: unknown[]) => loggerCalls.push(a.map(String).join(" ")),
    warn: (...a: unknown[]) => loggerCalls.push(a.map(String).join(" ")),
    error: (...a: unknown[]) => loggerCalls.push(a.map(String).join(" ")),
    fatal: (...a: unknown[]) => loggerCalls.push(a.map(String).join(" ")),
  };
  const now = opts.now ?? (() => 1_000_000);
  const listener = new HeliusMarketListener({
    wsUrl: "wss://mainnet.helius-rpc.com/?api-key=test",
    db,
    logger,
    now,
    activeMarketPdas: [MARKET_PDA],
    wsFactory: () => opts.socket as never,
    fetchAccountData: opts.fetchAccountData ?? (async () => FIXTURE_443_B64),
  });
  return { listener, db, updates, inserts, loggerCalls, now };
}

// ---------------------------------------------------------------------------
// poolCache staleness + price
// ---------------------------------------------------------------------------

beforeEach(() => {
  clearPoolCache();
});

describe("poolCache staleness (POOL_STALE_MS = 15s)", () => {
  test("POOL_STALE_MS is exactly 15_000ms", () => {
    expect(POOL_STALE_MS).toBe(15_000);
  });

  test("fresh at <= 15_000ms, stale at > 15_000ms", () => {
    poolCache.set(MARKET_PDA, freshState());
    expect(isPoolStale(poolCache.get(MARKET_PDA), 1_000_000)).toBe(false);
    expect(isPoolStale(poolCache.get(MARKET_PDA), 1_000_000 + 15_000)).toBe(false);
    expect(isPoolStale(poolCache.get(MARKET_PDA), 1_000_000 + 15_001)).toBe(true);
  });

  test("missing cache entry is treated as stale", () => {
    expect(isPoolStale(undefined)).toBe(true);
    expect(isPoolStale(poolCache.get("missing"))).toBe(true);
  });

  test("getPoolCacheStatus counts live and stale markets", () => {
    poolCache.set("a", freshState({ marketPda: "a", updatedAtMs: 1_000_000 }));
    poolCache.set("b", freshState({ marketPda: "b", updatedAtMs: 1_000_000 - 20_000 }));
    const status = getPoolCacheStatus(1_000_000);
    expect(status.size).toBe(2);
    expect(status.staleCount).toBe(1);
  });

  test("priceBpsFromPoolState matches the quote cache price", () => {
    const state = freshState();
    poolCache.set(MARKET_PDA, state);
    const bps = priceBpsFromPoolState(state, 1_700_000_001);
    // Balanced reserves => ~50% YES.
    expect(Math.abs(bps - 5_000)).toBeLessThanOrEqual(1);
  });
});

// ---------------------------------------------------------------------------
// Postgres market-state store (persistPoolState / markSyndicationsDirty)
// ---------------------------------------------------------------------------

describe("createPostgresMarketStateStore", () => {
  test("persistPoolState writes yes_price_bps only; markSyndicationsDirty flags rows", async () => {
    const { db, updates } = makeFakeDb();
    const store = createPostgresMarketStateStore(
      db,
      {} as never,
    );

    await store.persistPoolState(MARKET_PDA, freshState());
    await store.markSyndicationsDirty(MARKET_PDA);

    const priceWrite = updates.find(
      (entry) =>
        "yesPriceBps" in entry.values || "yes_price_bps" in entry.values,
    );
    expect(priceWrite).toBeDefined();
    const bps =
      (priceWrite!.values.yesPriceBps as number | undefined) ??
      (priceWrite!.values.yes_price_bps as number | undefined);
    expect(Math.abs((bps ?? -1) - 5_000)).toBeLessThanOrEqual(1);

    const dirtyWrite = updates.find(
      (entry) => entry.values.isDirty === true || entry.values.is_dirty === true,
    );
    expect(dirtyWrite).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// decodeMarketAccountData
// ---------------------------------------------------------------------------

describe("decodeMarketAccountData — 443-byte validation", () => {
  test("decodes a 443-byte Market account", () => {
    const account = accountOf(decodeMarketAccountData(FIXTURE_443_B64));
    expect(String((account.endTs as { toString(): string }).toString())).toBe(
      "1800000000",
    );
    expect(account.initialPriceBps).toBe(5_000);
    expect(account.resolved).toBe(false);
  });

  test("accepts raw Uint8Array of 443 bytes", () => {
    const account = accountOf(
      decodeMarketAccountData(new Uint8Array(FIXTURE_BYTES)),
    );
    expect(String((account.startTs as { toString(): string }).toString())).toBe(
      "1700000000",
    );
  });

  test("rejects 429-byte (IDL-only) and 444-byte payloads", () => {
    const short = FIXTURE_BYTES.subarray(0, 429);
    const long = Buffer.concat([FIXTURE_BYTES, Buffer.alloc(1)]);
    expect(() => decodeMarketAccountData(short.toString("base64"))).toThrow();
    expect(() => decodeMarketAccountData(long.toString("base64"))).toThrow();
  });

  test("rejects empty / non-base64 payloads", () => {
    expect(() => decodeMarketAccountData("")).toThrow();
    expect(() => decodeMarketAccountData("!!!not base64!!!")).toThrow();
  });
});

// ---------------------------------------------------------------------------
// decodeAccountNotification
// ---------------------------------------------------------------------------

describe("decodeAccountNotification", () => {
  test("parses a standard accountNotification", () => {
    const decoded = decodeAccountNotification(notificationFor(FIXTURE_443_B64));
    const account = accountOf(decoded);
    expect(String((account.endTs as { toString(): string }).toString())).toBe(
      "1800000000",
    );
  });

  test("returns null for malformed / unrelated notifications", () => {
    for (const bad of [
      null,
      undefined,
      {},
      { method: "slotNotification", params: {} },
      { method: "accountNotification" },
      { method: "accountNotification", params: {} },
      {
        method: "accountNotification",
        params: { subscription: 1, result: { value: { data: null } } },
      },
      notificationFor("not-base64"),
      notificationFor(FIXTURE_BYTES.subarray(0, 429).toString("base64")),
    ]) {
      expect(decodeAccountNotification(bad)).toBeNull();
    }
  });
});

// ---------------------------------------------------------------------------
// HeliusMarketListener
// ---------------------------------------------------------------------------

describe("HeliusMarketListener — WS lifecycle, ingest, resync", () => {
  test("subscribes on start and unsubscribes + closes on stop", async () => {
    const socket = new FakeSocket("ws://fake");
    const { listener } = makeListener({ socket });

    const startPromise = listener.start();
    socket.open();
    await startPromise;

    expect(socket.sent.length).toBeGreaterThanOrEqual(1);
    const subscribe = socket.sent.find((m) => m.includes("accountSubscribe"));
    expect(subscribe).toBeDefined();
    expect(subscribe!).toContain(MARKET_PDA);

    await listener.stop();
    expect(socket.closed).toBe(true);
    expect(socket.sent.some((m) => m.includes("accountUnsubscribe"))).toBe(true);
  });

  test("decodes notifications into poolCache + persisting market state + is_dirty", async () => {
    const socket = new FakeSocket("ws://fake");
    const now = 2_000_000;
    const { listener, updates, inserts } = makeListener({
      socket,
      now: () => now,
    });

    const startPromise = listener.start();
    socket.open();
    await startPromise;

    socket.message(notificationFor(FIXTURE_443_B64, 1));
    await settle();

    const cached = poolCache.get(MARKET_PDA);
    expect(cached).toBeDefined();
    expect(cached!.updatedAtMs).toBe(now);

    const marketWrite = [...updates, ...inserts].find(
      (entry) =>
        "yesPriceBps" in entry.values ||
        "yes_price_bps" in entry.values ||
        "poolUsdcE6" in entry.values ||
        "pool_usdc_e6" in entry.values,
    );
    expect(marketWrite).toBeDefined();

    const dirtyWrite = [...updates, ...inserts].find(
      (entry) => entry.values.isDirty === true || entry.values.is_dirty === true,
    );
    expect(dirtyWrite).toBeDefined();

    await listener.stop();
  });

  test("contains malformed WS frames and keeps processing valid ones", async () => {
    const socket = new FakeSocket("ws://fake");
    const { listener, loggerCalls } = makeListener({ socket });

    const startPromise = listener.start();
    socket.open();
    await startPromise;

    // A burst of garbage must not crash the listener.
    socket.message("{this is not json");
    socket.message({ jsonrpc: "2.0", method: "accountNotification", params: {} });
    socket.message(notificationFor(FIXTURE_BYTES.subarray(0, 429).toString("base64")));
    await settle();
    expect(poolCache.get(MARKET_PDA)).toBeUndefined();

    // ...and a valid frame afterwards is still applied.
    socket.message(notificationFor(FIXTURE_443_B64, 1));
    await settle();
    expect(poolCache.get(MARKET_PDA)).toBeDefined();
    // Malformed frames are observable (logged), never silently swallowed.
    expect(loggerCalls.length).toBeGreaterThanOrEqual(1);
    expect(loggerCalls.join("\n")).toContain("malformed");

    await listener.stop();
  });

  test("reconnect resync re-fetches and re-ingests on-chain state", async () => {
    const socket = new FakeSocket("ws://fake");
    let fetches = 0;
    const { listener } = makeListener({
      socket,
      fetchAccountData: async () => {
        fetches += 1;
        return FIXTURE_443_B64;
      },
    });

    const startPromise = listener.start();
    socket.open();
    await startPromise;

    await listener.resync();
    expect(fetches).toBeGreaterThanOrEqual(1);
    expect(poolCache.get(MARKET_PDA)).toBeDefined();

    await listener.stop();
  });

  test("stale cache after WS silence is detectable", async () => {
    const socket = new FakeSocket("ws://fake");
    const { listener } = makeListener({ socket, now: () => 5_000_000 });

    const startPromise = listener.start();
    socket.open();
    await startPromise;
    socket.message(notificationFor(FIXTURE_443_B64, 1));
    await settle();

    expect(isPoolStale(poolCache.get(MARKET_PDA), 5_000_000 + 15_001)).toBe(true);
    await listener.stop();
  });
});

// ---------------------------------------------------------------------------
// Phase 11 — subscribeMarket (one-shot hydrate + subscribe for a new /create)
// ---------------------------------------------------------------------------

describe("HeliusMarketListener — subscribeMarket hydration", () => {
  function makeSubscribeListener(socket: FakeSocket, fetchData: (pda: string) => Promise<string | null>) {
    const { db } = makeFakeDb();
    return new HeliusMarketListener({
      wsUrl: "wss://mainnet.helius-rpc.com/?api-key=test",
      db,
      logger: {
        trace: () => {},
        debug: () => {},
        info: () => {},
        warn: () => {},
        error: () => {},
        fatal: () => {},
      },
      now: () => 1_000_000,
      // No startup markets: only subscribeMarket should add the PDA.
      activeMarketPdas: [],
      wsFactory: () => socket as never,
      fetchAccountData: fetchData,
    });
  }

  test("subscribes the PDA and ingests its account into poolCache", async () => {
    const socket = new FakeSocket("ws://fake");
    const listener = makeSubscribeListener(socket, async () => FIXTURE_443_B64);
    const startPromise = listener.start();
    socket.open();
    await startPromise;
    // Establish a fresh WS heartbeat so isMarketFresh() can be trusted.
    socket.message({ jsonrpc: "2.0", id: 999, result: 1 });
    await settle();
    socket.sent.length = 0;

    const state = await listener.subscribeMarket(MARKET_PDA);

    expect(state).not.toBeNull();
    expect(state!.marketPda).toBe(MARKET_PDA);
    expect(poolCache.get(MARKET_PDA)).toBeDefined();
    const subscribes = socket.sent.filter((m) => m.includes("accountSubscribe"));
    expect(subscribes.length).toBe(1);
    expect(subscribes[0]).toContain(MARKET_PDA);
    expect(listener.isMarketFresh(MARKET_PDA)).toBe(true);
    await listener.stop();
  });

  test("repeat subscribeMarket is idempotent (one subscription, same state)", async () => {
    const socket = new FakeSocket("ws://fake");
    let fetches = 0;
    const listener = makeSubscribeListener(socket, async () => {
      fetches += 1;
      return FIXTURE_443_B64;
    });
    const startPromise = listener.start();
    socket.open();
    await startPromise;
    socket.sent.length = 0;

    const first = await listener.subscribeMarket(MARKET_PDA);
    const second = await listener.subscribeMarket(MARKET_PDA);

    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    const subscribes = socket.sent.filter((m) => m.includes("accountSubscribe"));
    expect(subscribes.length).toBe(1);
    // Re-ingestion is harmless and still attempted (freshness refresh).
    expect(fetches).toBe(2);
    await listener.stop();
  });

  test("returns null when no account data is available (still subscribes)", async () => {
    const socket = new FakeSocket("ws://fake");
    const listener = makeSubscribeListener(socket, async () => null);
    const startPromise = listener.start();
    socket.open();
    await startPromise;
    socket.sent.length = 0;

    const state = await listener.subscribeMarket(MARKET_PDA);
    expect(state).toBeNull();
    expect(poolCache.get(MARKET_PDA)).toBeUndefined();
    const subscribes = socket.sent.filter((m) => m.includes("accountSubscribe"));
    expect(subscribes.length).toBe(1);
    await listener.stop();
  });
});


// ---------------------------------------------------------------------------
// 3-tier policy
// ---------------------------------------------------------------------------

describe("tierFor / tierPolicy", () => {
  const NOW = 10_000_000;

  test("Hot (< 5 min), Warm (< 60 min), Idle (>= 60 min)", () => {
    expect(tierFor(NOW - 4 * 60_000, NOW)).toBe("HOT");
    expect(tierFor(NOW - 5 * 60_000, NOW)).toBe("WARM");
    expect(tierFor(NOW - 59 * 60_000, NOW)).toBe("WARM");
    expect(tierFor(NOW - 60 * 60_000, NOW)).toBe("IDLE");
    expect(tierFor(null, NOW)).toBe("IDLE");
  });

  test("accepts Date inputs", () => {
    expect(tierFor(new Date(NOW - 60_000), NOW)).toBe("HOT");
  });

  test("policy table matches Blueprint §4.4", () => {
    expect(tierPolicy("HOT")).toEqual({ intervalMs: 5_000, minDeltaBps: 100 });
    expect(tierPolicy("WARM")).toEqual({ intervalMs: 20_000, minDeltaBps: 200 });
    expect(tierPolicy("IDLE")).toEqual({ intervalMs: 60_000, minDeltaBps: 500 });
  });
});

describe("shouldFlush", () => {
  const NOW = 10_000_000;

  test("always flushes an unrendered card", () => {
    expect(
      shouldFlush({
        tier: "IDLE",
        lastRenderedBps: null,
        liveBps: 5_000,
        lastEditedAtMs: null,
        nowMs: NOW,
      }),
    ).toBe(true);
  });

  test("Hot: 100bps delta threshold and 5s interval", () => {
    const base = {
      tier: "HOT" as const,
      lastRenderedBps: 5_000,
      lastEditedAtMs: NOW - 5_000,
      nowMs: NOW,
    };
    expect(shouldFlush({ ...base, liveBps: 5_099 })).toBe(false);
    expect(shouldFlush({ ...base, liveBps: 5_100 })).toBe(true);
    expect(
      shouldFlush({
        ...base,
        liveBps: 5_500,
        lastEditedAtMs: NOW - 4_999,
      }),
    ).toBe(false);
  });

  test("Warm: 200bps delta threshold and 20s interval", () => {
    const base = {
      tier: "WARM" as const,
      lastRenderedBps: 5_000,
      lastEditedAtMs: NOW - 20_000,
      nowMs: NOW,
    };
    expect(shouldFlush({ ...base, liveBps: 5_199 })).toBe(false);
    expect(shouldFlush({ ...base, liveBps: 5_200 })).toBe(true);
    expect(
      shouldFlush({ ...base, liveBps: 6_000, lastEditedAtMs: NOW - 19_999 }),
    ).toBe(false);
  });

  test("Idle: 500bps delta threshold and 60s interval", () => {
    const base = {
      tier: "IDLE" as const,
      lastRenderedBps: 5_000,
      lastEditedAtMs: NOW - 60_000,
      nowMs: NOW,
    };
    expect(shouldFlush({ ...base, liveBps: 5_499 })).toBe(false);
    expect(shouldFlush({ ...base, liveBps: 5_500 })).toBe(true);
    expect(
      shouldFlush({ ...base, liveBps: 6_000, lastEditedAtMs: NOW - 59_999 }),
    ).toBe(false);
  });

  test("status-change / terminal / manual-refresh override delta + interval", () => {
    const stale = {
      tier: "IDLE" as const,
      lastRenderedBps: 5_000,
      liveBps: 5_000,
      lastEditedAtMs: 10_000_000,
      nowMs: 10_000_001,
    };
    expect(shouldFlush({ ...stale, statusChanged: true })).toBe(true);
    expect(shouldFlush({ ...stale, terminal: true })).toBe(true);
    expect(shouldFlush({ ...stale, manualRefresh: true })).toBe(true);
  });
});

describe("classifyTelegramEditError", () => {
  test("400 message is not modified => MESSAGE_NOT_MODIFIED", () => {
    const result = classifyTelegramEditError({
      error_code: 400,
      description:
        "Bad Request: message is not modified: specified new message content and reply markup are exactly the same",
    });
    expect(result.kind).toBe("MESSAGE_NOT_MODIFIED");
  });

  test("429 retry_after => RETRY_AFTER with seconds", () => {
    const result = classifyTelegramEditError({
      error_code: 429,
      description: "Too Many Requests: retry after 7",
      parameters: { retry_after: 7 },
    });
    expect(result.kind).toBe("RETRY_AFTER");
    expect(result.retryAfterSec).toBe(7);
  });

  test("403 kicked/blocked => CHAT_GONE", () => {
    for (const description of [
      "Forbidden: bot was kicked from the group chat",
      "Forbidden: bot was blocked by the user",
      "Forbidden: user is deactivated",
    ]) {
      expect(
        classifyTelegramEditError({ error_code: 403, description }).kind,
      ).toBe("CHAT_GONE");
    }
  });

  test("other 400s and transport errors are classified non-fatally", () => {
    const bad = classifyTelegramEditError({
      error_code: 400,
      description: "Bad Request: chat not found",
    });
    expect(["BAD_REQUEST", "PERMANENT", "UNKNOWN"]).toContain(bad.kind);

    const transport = classifyTelegramEditError(new Error("ECONNRESET"));
    expect(["TRANSIENT", "UNKNOWN"]).toContain(transport.kind);
  });
});

// ---------------------------------------------------------------------------
// CardBroadcaster fan-out
// ---------------------------------------------------------------------------

function target(
  chatId: string,
  overrides: Partial<BroadcastTarget> = {},
): BroadcastTarget {
  return {
    marketPda: MARKET_PDA,
    platform: "TELEGRAM",
    chatId,
    cardMessageId: `msg-${chatId}`,
    lastRenderedBps: null,
    lastActivityAt: 9_000_000,
    lastEditedAtMs: null,
    isDirty: true,
    ...overrides,
  };
}

interface Harness {
  broadcaster: CardBroadcaster;
  run: (nowMs?: number) => Promise<{
    edited: number;
    skipped: number;
    gone: number;
    failed: number;
  }>;
  edits: string[];
  rendered: string[];
  gone: string[];
  dirty: string[];
  setNow: (ms: number) => void;
}

function makeBroadcaster(options: {
  targets: BroadcastTarget[];
  edit: (target: BroadcastTarget, index: number) => Promise<unknown>;
  now?: number;
}): Harness {
  let now = options.now ?? 10_000_000;
  const edits: string[] = [];
  const rendered: string[] = [];
  const gone: string[] = [];
  const dirty: string[] = [];
  let call = 0;

  const broadcaster = new CardBroadcaster({
    now: () => now,
    loadTargets: async () => options.targets,
    renderCard: (t) => {
      rendered.push(t.chatId);
      return `card:${t.chatId}`;
    },
    editCard: async (t) => {
      const index = call;
      call += 1;
      edits.push(t.chatId);
      return options.edit(t, index);
    },
    markRendered: async (t) => {
      rendered.push(`rendered:${t.chatId}`);
    },
    markGone: async (t) => {
      gone.push(t.chatId);
    },
    markDirty: async (t) => {
      dirty.push(t.chatId);
    },
    logger: {
      trace: () => {},
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
      fatal: () => {},
    },
  });

  return {
    broadcaster,
    run: async (nowMs?: number) => {
      if (nowMs !== undefined) now = nowMs;
      return broadcaster.flushOnce();
    },
    edits,
    rendered,
    gone,
    dirty,
    setNow: (ms: number) => {
      now = ms;
    },
  };
}

describe("CardBroadcaster — 403 pruning does not block siblings", () => {
  test("kicked chat is marked gone while healthy chats still edit", async () => {
    const harness = makeBroadcaster({
      targets: [target("A"), target("B"), target("C")],
      edit: async (t) => {
        if (t.chatId === "A") {
          throw {
            error_code: 403,
            description: "Forbidden: bot was kicked from the group chat",
          };
        }
        return { ok: true };
      },
    });

    const result = await harness.run();

    expect(result.gone).toBe(1);
    expect(result.edited).toBe(2);
    expect(harness.gone).toEqual(["A"]);
    expect(harness.edits).toContain("B");
    expect(harness.edits).toContain("C");
  });
});

describe("CardBroadcaster — suppressed / retriable errors", () => {
  test("400 message is not modified is skipped without pruning", async () => {
    const harness = makeBroadcaster({
      targets: [target("A")],
      edit: async () => {
        throw {
          error_code: 400,
          description: "Bad Request: message is not modified",
        };
      },
    });

    const result = await harness.run();
    expect(result.skipped).toBe(1);
    expect(result.gone).toBe(0);
    expect(harness.gone).toEqual([]);
  });

  test("429 retry_after backs off only the rate-limited chat", async () => {
    let failA = true;
    const harness = makeBroadcaster({
      targets: [target("A"), target("B")],
      edit: async (t) => {
        if (t.chatId === "A" && failA) {
          failA = false;
          throw {
            error_code: 429,
            description: "Too Many Requests: retry after 5",
            parameters: { retry_after: 5 },
          };
        }
        return { ok: true };
      },
    });

    const first = await harness.run(10_000_000);
    expect(first.edited).toBe(1); // B
    expect(harness.edits).toContain("B");

    // Immediately again: A must be skipped by per-chat backoff, B still edited.
    harness.edits.length = 0;
    const second = await harness.run(10_000_000 + 1_000);
    expect(harness.edits).not.toContain("A");
    expect(harness.edits).toContain("B");

    // After retry_after elapses, A is retried.
    harness.edits.length = 0;
    await harness.run(10_000_000 + 6_000);
    expect(harness.edits).toContain("A");
  });

  test("global 429 pauses all chats until the retry window passes", async () => {
    let failA = true;
    const harness = makeBroadcaster({
      targets: [target("A"), target("B")],
      edit: async (t) => {
        if (t.chatId === "A" && failA) {
          failA = false;
          throw {
            error_code: 429,
            description: "Too Many Requests: retry after 30",
            parameters: { retry_after: 30 },
            global: true,
          };
        }
        return { ok: true };
      },
    });

    await harness.run(10_000_000);
    harness.edits.length = 0;

    // Global backoff: no chat is attempted during the window.
    await harness.run(10_000_000 + 10_000);
    expect(harness.edits).toEqual([]);

    // Once the window passes, fan-out resumes.
    await harness.run(10_000_000 + 30_001);
    expect(harness.edits.length).toBeGreaterThanOrEqual(1);
  });
});

// ---------------------------------------------------------------------------
// H1 — Telegram card adapter preserves inline buttons on edit
// ---------------------------------------------------------------------------

describe("createTelegramCardAdapter — reply_markup preservation", () => {
  test("forwards buttons as reply_markup on editMessageText", async () => {
    const calls: unknown[][] = [];
    const adapter = createTelegramCardAdapter({
      editMessageText: async (...args: unknown[]) => {
        calls.push(args);
        return true;
      },
    });

    const buttons = [
      [{ text: "YES $1", callbackData: "b:WGN-AB12:yu1" }],
    ];
    await adapter.editCard(
      target("A", { cardMessageId: "42" }),
      "updated card",
      buttons,
    );

    expect(calls.length).toBe(1);
    const [chatId, messageId, text, other] = calls[0]!;
    expect(chatId).toBe("A");
    expect(messageId).toBe(42);
    expect(text).toBe("updated card");
    const options = other as {
      parse_mode?: string;
      link_preview_options?: { is_disabled: boolean };
      reply_markup?: {
        inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
      };
    };
    // Market-card edits keep HTML parse mode and suppress link previews.
    expect(options.parse_mode).toBe("HTML");
    expect(options.link_preview_options).toEqual({ is_disabled: true });
    const markup = options.reply_markup;
    expect(markup).toBeDefined();
    expect(markup!.inline_keyboard[0]![0]).toEqual({
      text: "YES $1",
      callback_data: "b:WGN-AB12:yu1",
    });
  });
});

// ---------------------------------------------------------------------------
// M2 — listener startup must never hang on a dead socket
// ---------------------------------------------------------------------------

describe("HeliusMarketListener — bounded startup (M2)", () => {
  const delay = (ms: number) =>
    new Promise<void>((resolve) => setTimeout(resolve, ms));

  test("start resolves when wsFactory throws", async () => {
    const listener = new HeliusMarketListener({
      wsUrl: "wss://fake.invalid",
      activeMarketPdas: [],
      connectTimeoutMs: 25,
      wsFactory: () => {
        throw new Error("simulated connect failure");
      },
    });

    const outcome = await Promise.race([
      listener.start().then(() => "resolved"),
      delay(500).then(() => "hang"),
    ]);
    expect(outcome).toBe("resolved");
    await listener.stop();
  });

  test("start resolves when the socket closes before open", async () => {
    const socket = new FakeSocket("ws://fake");
    const listener = new HeliusMarketListener({
      wsUrl: "wss://fake.invalid",
      activeMarketPdas: [],
      connectTimeoutMs: 5_000,
      wsFactory: () => socket as never,
    });

    const startPromise = listener.start();
    socket.close();

    const outcome = await Promise.race([
      startPromise.then(() => "resolved"),
      delay(500).then(() => "hang"),
    ]);
    expect(outcome).toBe("resolved");
    await listener.stop();
  });
});

// ---------------------------------------------------------------------------
// M3 — broadcaster timer tick swallows a rejecting loadTargets()
// ---------------------------------------------------------------------------

describe("CardBroadcaster — tick error containment (M3)", () => {
  test("rejecting loadTargets does not surface as an unhandled rejection", async () => {
    const warnings: string[] = [];
    let unhandled: unknown = null;
    const onUnhandled = (reason: unknown) => {
      unhandled = reason;
    };
    process.on("unhandledRejection", onUnhandled);

    const broadcaster = new CardBroadcaster({
      loadTargets: async () => {
        throw new Error("simulated DB outage");
      },
      renderCard: () => "",
      editCard: async () => undefined,
      markRendered: async () => undefined,
      markGone: async () => undefined,
      markDirty: async () => undefined,
      tickIntervalMs: 10,
      logger: {
        warn: (...args: unknown[]) => warnings.push(args.map(String).join(" ")),
      },
    });

    try {
      broadcaster.start();
      await new Promise<void>((resolve) => setTimeout(resolve, 80));
    } finally {
      broadcaster.stop();
      process.off("unhandledRejection", onUnhandled);
    }

    expect(unhandled).toBeNull();
    expect(warnings.length).toBeGreaterThanOrEqual(1);
  });
});

// ---------------------------------------------------------------------------
// Fix 3 — WS freshness (connected + heartbeat + post-reconnect hydration)
// ---------------------------------------------------------------------------

describe("HeliusMarketListener — isMarketFresh heartbeat/sync gating (Fix 3)", () => {
  const delay = (ms: number) =>
    new Promise<void>((resolve) => setTimeout(resolve, ms));

  test("false on silent zombie, true only with fresh heartbeat + hydration, false after close", async () => {
    const time = { value: 1_000_000 };
    const socket = new FakeSocket("ws://fake");
    const listener = new HeliusMarketListener({
      wsUrl: "wss://fake.invalid",
      activeMarketPdas: [MARKET_PDA],
      now: () => time.value,
      heartbeatStaleMs: 100,
      wsFactory: () => socket as never,
      fetchAccountData: async () => null,
    });

    const startPromise = listener.start();
    socket.open();
    await startPromise;

    // Connected but no heartbeat yet => zombie => not fresh.
    expect(socket.sent.some((m) => m.includes("slotSubscribe"))).toBe(true);
    expect(listener.isMarketFresh(MARKET_PDA)).toBe(false);

    // Hydrated but still no heartbeat => not fresh.
    listener.markMarketHydrated(MARKET_PDA);
    expect(listener.isMarketFresh(MARKET_PDA)).toBe(false);

    // Any valid WS message refreshes the heartbeat.
    socket.message({ jsonrpc: "2.0", method: "slotNotification", params: {} });
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
    expect(listener.isMarketFresh(MARKET_PDA)).toBe(true);

    // Heartbeat ages past the configured threshold => stale zombie.
    time.value += 101;
    expect(listener.isMarketFresh(MARKET_PDA)).toBe(false);
    time.value -= 101;

    // Close clears connected/hydration/heartbeat.
    socket.close();
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
    expect(listener.isMarketFresh(MARKET_PDA)).toBe(false);

    await listener.stop();
  });

  test("slotUnsubscribe is sent on stop()", async () => {
    const socket = new FakeSocket("ws://fake");
    const listener = new HeliusMarketListener({
      wsUrl: "wss://fake.invalid",
      activeMarketPdas: [MARKET_PDA],
      now: () => 1_000_000,
      wsFactory: () => socket as never,
      fetchAccountData: async () => null,
    });
    const startPromise = listener.start();
    socket.open();
    await startPromise;

    await listener.stop();
    expect(socket.sent.some((m) => m.includes("slotUnsubscribe"))).toBe(true);
    expect(socket.closed).toBe(true);
  });

  test("false after reconnect until post-reconnect hydration completes", async () => {
    const socket1 = new FakeSocket("ws://1");
    const socket2 = new FakeSocket("ws://2");
    const sockets = [socket1, socket2];
    const listener = new HeliusMarketListener({
      wsUrl: "wss://fake.invalid",
      activeMarketPdas: [MARKET_PDA],
      now: () => 1_000_000,
      heartbeatStaleMs: 1_000,
      reconnectBaseMs: 1,
      reconnectMaxMs: 1,
      wsFactory: () => sockets.shift() as never,
      fetchAccountData: async () => null,
    });

    const startPromise = listener.start();
    socket1.open();
    await startPromise;
    listener.markMarketHydrated(MARKET_PDA);
    socket1.message({ jsonrpc: "2.0", method: "slotNotification", params: {} });
    await delay(10);
    expect(listener.isMarketFresh(MARKET_PDA)).toBe(true);

    socket1.close();
    expect(listener.isMarketFresh(MARKET_PDA)).toBe(false);

    // Wait for the reconnect to create socket2, then open it.
    await delay(400);
    socket2.open();
    await delay(10);
    expect(listener.isMarketFresh(MARKET_PDA)).toBe(false);

    // Heartbeat alone is insufficient without post-reconnect hydration.
    socket2.message({ jsonrpc: "2.0", method: "slotNotification", params: {} });
    await delay(10);
    expect(listener.isMarketFresh(MARKET_PDA)).toBe(false);

    listener.markMarketHydrated(MARKET_PDA);
    expect(listener.isMarketFresh(MARKET_PDA)).toBe(true);

    await listener.stop();
    expect(socket2.sent.some((m) => m.includes("slotUnsubscribe"))).toBe(true);
  });
});
