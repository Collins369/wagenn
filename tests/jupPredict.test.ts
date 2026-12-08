/**
 * Phase 8 — Jupiter Prediction adapter (`src/core/jupPredict.ts`).
 *
 * Strictly offline: fake `fetch`, fake DB, fake RPC connection. No network, no
 * `.env`, no signing/broadcast to a real chain.
 */
import { describe, expect, test } from "bun:test";
import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";

import { loadConfig, MAINNET_USDC_MINT } from "../src/config";
import {
  JUP_PREDICT_MIN_ORDER_USDC_E6,
  JupPredictError,
  __resetJupPredictCacheForTests,
  createJupPredictClient,
  createJupPredictService,
  isBisonfiProviderOrId,
  parseMicroUsd,
  mapEvent,
  stripBisonfiEvent,
  signAndSubmitJupTx,
  type BuildBuyOrderParams,
  type JupPredictFetch,
  type JupPredictOrderBuild,
} from "../src/core/jupPredict";
import type { Database } from "../src/db";
import { encryptSecretKey, parseKekHex } from "../src/wallet/crypto";
import { assertValidTransactionSignatures } from "../src/wallet/manager";

const ROOT = "/home/xion/wagenn";
const SENTINEL_KEY = "SENTINEL_JUP_PREDICT_KEY_9f3a";
const KEK_HEX = "a".repeat(64);

const BASE_ENV = {
  DATABASE_URL: "postgresql://user:pass@localhost:5432/wagenn",
  HELIUS_RPC_URL: "https://mainnet.helius-rpc.com/?api_key=test-key",
  HELIUS_WS_URL: "wss://mainnet.helius-rpc.com/?api_key=test-key",
} as const;

function makeConfig(overrides: Record<string, string | undefined> = {}) {
  return loadConfig({
    ...BASE_ENV,
    JUPITER_API_KEY: SENTINEL_KEY,
    WAGENN_MASTER_KEK_HEX: KEK_HEX,
    JUP_PREDICT_ENABLED: "true",
    DEV_SAFETY_CAPS: "false",
    LIVE_TRADING_ENABLED: "true",
    RELAYER_PRIVATE_KEY: "dummy-relayer-key",
    FEE_ROUTER_PUBKEY: "dummy-fee-router",
    ...overrides,
  });
}

// ---------------------------------------------------------------------------
// Fake fetch harness
// ---------------------------------------------------------------------------

interface FetchCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}

interface FakeReply {
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
}

function makeFetch(
  handler: (call: FetchCall) => FakeReply | Promise<FakeReply>,
): { impl: JupPredictFetch; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const impl: JupPredictFetch = async (url, init) => {
    const call: FetchCall = {
      url,
      method: init?.method ?? "GET",
      headers: init?.headers ?? {},
      ...(init?.body !== undefined ? { body: init.body } : {}),
    };
    calls.push(call);
    const reply = await handler(call);
    const status = reply.status ?? 200;
    const text =
      typeof reply.body === "string"
        ? reply.body
        : JSON.stringify(reply.body ?? {});
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => text,
      headers: {
        get: (name: string) =>
          reply.headers?.[name.toLowerCase()] ??
          reply.headers?.[name] ??
          null,
      },
    };
  };
  return { impl, calls };
}

function makeClient(
  handler: (call: FetchCall) => FakeReply | Promise<FakeReply>,
  overrides: { now?: () => number; timeoutMs?: number } = {},
) {
  __resetJupPredictCacheForTests();
  const { impl, calls } = makeFetch(handler);
  const client = createJupPredictClient({
    apiKey: SENTINEL_KEY,
    fetchImpl: impl,
    ...(overrides.now ? { now: overrides.now } : {}),
    ...(overrides.timeoutMs ? { timeoutMs: overrides.timeoutMs } : {}),
  });
  return { client, calls };
}

function eventBody(eventId = "POLY-1") {
  // Mirrors the LIVE shape: the human title lives under `metadata.title` and
  // there is no top-level `title`/`question`/`name`.
  return {
    eventId,
    isActive: true,
    isLive: true,
    metadata: {
      title: "What price will Bitcoin hit in 2026?",
      slug: "what-price-will-bitcoin-hit-in-2026",
      eventId,
    },
    category: "crypto",
    volumeUsd: 1_250_000_000,
    markets: [
      {
        marketId: "POLY-1339768",
        provider: "polymarket",
        status: "open",
        title: "↓ 40,000",
        closeTime: "2026-12-31T00:00:00Z",
        outcomes: null,
        pricing: {
          buyYesPriceUsd: 411000,
          buyNoPriceUsd: 594000,
          sellYesPriceUsd: 410000,
          sellNoPriceUsd: 593000,
        },
      },
    ],
  };
}

function marketBody() {
  return {
    marketId: "POLY-1339768",
    provider: "polymarket",
    status: "open",
    title: "↓ 40,000",
    eventId: "POLY-89502",
    closeTime: "2026-12-31T00:00:00Z",
    pricing: {
      buyYesPriceUsd: 411000,
      buyNoPriceUsd: 594000,
      sellYesPriceUsd: 410000,
      sellNoPriceUsd: 593000,
    },
  };
}

function orderBody(overrides: Record<string, unknown> = {}) {
  return {
    transaction: "AQIDBA==",
    txMeta: { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1000 },
    requiredSigners: ["OwnerPubkey111111111111111111111111111111"],
    execution: { endpoint: "https://api.jup.ag/prediction/v1/execute", context: "ctx-1" },
    order: { orderPubkey: "OrderPubkey1111111111111111111111111111111", positionPubkey: "Pos111" },
    depositAmount: "5000000",
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Config gating
// ---------------------------------------------------------------------------

describe("config gating", () => {
  test("JUP_PREDICT_ENABLED requires API key + KEK with path-only errors", () => {
    let message = "";
    try {
      loadConfig({ ...BASE_ENV, JUP_PREDICT_ENABLED: "true" });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("JUPITER_API_KEY");
    expect(message).toContain("WAGENN_MASTER_KEK_HEX");
    expect(message).not.toContain(SENTINEL_KEY);
  });

  test("base URL defaults to the documented endpoint and rejects non-https", () => {
    expect(makeConfig().jupiterPredictBaseUrl).toBe(
      "https://api.jup.ag/prediction/v1",
    );
    expect(() =>
      makeConfig({ JUPITER_PREDICT_BASE_URL: "http://api.jup.ag/prediction/v1" }),
    ).toThrow();
  });
});

// ---------------------------------------------------------------------------
// parseMicroUsd
// ---------------------------------------------------------------------------

describe("parseMicroUsd", () => {
  test("accepts integers as bigint/string/number", () => {
    expect(parseMicroUsd(5_000_000n)).toBe(5_000_000n);
    expect(parseMicroUsd("411000")).toBe(411_000n);
    expect(parseMicroUsd(411000)).toBe(411_000n);
    expect(parseMicroUsd("0")).toBe(0n);
  });

  test("rejects floats, negatives, and garbage", () => {
    for (const bad of [411000.5, -1, "-1", "12.5", "abc", null, undefined, true, {}]) {
      expect(() => parseMicroUsd(bad)).toThrow(JupPredictError);
    }
  });
});

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

describe("discovery", () => {
  test("getTradingStatus maps trading_active and sends x-api-key", async () => {
    const { client, calls } = makeClient(() => ({ body: { trading_active: true } }));
    const status = await client.getTradingStatus();
    expect(status.tradingActive).toBe(true);
    expect(calls[0]!.url).toContain("/trading-status");
    expect(calls[0]!.headers["x-api-key"]).toBe(SENTINEL_KEY);
  });

  test("getTrendingEvents slices to limit and ignores provider limit", async () => {
    const events = Array.from({ length: 25 }, (_, index) =>
      eventBody(`POLY-${index}`),
    );
    const { client, calls } = makeClient(() => ({ body: { data: events } }));
    const result = await client.getTrendingEvents({ limit: 5 });
    expect(result.length).toBe(5);
    expect(result[0]!.markets[0]!.pricing.buyYesPriceUsdE6).toBe(411_000n);
    // F1 regression: the live title lives under `metadata.title`.
    expect(result[0]!.title).toBe("What price will Bitcoin hit in 2026?");
    expect(result[0]!.title).not.toBe(result[0]!.eventId);
    expect(calls[0]!.url).toContain("filter=trending");
    expect(calls[0]!.url).toContain("includeMarkets=true");
  });

  test("searchEvents sends query and slices", async () => {
    const events = Array.from({ length: 10 }, (_, index) =>
      eventBody(`POLY-S${index}`),
    );
    const { client, calls } = makeClient(() => ({ body: { data: events } }));
    const result = await client.searchEvents({
      query: "bitcoin up or down",
      provider: "kalshi",
      limit: 2,
    });
    expect(result.length).toBe(2);
    expect(result[0]!.title).toBe("What price will Bitcoin hit in 2026?");
    expect(result[0]!.title).not.toBe(result[0]!.eventId);
    expect(calls[0]!.url).toContain("/events/search");
    expect(calls[0]!.url).toContain("query=bitcoin");
    expect(calls[0]!.url).toContain("provider=kalshi");
  });

  test("getMarket maps pricing to bigint and tolerates outcomes:null", async () => {
    const { client } = makeClient(() => ({ body: marketBody() }));
    const market = await client.getMarket("POLY-1339768");
    expect(market.marketId).toBe("POLY-1339768");
    expect(market.status).toBe("open");
    expect(market.pricing.buyYesPriceUsdE6).toBe(411_000n);
    expect(market.pricing.sellNoPriceUsdE6).toBe(593_000n);
  });

  test("getEvent returns markets", async () => {
    const { client, calls } = makeClient(() => ({ body: eventBody("POLY-89502") }));
    const event = await client.getEvent("POLY-89502", { includeMarkets: true });
    expect(event.title).toContain("Bitcoin");
    expect(event.title).not.toBe("POLY-89502");
    expect(event.markets.length).toBe(1);
    expect(calls[0]!.url).toContain("/events/POLY-89502");
  });
});

// ---------------------------------------------------------------------------
// BisonFi provider filter
// ---------------------------------------------------------------------------

function bisonMarket(marketId = "BISON-200") {
  return {
    marketId,
    provider: "bisonfi",
    status: "open",
    title: "BisonFi market",
    closeTime: "2026-12-31T00:00:00Z",
    pricing: { buyYesPriceUsd: 500000, buyNoPriceUsd: 500000 },
  };
}

/** An event whose market list mixes one POLY market with one BisonFi market. */
function mixedEvent(eventId = "POLY-1") {
  const base = eventBody(eventId);
  return { ...base, markets: [...base.markets, bisonMarket()] };
}

describe("BisonFi filter", () => {
  test("isBisonfiProviderOrId matches provider and BISON- ids", () => {
    expect(isBisonfiProviderOrId({ provider: "bisonfi" })).toBe(true);
    expect(isBisonfiProviderOrId({ provider: "  BiSonFi " })).toBe(true);
    expect(isBisonfiProviderOrId({ eventId: "BISON-9" })).toBe(true);
    expect(isBisonfiProviderOrId({ eventId: " bison-9 " })).toBe(true);
    expect(isBisonfiProviderOrId({ marketId: "BISON-1" })).toBe(true);
    expect(isBisonfiProviderOrId({ provider: "polymarket", marketId: "POLY-1" })).toBe(false);
    expect(isBisonfiProviderOrId({})).toBe(false);
    expect(isBisonfiProviderOrId({ provider: null, eventId: null })).toBe(false);
  });

  test("stripBisonfiEvent drops bisonfi markets, omits emptied events", () => {
    const poly = mapEvent(eventBody("POLY-1"));
    expect(stripBisonfiEvent(poly)).toBe(poly);

    const mixed = stripBisonfiEvent(mapEvent(mixedEvent("POLY-1")))!;
    expect(mixed).not.toBeNull();
    expect(mixed.markets.map((m) => m.marketId)).toEqual(["POLY-1339768"]);

    const allBison = stripBisonfiEvent(
      mapEvent({ ...eventBody("POLY-2"), markets: [bisonMarket("BISON-3")] }),
    );
    expect(allBison).toBeNull();

    expect(
      stripBisonfiEvent(mapEvent({ ...eventBody("POLY-3"), provider: "bisonfi" })),
    ).toBeNull();
    expect(
      stripBisonfiEvent(mapEvent({ eventId: "BISON-9", title: "bison" })),
    ).toBeNull();

    // Non-bisonfi event with zero markets is preserved.
    const empty = stripBisonfiEvent(mapEvent({ eventId: "POLY-4", title: "empty" }))!;
    expect(empty).not.toBeNull();
    expect(empty.markets.length).toBe(0);
  });

  test("getTrendingEvents strips BisonFi markets and events", async () => {
    const mixed = mixedEvent("POLY-1");
    const allBisonEvent = {
      ...eventBody("POLY-2"),
      markets: [bisonMarket("BISON-3")],
    };
    const providerBison = { ...eventBody("POLY-3"), provider: "bisonfi" };
    const idBison = {
      eventId: "BISON-9",
      metadata: { title: "Bison event" },
      markets: [bisonMarket("BISON-10")],
    };
    const polyOnly = eventBody("POLY-4");
    const { client } = makeClient(() => ({
      body: { data: [mixed, allBisonEvent, providerBison, idBison, polyOnly] },
    }));
    const result = await client.getTrendingEvents({ limit: 10 });
    expect(result.map((event) => event.eventId)).toEqual(["POLY-1", "POLY-4"]);
    expect(result[0]!.markets.map((m) => m.marketId)).toEqual(["POLY-1339768"]);
    expect(result[1]!.markets.length).toBe(1);
  });

  test("searchEvents strips BisonFi markets and events", async () => {
    const mixed = mixedEvent("POLY-1");
    const allBisonEvent = {
      ...eventBody("POLY-2"),
      markets: [bisonMarket("BISON-3")],
    };
    const providerBison = { ...eventBody("POLY-3"), provider: "bisonfi" };
    const idBison = { eventId: "BISON-9", metadata: { title: "Bison event" } };
    const polyOnly = eventBody("POLY-4");
    const { client } = makeClient(() => ({
      body: { data: [mixed, allBisonEvent, providerBison, idBison, polyOnly] },
    }));
    const result = await client.searchEvents({ query: "btc", limit: 10 });
    expect(result.map((event) => event.eventId)).toEqual(["POLY-1", "POLY-4"]);
    expect(result[0]!.markets.map((m) => m.marketId)).toEqual(["POLY-1339768"]);
    expect(result[1]!.markets.length).toBe(1);
  });

  test("getMarket rejects BISON- ids before any fetch", async () => {
    const { client, calls } = makeClient(() => ({ body: marketBody() }));
    await expect(client.getMarket("BISON-1")).rejects.toMatchObject({
      code: "UNSUPPORTED_PROVIDER",
    });
    expect(calls.length).toBe(0);
  });

  test("getMarket rejects a bisonfi-provider body and never caches it", async () => {
    const { client, calls } = makeClient(() => ({
      body: { ...marketBody(), provider: "bisonfi" },
    }));
    await expect(client.getMarket("POLY-1339768")).rejects.toMatchObject({
      code: "UNSUPPORTED_PROVIDER",
    });
    await expect(client.getMarket("POLY-1339768")).rejects.toMatchObject({
      code: "UNSUPPORTED_PROVIDER",
    });
    expect(calls.length).toBe(2);
  });

  test("getEvent rejects BISON- ids before any fetch", async () => {
    const { client, calls } = makeClient(() => ({ body: eventBody("POLY-89502") }));
    await expect(client.getEvent("BISON-9")).rejects.toMatchObject({
      code: "UNSUPPORTED_PROVIDER",
    });
    expect(calls.length).toBe(0);
  });

  test("getEvent rejects an event whose markets are all BisonFi", async () => {
    const { client, calls } = makeClient(() => ({
      body: { ...eventBody("POLY-89502"), markets: [bisonMarket("BISON-3")] },
    }));
    await expect(client.getEvent("POLY-89502")).rejects.toMatchObject({
      code: "UNSUPPORTED_PROVIDER",
    });
    expect(calls.length).toBe(1);
  });

  test("getEvent returns only POLY markets and caches the stripped result", async () => {
    const { client, calls } = makeClient(() => ({ body: mixedEvent("POLY-89502") }));
    const first = await client.getEvent("POLY-89502");
    expect(first.markets.map((m) => m.marketId)).toEqual(["POLY-1339768"]);
    const second = await client.getEvent("POLY-89502");
    expect(second.markets.map((m) => m.marketId)).toEqual(["POLY-1339768"]);
    expect(calls.length).toBe(1);
  });

  test("buildBuyOrder rejects bisonfi provider or BISON- marketId with 0 /orders", async () => {
    const providerCase = makeClient(() => ({ body: orderBody() }));
    await expect(
      providerCase.client.buildBuyOrder(buyParams({ provider: "bisonfi" })),
    ).rejects.toMatchObject({ code: "UNSUPPORTED_PROVIDER" });
    expect(
      providerCase.calls.filter((call) => call.url.includes("/orders")).length,
    ).toBe(0);

    const marketCase = makeClient(() => ({ body: orderBody() }));
    await expect(
      marketCase.client.buildBuyOrder(
        buyParams({ market: { marketId: "BISON-1", status: "open" } }),
      ),
    ).rejects.toMatchObject({ code: "UNSUPPORTED_PROVIDER" });
    expect(
      marketCase.calls.filter((call) => call.url.includes("/orders")).length,
    ).toBe(0);
  });

  test("prepareBuyOrder inherits the bisonfi guard with 0 /orders", async () => {
    __resetJupPredictCacheForTests();
    const { impl, calls } = makeFetch(() => ({ body: orderBody() }));
    const service = createJupPredictService({
      config: makeConfig(),
      connection: {} as unknown as Connection,
      db: {} as unknown as Database,
      fetchImpl: impl,
    });
    await expect(
      service.prepareBuyOrder({
        ownerPubkey: "OwnerPubkey111111111111111111111111111111",
        market: { marketId: "POLY-1339768", status: "open" },
        provider: "bisonfi",
        isYes: true,
        depositUsdcE6: 5_000_000n,
        userMaxTxUsdcE6: 25_000_000n,
      }),
    ).rejects.toMatchObject({ code: "UNSUPPORTED_PROVIDER" });
    expect(calls.filter((call) => call.url.includes("/orders")).length).toBe(0);
  });

  test("normal POLY buy still posts exactly one /orders", async () => {
    const { client, calls } = makeClient(() => ({ body: orderBody() }));
    await client.buildBuyOrder(buyParams());
    expect(calls.filter((call) => call.url.includes("/orders")).length).toBe(1);
  });

  test("getPositions filters out bisonfi positions", async () => {
    const { client } = makeClient(() => ({
      body: {
        data: [
          { pubkey: "P1", marketId: "POLY-1", provider: "polymarket" },
          { pubkey: "P2", marketId: "POLY-2", provider: "bisonfi" },
          { pubkey: "P3", marketId: "BISON-3", provider: "polymarket" },
        ],
      },
    }));
    const positions = await client.getPositions("Owner111");
    expect(positions.map((p) => p.pubkey)).toEqual(["P1"]);
  });
});

// ---------------------------------------------------------------------------
// Event title mapping (F1 regression)
// ---------------------------------------------------------------------------

describe("event title mapping (F1)", () => {
  test("prefers metadata.title over a legacy top-level title", () => {
    const mapped = mapEvent({
      eventId: "POLY-1",
      title: "legacy top-level title",
      metadata: {
        title: "Metadata human title",
        slug: "metadata-human-title",
        eventId: "POLY-1",
      },
    });
    expect(mapped.title).toBe("Metadata human title");
  });

  test("maps the live shape (metadata.title, no top-level title)", () => {
    const mapped = mapEvent(eventBody("POLY-89502"));
    expect(mapped.title).toBe("What price will Bitcoin hit in 2026?");
    expect(mapped.title).not.toBe("POLY-89502");
  });

  test("still accepts a defensive top-level title when metadata is absent", () => {
    const mapped = mapEvent({
      eventId: "POLY-2",
      title: "Legacy top-level title",
    });
    expect(mapped.title).toBe("Legacy top-level title");
  });

  test("falls back to eventId only when no title exists anywhere", () => {
    const mapped = mapEvent({ eventId: "POLY-3" });
    expect(mapped.title).toBe("POLY-3");
  });
});

// ---------------------------------------------------------------------------
// Buy guards + order build
// ---------------------------------------------------------------------------

function buyParams(overrides: Record<string, unknown> = {}) {
  return {
    ownerPubkey: "OwnerPubkey111111111111111111111111111111",
    market: { marketId: "POLY-1339768", status: "open" },
    provider: "polymarket",
    isYes: true,
    depositUsdcE6: 5_000_000n,
    maxTxUsdcE6: 25_000_000n,
    devSafetyCaps: false,
    liveTradingEnabled: true,
    ...overrides,
  } as BuildBuyOrderParams;
}

describe("buildBuyOrder guards", () => {
  test("rejects a closed market before any network call", async () => {
    const { client, calls } = makeClient(() => ({ body: orderBody() }));
    await expect(
      client.buildBuyOrder(
        buyParams({ market: { marketId: "POLY-1", status: "closed" } }),
      ),
    ).rejects.toMatchObject({ code: "MARKET_NOT_OPEN" });
    expect(calls.length).toBe(0);
  });

  test("rejects Kalshi buys before any network call", async () => {
    const { client, calls } = makeClient(() => ({ body: orderBody() }));
    await expect(
      client.buildBuyOrder(buyParams({ provider: "kalshi" })),
    ).rejects.toMatchObject({ code: "KALSHI_BUYS_DISABLED" });
    expect(calls.length).toBe(0);
  });

  test("requires LIVE_TRADING_ENABLED", async () => {
    const { client, calls } = makeClient(() => ({ body: orderBody() }));
    await expect(
      client.buildBuyOrder(buyParams({ liveTradingEnabled: false })),
    ).rejects.toMatchObject({ code: "LIVE_TRADING_DISABLED" });
    expect(calls.length).toBe(0);
  });

  test("rejects amounts below the $5 minimum", async () => {
    const { client } = makeClient(() => ({ body: orderBody() }));
    await expect(
      client.buildBuyOrder(buyParams({ depositUsdcE6: JUP_PREDICT_MIN_ORDER_USDC_E6 - 1n })),
    ).rejects.toMatchObject({ code: "MIN_ORDER" });
  });

  test("Phase 12: Jupiter PREDICT stays at $5.00 ($3.00/$4.99 reject, $5.00 accepts)", async () => {
    expect(JUP_PREDICT_MIN_ORDER_USDC_E6).toBe(5_000_000n);
    const { client } = makeClient(() => ({ body: orderBody() }));
    for (const below of [3_000_000n, 4_990_000n]) {
      await expect(
        client.buildBuyOrder(buyParams({ depositUsdcE6: below })),
      ).rejects.toMatchObject({ code: "MIN_ORDER" });
    }
    await expect(
      client.buildBuyOrder(buyParams({ depositUsdcE6: 5_000_000n })),
    ).resolves.toBeDefined();
  });

  test("rejects amounts above the per-transaction cap", async () => {
    const { client } = makeClient(() => ({ body: orderBody() }));
    await expect(
      client.buildBuyOrder(buyParams({ depositUsdcE6: 30_000_000n })),
    ).rejects.toMatchObject({ code: "CAP_EXCEEDED" });
  });

  test("DEV_SAFETY_CAPS blocks the $5 minimum (never bypassed)", async () => {
    const { client, calls } = makeClient(() => ({ body: orderBody() }));
    try {
      await client.buildBuyOrder(buyParams({ devSafetyCaps: true }));
      throw new Error("expected guard");
    } catch (error) {
      expect(error).toBeInstanceOf(JupPredictError);
      expect((error as JupPredictError).code).toBe("CAP_EXCEEDED");
      expect((error as JupPredictError).message).toContain("DEV_SAFETY_CAPS");
    }
    expect(calls.length).toBe(0);
  });

  test("posts the exact /orders body with x-api-key", async () => {
    const { client, calls } = makeClient(() => ({ body: orderBody() }));
    const build = await client.buildBuyOrder(buyParams());
    expect(build.orderPubkey).toBe("OrderPubkey1111111111111111111111111111111");
    expect(build.execution?.context).toBe("ctx-1");
    expect(calls.length).toBe(1);
    const call = calls[0]!;
    expect(call.url).toContain("/orders");
    expect(call.method).toBe("POST");
    expect(call.headers["x-api-key"]).toBe(SENTINEL_KEY);
    expect(JSON.parse(call.body ?? "{}")).toEqual({
      ownerPubkey: "OwnerPubkey111111111111111111111111111111",
      marketId: "POLY-1339768",
      isYes: true,
      isBuy: true,
      depositAmount: "5000000",
      depositMint: MAINNET_USDC_MINT,
    });
  });

  test("transaction:null maps to NO_TRANSACTION", async () => {
    const { client } = makeClient(() => ({ body: orderBody({ transaction: null }) }));
    await expect(client.buildBuyOrder(buyParams())).rejects.toMatchObject({
      code: "NO_TRANSACTION",
    });
  });
});

// ---------------------------------------------------------------------------
// Positions / close / claim / order status
// ---------------------------------------------------------------------------

describe("positions, close, claim, status", () => {
  test("getPositions maps bigint fields and metadata", async () => {
    const { client, calls } = makeClient(() => ({
      body: {
        data: [
          {
            pubkey: "Pos111",
            ownerPubkey: "Owner111",
            marketId: "POLY-1",
            provider: "polymarket",
            isYes: true,
            contractsMicro: 12_000_000,
            totalCostUsd: 5_000_000,
            valueUsd: 6_100_000,
            sellPriceUsd: 6_000_000,
            claimed: false,
            claimable: true,
            eventMetadata: { title: "Bitcoin" },
            marketMetadata: { title: "↓ 40,000" },
          },
        ],
      },
    }));
    const positions = await client.getPositions("Owner111");
    expect(positions.length).toBe(1);
    expect(positions[0]!.contractsMicro).toBe(12_000_000n);
    expect(positions[0]!.valueUsdE6).toBe(6_100_000n);
    expect(positions[0]!.claimable).toBe(true);
    expect(positions[0]!.claimed).toBe(false);
    expect(positions[0]!.marketMetadata).toBeDefined();
    expect(calls[0]!.url).toContain("ownerPubkey=Owner111");
  });

  test("buildClosePosition issues DELETE with ownerPubkey", async () => {
    const { client, calls } = makeClient(() => ({ body: orderBody({ execution: null }) }));
    const build = await client.buildClosePosition({
      position: { positionPubkey: "Pos111" },
      ownerPubkey: "Owner111",
    });
    expect(build.kind).toBe("close");
    expect(calls[0]!.method).toBe("DELETE");
    expect(calls[0]!.url).toContain("/positions/Pos111");
    expect(JSON.parse(calls[0]!.body ?? "{}")).toEqual({ ownerPubkey: "Owner111" });
  });

  test("buildClaimPosition issues POST /claim and forces the RPC path", async () => {
    const { client, calls } = makeClient(() => ({
      body: {
        transaction: "AQIDBA==",
        txMeta: { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1000 },
        payoutUsd: 7_250_000,
        execution: { context: "should-be-ignored" },
      },
    }));
    const build = await client.buildClaimPosition({
      position: { positionPubkey: "Pos111" },
      ownerPubkey: "Owner111",
    });
    expect(build.execution).toBeNull();
    expect(build.payoutUsdE6).toBe(7_250_000n);
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.url).toContain("/positions/Pos111/claim");
  });

  test("getOrderStatus normalizes provider states", async () => {
    const { client } = makeClient(() => ({
      body: { status: "PartiallyFilled", externalOrderId: "ext-1" },
    }));
    const status = await client.getOrderStatus("Order111");
    expect(status.status).toBe("partiallyfilled");
    expect(status.externalOrderId).toBe("ext-1");
  });

  test("unknown order status maps to ORDER_HISTORY_NOT_FOUND", async () => {
    const { client } = makeClient(() => ({
      status: 404,
      body: { error: "order_history_not_found" },
    }));
    await expect(client.getOrderStatus("Order111")).rejects.toMatchObject({
      code: "ORDER_HISTORY_NOT_FOUND",
    });
  });
});

// ---------------------------------------------------------------------------
// HTTP error mapping
// ---------------------------------------------------------------------------

describe("HTTP error mapping", () => {
  test("401 → AUTH without leaking the API key", async () => {
    const { client } = makeClient(() => ({ status: 401, body: { error: "unauthorized" } }));
    try {
      await client.getTradingStatus();
      throw new Error("expected");
    } catch (error) {
      expect((error as JupPredictError).code).toBe("AUTH");
      expect((error as Error).message).not.toContain(SENTINEL_KEY);
    }
  });

  test("redacts the API key even if the provider body echoes it", async () => {
    const { client } = makeClient(() => ({
      status: 400,
      body: { message: `bad key ${SENTINEL_KEY}` },
    }));
    try {
      await client.getTradingStatus();
      throw new Error("expected");
    } catch (error) {
      const message = (error as Error).message;
      expect(message).not.toContain(SENTINEL_KEY);
      expect(message).toContain("[redacted]");
    }
  });

  test("403 → FORBIDDEN", async () => {
    const { client } = makeClient(() => ({ status: 403, body: { error: "forbidden" } }));
    await expect(client.getTradingStatus()).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  test("unsupported_region overrides 403", async () => {
    const { client } = makeClient(() => ({ status: 403, body: { error: "unsupported_region" } }));
    await expect(client.getTradingStatus()).rejects.toMatchObject({
      code: "UNSUPPORTED_REGION",
    });
  });

  test("429 → RATE_LIMITED with retry hint", async () => {
    const { client } = makeClient(() => ({
      status: 429,
      body: { error: "rate_limited" },
      headers: { "retry-after": "3" },
    }));
    try {
      await client.getTradingStatus();
      throw new Error("expected");
    } catch (error) {
      expect((error as JupPredictError).code).toBe("RATE_LIMITED");
      expect((error as JupPredictError).retryAfterMs).toBe(3_000);
      expect((error as Error).message).toContain("3s");
    }
  });

  test("400 minimum-order → MIN_ORDER", async () => {
    const { client } = makeClient(() => ({
      status: 400,
      body: { message: "Minimum order is $5" },
    }));
    await expect(client.buildBuyOrder(buyParams())).rejects.toMatchObject({
      code: "MIN_ORDER",
    });
  });

  test("400 kalshi_buys_disabled → KALSHI_BUYS_DISABLED", async () => {
    const { client } = makeClient(() => ({
      status: 400,
      body: { error: "kalshi_buys_disabled" },
    }));
    await expect(client.buildBuyOrder(buyParams())).rejects.toMatchObject({
      code: "KALSHI_BUYS_DISABLED",
    });
  });

  test("5xx → HTTP_ERROR", async () => {
    const { client } = makeClient(() => ({ status: 503, body: { error: "unavailable" } }));
    await expect(client.getTradingStatus()).rejects.toMatchObject({ code: "HTTP_ERROR" });
  });

  test("bad JSON → BAD_JSON", async () => {
    const { client } = makeClient(() => ({ body: "not-json" }));
    await expect(client.getTradingStatus()).rejects.toMatchObject({ code: "BAD_JSON" });
  });

  test("timeout → TIMEOUT", async () => {
    __resetJupPredictCacheForTests();
    const impl: JupPredictFetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          const error = new Error("aborted");
          error.name = "AbortError";
          reject(error);
        });
      });
    const client = createJupPredictClient({
      apiKey: SENTINEL_KEY,
      fetchImpl: impl,
      timeoutMs: 5,
    });
    await expect(client.getTradingStatus()).rejects.toMatchObject({ code: "TIMEOUT" });
  });
});

// ---------------------------------------------------------------------------
// Cache
// ---------------------------------------------------------------------------

describe("detail cache", () => {
  test("caches getMarket for 15s and resets", async () => {
    let clock = 1_000;
    const { client, calls } = makeClient(() => ({ body: marketBody() }), {
      now: () => clock,
    });
    await client.getMarket("POLY-1339768");
    await client.getMarket("POLY-1339768");
    expect(calls.length).toBe(1);
    clock += 15_001;
    await client.getMarket("POLY-1339768");
    expect(calls.length).toBe(2);
    __resetJupPredictCacheForTests();
    await client.getMarket("POLY-1339768");
    expect(calls.length).toBe(3);
  });
});

// ---------------------------------------------------------------------------
// Sign + submit
// ---------------------------------------------------------------------------

const USER_ID = "user-1";

function makeUserDb() {
  const keypair = Keypair.generate();
  const envelope = encryptSecretKey(
    keypair.secretKey,
    parseKekHex(KEK_HEX),
  );
  const row = {
    id: USER_ID,
    walletPubkey: keypair.publicKey.toBase58(),
    encSecretKeyB64: envelope.encSecretKeyB64,
    encIvB64: envelope.encIvB64,
    encAuthTagB64: envelope.encAuthTagB64,
  };
  const db = {
    select() {
      const chain: Record<string, unknown> = {
        from: () => chain,
        where: () => chain,
        limit: async () => [row],
      };
      return chain;
    },
  } as unknown as Database;
  return { db, keypair };
}

function makeTx(feePayer: PublicKey): VersionedTransaction {
  const message = new TransactionMessage({
    payerKey: feePayer,
    recentBlockhash: "11111111111111111111111111111111",
    instructions: [
      SystemProgram.transfer({
        fromPubkey: feePayer,
        toPubkey: Keypair.generate().publicKey,
        lamports: 1,
      }),
    ],
  }).compileToV0Message();
  return new VersionedTransaction(message);
}

function makeTwoSignerTx(
  payer: PublicKey,
  external: PublicKey,
): VersionedTransaction {
  const message = new TransactionMessage({
    payerKey: payer,
    recentBlockhash: "11111111111111111111111111111111",
    instructions: [
      SystemProgram.transfer({
        fromPubkey: payer,
        toPubkey: Keypair.generate().publicKey,
        lamports: 1,
      }),
      SystemProgram.transfer({
        fromPubkey: external,
        toPubkey: Keypair.generate().publicKey,
        lamports: 1,
      }),
    ],
  }).compileToV0Message();
  return new VersionedTransaction(message); // both required signature slots zero
}

function buildFor(
  tx: VersionedTransaction,
  ownerPubkey: string,
  overrides: Partial<JupPredictOrderBuild> = {},
): JupPredictOrderBuild {
  return {
    kind: "order",
    transactionB64: Buffer.from(tx.serialize()).toString("base64"),
    txMeta: {
      blockhash: "11111111111111111111111111111111",
      lastValidBlockHeight: 10_000,
    },
    execution: null,
    requiredSigners: [ownerPubkey],
    ownerPubkey,
    raw: {},
    ...overrides,
  };
}

function makeConnection(options: {
  blockHeight?: number;
  simErr?: unknown;
} = {}) {
  const sent: Uint8Array[] = [];
  let simCalls = 0;
  const connection = {
    getBlockHeight: async () => options.blockHeight ?? 100,
    simulateTransaction: async () => {
      simCalls += 1;
      return {
        value: { err: options.simErr ?? null, logs: [], unitsConsumed: 0 },
      };
    },
    sendRawTransaction: async (raw: Uint8Array) => {
      sent.push(raw);
      return "sig-rpc";
    },
    getSignatureStatuses: async () => ({
      value: [{ err: null, confirmationStatus: "confirmed", slot: 1 }],
    }),
  } as unknown as Connection;
  return {
    connection,
    sent,
    get simCalls() {
      return simCalls;
    },
  };
}

describe("signAndSubmitJupTx", () => {
  test("refuses to sign while LIVE_TRADING_ENABLED=false", async () => {
    const config = makeConfig({
      LIVE_TRADING_ENABLED: "false",
      RELAYER_PRIVATE_KEY: undefined,
      FEE_ROUTER_PUBKEY: undefined,
    });
    const { db, keypair } = makeUserDb();
    const tx = makeTx(keypair.publicKey);
    const build = buildFor(tx, keypair.publicKey.toBase58());
    const { connection } = makeConnection();
    await expect(
      signAndSubmitJupTx({ connection, db, config, userId: USER_ID, build }),
    ).rejects.toMatchObject({ code: "LIVE_TRADING_DISABLED" });
  });

  test("submits via RPC when there is no execution context", async () => {
    const config = makeConfig();
    const { db, keypair } = makeUserDb();
    const tx = makeTx(keypair.publicKey);
    const build = buildFor(tx, keypair.publicKey.toBase58());
    const { connection, sent } = makeConnection();
    const result = await signAndSubmitJupTx({
      connection,
      db,
      config,
      userId: USER_ID,
      build,
    });
    expect(result.via).toBe("rpc");
    expect(sent.length).toBe(1);
  });

  test("uses /execute when an execution context is present", async () => {
    const config = makeConfig();
    const { db, keypair } = makeUserDb();
    const tx = makeTx(keypair.publicKey);
    const build = buildFor(tx, keypair.publicKey.toBase58(), {
      execution: { context: "ctx-9" },
    });
    const { connection, sent } = makeConnection();
    const { impl, calls } = makeFetch(() => ({
      body: { status: "Success", signature: "sig-exec" },
    }));
    const result = await signAndSubmitJupTx({
      connection,
      db,
      config,
      userId: USER_ID,
      build,
      fetchImpl: impl,
    });
    expect(result.via).toBe("execute");
    expect(result.signature).toBe("sig-exec");
    expect(sent.length).toBe(0);
    expect(calls[0]!.url).toContain("/execute");
    expect(JSON.parse(calls[0]!.body ?? "{}").context).toBe("ctx-9");
  });

  test("/execute failure does not fall back to RPC", async () => {
    const config = makeConfig();
    const { db, keypair } = makeUserDb();
    const tx = makeTx(keypair.publicKey);
    const build = buildFor(tx, keypair.publicKey.toBase58(), {
      execution: { context: "ctx-9" },
    });
    const { connection, sent } = makeConnection();
    const { impl } = makeFetch(() => ({ body: { status: "Failed" } }));
    await expect(
      signAndSubmitJupTx({ connection, db, config, userId: USER_ID, build, fetchImpl: impl }),
    ).rejects.toMatchObject({ code: "EXECUTE_FAILED" });
    expect(sent.length).toBe(0);
  });

  test("rejects a foreign fee payer (PAYER_MISMATCH)", async () => {
    const config = makeConfig();
    const { db, keypair } = makeUserDb();
    const attacker = Keypair.generate();
    const tx = makeTx(attacker.publicKey);
    const build = buildFor(tx, keypair.publicKey.toBase58());
    const { connection } = makeConnection();
    await expect(
      signAndSubmitJupTx({ connection, db, config, userId: USER_ID, build }),
    ).rejects.toMatchObject({ code: "PAYER_MISMATCH" });
  });

  test("rejects an externally required signer", async () => {
    const config = makeConfig();
    const { db, keypair } = makeUserDb();
    const tx = makeTx(keypair.publicKey);
    const build = buildFor(tx, keypair.publicKey.toBase58(), {
      requiredSigners: [Keypair.generate().publicKey.toBase58()],
    });
    const { connection } = makeConnection();
    await expect(
      signAndSubmitJupTx({ connection, db, config, userId: USER_ID, build }),
    ).rejects.toMatchObject({ code: "UNSIGNED_EXTERNAL_SIGNER" });
  });

  test("rejects a stale build by lastValidBlockHeight", async () => {
    const config = makeConfig();
    const { db, keypair } = makeUserDb();
    const tx = makeTx(keypair.publicKey);
    const build = buildFor(tx, keypair.publicKey.toBase58(), {
      txMeta: { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 0 },
    });
    const { connection } = makeConnection({ blockHeight: 100 });
    await expect(
      signAndSubmitJupTx({ connection, db, config, userId: USER_ID, build }),
    ).rejects.toMatchObject({ code: "STALE_BUILD" });
  });

  test("fails closed when simulation errors", async () => {
    const config = makeConfig();
    const { db, keypair } = makeUserDb();
    const tx = makeTx(keypair.publicKey);
    const build = buildFor(tx, keypair.publicKey.toBase58());
    const { connection, sent } = makeConnection({ simErr: { InstructionError: [0, "x"] } });
    await expect(
      signAndSubmitJupTx({ connection, db, config, userId: USER_ID, build }),
    ).rejects.toMatchObject({ code: "EXECUTE_FAILED" });
    expect(sent.length).toBe(0);
  });

  test("refuses a build without txMeta", async () => {
    const config = makeConfig();
    const { db, keypair } = makeUserDb();
    const tx = makeTx(keypair.publicKey);
    const build = buildFor(tx, keypair.publicKey.toBase58(), { txMeta: null });
    const { connection } = makeConnection();
    await expect(
      signAndSubmitJupTx({ connection, db, config, userId: USER_ID, build }),
    ).rejects.toMatchObject({ code: "STALE_BUILD" });
  });

  test("accepts a pre-signed external signer and preserves its slot", async () => {
    const config = makeConfig();
    const { db, keypair } = makeUserDb();
    const externalKeypair = Keypair.generate();
    const externalPubkey = externalKeypair.publicKey.toBase58();
    const tx = makeTwoSignerTx(keypair.publicKey, externalKeypair.publicKey);
    tx.sign([externalKeypair]); // pre-sign slot 1 only
    const extSig = Buffer.from(tx.signatures[1]!);
    const build = buildFor(tx, keypair.publicKey.toBase58(), {
      requiredSigners: [keypair.publicKey.toBase58(), externalPubkey],
    });
    const { connection, sent } = makeConnection();
    const result = await signAndSubmitJupTx({
      connection,
      db,
      config,
      userId: USER_ID,
      build,
    });
    expect(result.via).toBe("rpc");
    expect(sent.length).toBe(1);
    const submitted = VersionedTransaction.deserialize(sent[0]!);
    expect(Buffer.from(submitted.signatures[1]!).equals(extSig)).toBe(true);
    expect(submitted.signatures[0]!.some((byte) => byte !== 0)).toBe(true);
    expect(() => assertValidTransactionSignatures(submitted)).not.toThrow();
  });

  test("rejects an all-zero unsigned external signer", async () => {
    const config = makeConfig();
    const { db, keypair } = makeUserDb();
    const externalKeypair = Keypair.generate();
    const tx = makeTwoSignerTx(keypair.publicKey, externalKeypair.publicKey);
    const build = buildFor(tx, keypair.publicKey.toBase58(), {
      requiredSigners: [
        keypair.publicKey.toBase58(),
        externalKeypair.publicKey.toBase58(),
      ],
    });
    const conn = makeConnection();
    await expect(
      signAndSubmitJupTx({
        connection: conn.connection,
        db,
        config,
        userId: USER_ID,
        build,
      }),
    ).rejects.toMatchObject({ code: "UNSIGNED_EXTERNAL_SIGNER" });
    expect(conn.sent.length).toBe(0);
    expect(conn.simCalls).toBe(0);
  });

  test("rejects a foreign fee payer even with a pre-signed external", async () => {
    const config = makeConfig();
    const { db, keypair } = makeUserDb();
    const attacker = Keypair.generate();
    const externalKeypair = Keypair.generate();
    const tx = makeTwoSignerTx(attacker.publicKey, externalKeypair.publicKey);
    tx.sign([externalKeypair]);
    const build = buildFor(tx, keypair.publicKey.toBase58());
    const { connection, sent } = makeConnection();
    await expect(
      signAndSubmitJupTx({ connection, db, config, userId: USER_ID, build }),
    ).rejects.toMatchObject({ code: "PAYER_MISMATCH" });
    expect(sent.length).toBe(0);
  });

  test("rejects an unlisted/unsigned entry in build.requiredSigners", async () => {
    const config = makeConfig();
    const { db, keypair } = makeUserDb();
    const externalKeypair = Keypair.generate();
    const tx = makeTwoSignerTx(keypair.publicKey, externalKeypair.publicKey);
    tx.sign([externalKeypair]);
    const ghost = Keypair.generate().publicKey.toBase58();
    const build = buildFor(tx, keypair.publicKey.toBase58(), {
      requiredSigners: [
        keypair.publicKey.toBase58(),
        externalKeypair.publicKey.toBase58(),
        ghost,
      ],
    });
    const conn = makeConnection();
    await expect(
      signAndSubmitJupTx({
        connection: conn.connection,
        db,
        config,
        userId: USER_ID,
        build,
      }),
    ).rejects.toMatchObject({ code: "UNSIGNED_EXTERNAL_SIGNER" });
    expect(conn.sent.length).toBe(0);
    expect(conn.simCalls).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Static audit
// ---------------------------------------------------------------------------

describe("static audit", () => {
  test("core adapter never imports relayer/guarded transaction paths", async () => {
    const text = await Bun.file(`${ROOT}/src/core/jupPredict.ts`).text();
    expect(text).not.toMatch(/sendGuardedTransaction\s*\(/);
    expect(text).not.toContain("RELAYER_PRIVATE_KEY");
    expect(text).not.toContain("FEE_ROUTER_PRIVATE_KEY");
    expect(text).not.toMatch(/loadRelayerKeypair\s*\(/);
  });
});
