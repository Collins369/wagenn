/**
 * Phase 3 — Pyth Hermes v2 auto-resolver (`src/workers/pythResolver.ts`).
 *
 * Independently re-asserts:
 *   - Pure integer `bigint` `(price, expo) → e6` normalization (no float drift)
 *     across negative (`-8`, `-6`), zero (`0`) and positive (`+2`) exponents.
 *   - Exact `ABOVE` (GTE) / `BELOW` (LT) tie boundaries and `price <= 0` refusal.
 *   - Staleness / missing-snapshot / missing-definition / confidence refusal.
 *   - `PYTH_RESOLVER_ENABLED=false` & `AUTHORITY_OPS_ENABLED=false` fail-closed.
 *   - Idempotent skip when already resolved on-chain.
 *   - Atomic Postgres `RESOLVED` + `winningSide` + `resolutionProofUrl` +
 *     `group_syndications.is_dirty = true` fan-out using a deterministic fake
 *     `PriceOracleProvider` (zero live API calls, `$0`).
 *   - `PYTH_API_KEY` never appears in the proof URL, persisted row values,
 *     rendered card text, or logger output (success AND error paths).
 *
 * No network, no `.env`, no DB. Strictly `$0`.
 */
import { describe, expect, test } from "bun:test";

import { loadConfig } from "../src/config";
import { groupSyndications, markets } from "../src/db/schema";
import { renderDiscordMarketCard } from "../src/bots/cardRenderer";
import {
  PythResolver,
  PYTH_MAX_CONF_ABS_USD_E6,
  PYTH_MAX_CONF_BPS,
  PYTH_MAX_PUBLISH_LAG_SECS,
  PYTH_PUBLIC_PROOF_BASE,
  assertNoApiKeyInUrl,
  buildHermesProofUrl,
  buildResolutionProofUrl,
  comparePythToStrikeE6,
  evaluatePriceCondition,
  isConfidenceBreached,
  normalizePythFeedId,
  pythPriceToUsdE6,
  redactApiKey,
  type PythPriceSnapshot,
  type PriceOracleProvider,
} from "../src/workers/pythResolver";

// ---------------------------------------------------------------------------
// Fixtures / helpers
// ---------------------------------------------------------------------------

const SENTINEL_API_KEY = "SENTINEL_PYTH_API_KEY_9f3c2b1a7d4e";
const SOL_FEED_ID =
  "0xef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d";

const MINIMAL_ENV = {
  DATABASE_URL: "postgresql://user:pass@localhost:5432/wagenn",
  HELIUS_RPC_URL: "https://mainnet.helius-rpc.com/?api_key=test-key",
  HELIUS_WS_URL: "wss://mainnet.helius-rpc.com/?api_key=test-key",
} as const;

function withEnv(overrides: Record<string, string | undefined> = {}) {
  return { ...MINIMAL_ENV, ...overrides };
}

/** Both resolver flags ON (needed to reach `tryResolve`). */
function resolverEnabledConfig(overrides: Record<string, string | undefined> = {}) {
  return loadConfig(
    withEnv({
      PYTH_RESOLVER_ENABLED: "true",
      AUTHORITY_OPS_ENABLED: "true",
      PYTH_API_KEY: SENTINEL_API_KEY,
      FEE_ROUTER_PRIVATE_KEY: "dummy-fee-router-private",
      FEE_ROUTER_PUBKEY: "dummy-fee-router-pubkey",
      ...overrides,
    }),
  );
}

interface UpdateRecord {
  table: unknown;
  values: Record<string, unknown>;
}

/** Minimal Drizzle-like fake capturing every `update().set()` payload. */
function makeFakeDb(selectRows: unknown[]) {
  const updates: UpdateRecord[] = [];
  const db: Record<string, unknown> = {};

  db.select = () => {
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
    ) => Promise.resolve(selectRows).then(onFulfilled, onRejected);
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

function fixedOracle(
  snapshot: PythPriceSnapshot | null | Error,
): PriceOracleProvider {
  return {
    async getPriceAtTimestamp() {
      if (snapshot instanceof Error) throw snapshot;
      return snapshot;
    },
  };
}

function candidate(overrides: Record<string, unknown> = {}) {
  return {
    marketPda: "MarketPda1111111111111111111111111111111111",
    shortCode: "WGN-PY01",
    pythFeedId: SOL_FEED_ID,
    priceOperator: "ABOVE" as const,
    strikePriceE6: 190_000_000n, // $190.00
    expiryTs: 1_800_000_000n,
    ...overrides,
  };
}

interface ResolverHarness {
  resolver: PythResolver;
  updates: UpdateRecord[];
  logs: string[];
  resolvedEvents: Array<Record<string, unknown>>;
  resolveCalls: unknown[];
}

function makeResolver(options: {
  rows?: unknown[];
  config?: ReturnType<typeof resolverEnabledConfig>;
  snapshot?: PythPriceSnapshot | null | Error;
  onChain?: "YES" | "NO" | null;
  resolveMarket?: (params: unknown) => Promise<{ signature: string | null }>;
  now?: number;
}): ResolverHarness {
  const { db, updates } = makeFakeDb(options.rows ?? [candidate()]);
  const logs: string[] = [];
  const push = (...args: unknown[]) =>
    logs.push(
      args
        .map((arg) =>
          typeof arg === "string" ? arg : JSON.stringify(arg) ?? String(arg),
        )
        .join(" "),
    );
  const logger = { debug: push, info: push, warn: push, error: push };
  const resolvedEvents: Array<Record<string, unknown>> = [];
  const resolveCalls: unknown[] = [];
  const resolveMarket = async (params: unknown) => {
    resolveCalls.push(params);
    return options.resolveMarket
      ? options.resolveMarket(params)
      : { signature: "SigDefault111111111111111111111111111111111111111" };
  };

  const resolver = new PythResolver({
    db,
    config: options.config ?? resolverEnabledConfig(),
    connection: {} as never,
    oracle: fixedOracle(options.snapshot ?? null),
    now: () => options.now ?? 1_800_000_060_000,
    logger,
    onMarketResolved: (event) => {
      resolvedEvents.push(event as unknown as Record<string, unknown>);
    },
    fetchOnChainWinningSide: async () => options.onChain ?? null,
    resolveMarket: resolveMarket as never,
  });

  return { resolver, updates, logs, resolvedEvents, resolveCalls };
}

function marketUpdates(updates: UpdateRecord[]) {
  return updates.filter((u) => u.table === markets).map((u) => u.values);
}
function syndicationUpdates(updates: UpdateRecord[]) {
  return updates.filter((u) => u.table === groupSyndications).map((u) => u.values);
}

// A valid `$200.00` snapshot (expo -8) whose publish time equals expiry.
function validSnapshot(overrides: Partial<PythPriceSnapshot> = {}): PythPriceSnapshot {
  return {
    feedId: SOL_FEED_ID,
    price: 20_000_000_000n, // 200.00000000 USD @ expo -8
    conf: 1_000_000n, // 0.01 USD
    expo: -8,
    publishTime: 1_800_000_000,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Pure integer math
// ---------------------------------------------------------------------------

describe("pythPriceToUsdE6 — pure bigint normalization", () => {
  test("negative exponent -8 scales by 10^-2 into e6", () => {
    expect(pythPriceToUsdE6(12_345_678_900n, -8)).toBe(123_456_789n);
    expect(pythPriceToUsdE6(123n, -8)).toBe(1n); // integer floor toward zero
  });

  test("negative exponent -6 is an identity into e6", () => {
    expect(pythPriceToUsdE6(150_000_000n, -6)).toBe(150_000_000n);
  });

  test("zero exponent scales by 10^6", () => {
    expect(pythPriceToUsdE6(1_500n, 0)).toBe(1_500_000_000n);
    expect(pythPriceToUsdE6(0n, 0)).toBe(0n);
  });

  test("positive exponent +2 scales by 10^8", () => {
    expect(pythPriceToUsdE6(12_345n, 2)).toBe(1_234_500_000_000n);
  });

  test("zero float drift — metamorphic integer identities hold", () => {
    const price = 987_654_321_012_300n; // divisible by 100 → exact at expo -8
    expect(pythPriceToUsdE6(price, -8) * 100n).toBe(price);
    expect(pythPriceToUsdE6(price, -6)).toBe(price);
    expect(pythPriceToUsdE6(price, 0)).toBe(price * 1_000_000n);
    for (const expo of [-8, -6, 0, 2]) {
      expect(typeof pythPriceToUsdE6(price, expo)).toBe("bigint");
    }
  });
});

describe("comparePythToStrikeE6 — exact cross-multiplied comparison", () => {
  test("tie at strike returns 0 (expo -8)", () => {
    // 50.00000000 USD == $50 strike.
    expect(comparePythToStrikeE6(5_000_000_000n, -8, 50_000_000n)).toBe(0);
  });

  test("above/below at strike (expo -8)", () => {
    expect(comparePythToStrikeE6(5_000_000_100n, -8, 50_000_000n)).toBe(1);
    expect(comparePythToStrikeE6(4_999_999_900n, -8, 50_000_000n)).toBe(-1);
  });

  test("does NOT truncate sub-e6 drift into a false tie", () => {
    // price/100 truncates to 50_000_000 (a tie) but the exact value is above.
    expect(pythPriceToUsdE6(5_000_000_050n, -8)).toBe(50_000_000n);
    expect(comparePythToStrikeE6(5_000_000_050n, -8, 50_000_000n)).toBe(1);
  });

  test("positive and zero exponents compare exactly", () => {
    // expo 0: price 200 dollars vs strike $199.
    expect(comparePythToStrikeE6(200n, 0, 199_000_000n)).toBe(1);
    // expo +2: 12345*10^2 USD.
    expect(comparePythToStrikeE6(12_345n, 2, 1_234_500_000_000n)).toBe(0);
  });
});

describe("evaluatePriceCondition — ABOVE (>=) / BELOW (<)", () => {
  test("ABOVE uses GTE — exact tie is YES", () => {
    // $50.00 price == 5_000_000_000 raw @ expo -8; strike $50 == 50_000_000 e6.
    expect(evaluatePriceCondition(5_000_000_000n, -8, "ABOVE", 50_000_000n)).toBe("YES");
    expect(evaluatePriceCondition(5_100_000_000n, -8, "ABOVE", 50_000_000n)).toBe("YES");
    expect(evaluatePriceCondition(4_900_000_000n, -8, "ABOVE", 50_000_000n)).toBe("NO");
  });

  test("BELOW uses strict LT — exact tie is NO", () => {
    expect(evaluatePriceCondition(5_000_000_000n, -8, "BELOW", 50_000_000n)).toBe("NO");
    expect(evaluatePriceCondition(4_900_000_000n, -8, "BELOW", 50_000_000n)).toBe("YES");
    expect(evaluatePriceCondition(5_100_000_000n, -8, "BELOW", 50_000_000n)).toBe("NO");
  });

  test("rejects a non-positive price (0 and negative)", () => {
    expect(() => evaluatePriceCondition(0n, -8, "ABOVE", 1_000_000n)).toThrow();
    expect(() => evaluatePriceCondition(-5n, -8, "ABOVE", 1_000_000n)).toThrow();
  });
});

describe("isConfidenceBreached — relative > 5% or absolute > $5", () => {
  test("zero confidence is never breached", () => {
    expect(isConfidenceBreached(1_000_000_000n, 0n, -8)).toBe(false);
  });

  test("relative threshold is strict > 5% (500 bps)", () => {
    // $1.00 price. 5% == 50_000 e6 == 5_000_000 raw @ -8.
    expect(isConfidenceBreached(100_000_000n, 5_000_000n, -8)).toBe(false);
    // 5.1% ($0.051 == 5_100_000 raw) breaches the strict > 5% ceiling.
    expect(isConfidenceBreached(100_000_000n, 5_100_000n, -8)).toBe(true);
  });

  test("absolute ceiling is $5.00", () => {
    // $10.00 price, $6.00 conf → absolute breach.
    expect(isConfidenceBreached(1_000_000_000n, 600_000_000n, -8)).toBe(true);
    expect(PYTH_MAX_CONF_ABS_USD_E6).toBe(5_000_000n);
    expect(PYTH_MAX_CONF_BPS).toBe(500n);
  });
});

// ---------------------------------------------------------------------------
// URL normalization + zero-leak helpers
// ---------------------------------------------------------------------------

describe("proof URL construction never embeds the API key", () => {
  test("normalizePythFeedId is lowercase 0x form", () => {
    expect(normalizePythFeedId("0xABCD")).toBe("0xabcd");
    expect(normalizePythFeedId("  abcd ")).toBe("0xabcd");
    expect(normalizePythFeedId("feed")).toBe("0xfeed");
  });

  test("buildHermesProofUrl uses the fixed public base and normalized id", () => {
    const url = buildHermesProofUrl(SOL_FEED_ID, 1_800_000_000);
    expect(url.startsWith(PYTH_PUBLIC_PROOF_BASE)).toBe(true);
    expect(url).toContain("/v2/updates/price/1800000000");
    expect(url).toContain(encodeURIComponent(normalizePythFeedId(SOL_FEED_ID)));
  });

  test("buildResolutionProofUrl prefers Solscan tx, else key-free Hermes", () => {
    expect(buildResolutionProofUrl(SOL_FEED_ID, 1_800_000_000, "TxSig123")).toBe(
      "https://solscan.io/tx/TxSig123",
    );
    const fallback = buildResolutionProofUrl(SOL_FEED_ID, 1_800_000_000, null);
    expect(fallback).toBe(buildHermesProofUrl(SOL_FEED_ID, 1_800_000_000));
    expect(fallback).not.toContain(SENTINEL_API_KEY);
  });

  test("redactApiKey removes every occurrence", () => {
    const message = `bad ${SENTINEL_API_KEY} and ${SENTINEL_API_KEY}`;
    const redacted = redactApiKey(message, SENTINEL_API_KEY);
    expect(redacted).not.toContain(SENTINEL_API_KEY);
    expect(redacted).toContain("[REDACTED]");
    expect(redactApiKey("no key here", undefined)).toBe("no key here");
  });

  test("assertNoApiKeyInUrl throws when the key is present, passes otherwise", () => {
    expect(() =>
      assertNoApiKeyInUrl(`https://x.test/?key=${SENTINEL_API_KEY}`, SENTINEL_API_KEY),
    ).toThrow();
    expect(() =>
      assertNoApiKeyInUrl("https://x.test/clean", SENTINEL_API_KEY),
    ).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// Fail-closed flags
// ---------------------------------------------------------------------------

describe("PythResolver — fail-closed unless BOTH flags are enabled", () => {
  test("PYTH_RESOLVER_ENABLED=false yields a no-op pass", async () => {
    const { resolver, updates, resolveCalls } = makeResolver({
      config: loadConfig(withEnv({ PYTH_RESOLVER_ENABLED: "false" })),
      snapshot: validSnapshot(),
    });
    expect(resolver.isEnabled()).toBe(false);
    const result = await resolver.pollOnce();
    expect(result).toEqual({ checked: 0, resolved: 0, skipped: 0, failed: 0 });
    expect(updates).toEqual([]);
    expect(resolveCalls).toEqual([]);
  });

  test("AUTHORITY_OPS_ENABLED=false yields a no-op pass", async () => {
    const { resolver, updates, resolveCalls } = makeResolver({
      config: loadConfig(
        withEnv({ PYTH_RESOLVER_ENABLED: "true", PYTH_API_KEY: SENTINEL_API_KEY }),
      ),
      snapshot: validSnapshot(),
    });
    expect(resolver.isEnabled()).toBe(false);
    const result = await resolver.pollOnce();
    expect(result.checked).toBe(0);
    expect(updates).toEqual([]);
    expect(resolveCalls).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Refusal guards
// ---------------------------------------------------------------------------

describe("PythResolver — refuses on missing/incomplete/stale/wide data", () => {
  test("missing feed id / operator / strike is skipped", async () => {
    for (const overrides of [
      { pythFeedId: null },
      { priceOperator: null },
      { strikePriceE6: null },
    ]) {
      const { resolver, updates, resolveCalls } = makeResolver({
        rows: [candidate(overrides)],
        snapshot: validSnapshot(),
      });
      const result = await resolver.pollOnce();
      expect(result.skipped).toBe(1);
      expect(result.resolved).toBe(0);
      expect(updates).toEqual([]);
      expect(resolveCalls).toEqual([]);
    }
  });

  test("missing snapshot (null) is skipped", async () => {
    const { resolver, updates, resolveCalls } = makeResolver({
      snapshot: null,
    });
    const result = await resolver.pollOnce();
    expect(result.skipped).toBe(1);
    expect(updates).toEqual([]);
    expect(resolveCalls).toEqual([]);
  });

  test("non-positive snapshot price is skipped", async () => {
    const { resolver, resolveCalls } = makeResolver({
      snapshot: validSnapshot({ price: 0n }),
    });
    const result = await resolver.pollOnce();
    expect(result.skipped).toBe(1);
    expect(resolveCalls).toEqual([]);
  });

  test("stale snapshot (expiry - publishTime > 60s) is skipped", async () => {
    const expiry = 1_800_000_000n;
    const { resolver, updates, resolveCalls } = makeResolver({
      rows: [candidate({ expiryTs: expiry })],
      snapshot: validSnapshot({
        publishTime: Number(expiry - PYTH_MAX_PUBLISH_LAG_SECS - 1n),
      }),
    });
    const result = await resolver.pollOnce();
    expect(result.skipped).toBe(1);
    expect(updates).toEqual([]);
    expect(resolveCalls).toEqual([]);
  });

  test("exactly-at-lag boundary (== 60s) is NOT stale", async () => {
    const expiry = 1_800_000_000n;
    const { resolver, resolveCalls } = makeResolver({
      rows: [candidate({ expiryTs: expiry })],
      snapshot: validSnapshot({
        publishTime: Number(expiry - PYTH_MAX_PUBLISH_LAG_SECS),
      }),
    });
    const result = await resolver.pollOnce();
    expect(result.resolved).toBe(1);
    expect(resolveCalls.length).toBe(1);
  });

  test("confidence-interval breach is skipped", async () => {
    const { resolver, updates, resolveCalls } = makeResolver({
      snapshot: validSnapshot({ conf: 600_000_000n }), // $6.00 conf on $200 (absolute breach)
    });
    const result = await resolver.pollOnce();
    expect(result.skipped).toBe(1);
    expect(updates).toEqual([]);
    expect(resolveCalls).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Idempotency + success reconcile
// ---------------------------------------------------------------------------

describe("PythResolver — idempotent on-chain skip", () => {
  test("already resolved on-chain reconciles and does NOT call resolveMarket", async () => {
    const { resolver, updates, resolveCalls } = makeResolver({
      onChain: "YES",
      snapshot: validSnapshot(),
    });
    const result = await resolver.pollOnce();
    expect(result.skipped).toBe(1);
    expect(result.resolved).toBe(0);
    expect(resolveCalls).toEqual([]);
    const mkt = marketUpdates(updates);
    expect(mkt.some((v) => v.status === "RESOLVED" && v.winningSide === "YES")).toBe(
      true,
    );
  });
});

describe("PythResolver — success path persists atomically + fans out", () => {
  test("resolves ABOVE: RESOLVED + winningSide + Solscan proof + isDirty", async () => {
    const { resolver, updates, resolvedEvents, resolveCalls } = makeResolver({
      snapshot: validSnapshot(), // $200 above $190 strike
      resolveMarket: async () => ({ signature: "TxSigProof123" }),
    });
    const result = await resolver.pollOnce();
    expect(result.resolved).toBe(1);
    expect(resolveCalls.length).toBe(1);

    const mkt = marketUpdates(updates);
    expect(mkt.length).toBe(1);
    expect(mkt[0]!.status).toBe("RESOLVED");
    expect(mkt[0]!.winningSide).toBe("YES");
    expect(mkt[0]!.resolutionProofUrl).toBe("https://solscan.io/tx/TxSigProof123");
    expect(mkt[0]!.updatedAt).toBeInstanceOf(Date);

    const syn = syndicationUpdates(updates);
    expect(syn.length).toBe(1);
    expect(syn[0]!.isDirty).toBe(true);
    expect(syn[0]!.lastActivityAt).toBeInstanceOf(Date);

    expect(resolvedEvents.length).toBe(1);
    expect(resolvedEvents[0]).toMatchObject({
      marketPda: candidate().marketPda,
      shortCode: "WGN-PY01",
      winningSide: "YES",
      signature: "TxSigProof123",
    });
  });

  test("resolves BELOW as NO when price is under strike", async () => {
    const { resolver, updates } = makeResolver({
      rows: [candidate({ priceOperator: "BELOW", strikePriceE6: 190_000_000n })],
      snapshot: validSnapshot(), // $200 is NOT below $190 → NO
      resolveMarket: async () => ({ signature: "TxBelow" }),
    });
    const result = await resolver.pollOnce();
    expect(result.resolved).toBe(1);
    expect(marketUpdates(updates)[0]!.winningSide).toBe("NO");
  });

  test("a throwing winner-alert hook never undoes the resolution", async () => {
    const { db, updates } = makeFakeDb([candidate()]);
    const resolver = new PythResolver({
      db,
      config: resolverEnabledConfig(),
      connection: {} as never,
      oracle: fixedOracle(validSnapshot()),
      now: () => 1_800_000_060_000,
      logger: { info: () => {}, warn: () => {}, debug: () => {}, error: () => {} },
      onMarketResolved: () => {
        throw new Error("alert transport down");
      },
      fetchOnChainWinningSide: async () => null,
      resolveMarket: async () => ({ signature: "TxOk" }),
    });
    const result = await resolver.pollOnce();
    expect(result.resolved).toBe(1);
    expect(marketUpdates(updates)[0]!.status).toBe("RESOLVED");
  });
});

// ---------------------------------------------------------------------------
// DEFECT PROBE — Check B (dry-run DB mutation guard)
// ---------------------------------------------------------------------------

describe("PythResolver — dry-run DB mutation guard (Check B)", () => {
  test("simulation (signature=null) must NOT persist status=RESOLVED", async () => {
    // When `sendAuthorityTransaction` simulates only (LIVE_TRADING_ENABLED=false
    // / dryRunOnly), it returns `signature: null` and NOTHING landed on-chain.
    // The DB must therefore never be flipped to RESOLVED. This test FAILS on
    // the current implementation, which reconciles unconditionally — the
    // defect Neon must route to build-worker.
    const { resolver, updates } = makeResolver({
      snapshot: validSnapshot(),
      resolveMarket: async () => ({ signature: null }),
    });
    const result = await resolver.pollOnce();
    expect(result.resolved).toBe(1); // simulated
    const mkt = marketUpdates(updates);
    const persistedResolved = mkt.some((v) => v.status === "RESOLVED");
    expect(persistedResolved).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Zero-leak: PYTH_API_KEY never persists or logs
// ---------------------------------------------------------------------------

describe("PythResolver — PYTH_API_KEY zero-leak (logger spy)", () => {
  test("success path: key absent from proof URL, persisted rows, cards, logs", async () => {
    const { resolver, updates, logs, resolvedEvents } = makeResolver({
      snapshot: validSnapshot(),
      resolveMarket: async () => ({ signature: "TxNoLeak" }),
    });
    await resolver.pollOnce();

    const persisted = JSON.stringify(marketUpdates(updates));
    expect(persisted).not.toContain(SENTINEL_API_KEY);
    for (const values of marketUpdates(updates)) {
      expect(String(values.resolutionProofUrl ?? "")).not.toContain(
        SENTINEL_API_KEY,
      );
    }

    // Rendered card text never embeds the oracle key.
    const card = renderDiscordMarketCard({
      shortCode: "WGN-PY01",
      question: "Will SOL close above $190?",
      status: "RESOLVED",
      yesPriceBps: 6_500,
      poolUsdcE6: 6_000_000n,
      volumeUsdcE6: 4_000_000n,
      uniqueTraders: 3,
      chatCount: 2,
      expiryTs: 1_800_000_000n,
      resolver: { kind: "AUTO" },
      winningSide: "YES",
    });
    expect(card.embed.description).not.toContain(SENTINEL_API_KEY);

    expect(logs.join("\n")).not.toContain(SENTINEL_API_KEY);
    expect(JSON.stringify(resolvedEvents)).not.toContain(SENTINEL_API_KEY);
  });

  test("error path: key is redacted from logs, never surfaced", async () => {
    const { resolver, logs } = makeResolver({
      snapshot: new Error(`Hermes rejected key ${SENTINEL_API_KEY} (401)`),
    });
    const result = await resolver.pollOnce();
    expect(result.failed).toBe(1);
    const joined = logs.join("\n");
    expect(joined).not.toContain(SENTINEL_API_KEY);
    expect(joined).toContain("[REDACTED]");
  });
});
