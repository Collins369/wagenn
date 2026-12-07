/**
 * Phase 7 — Pyth Hermes USD feed discovery unit tests.
 *
 * Covers the static fast path (zero client calls), dynamic discovery with
 * positive caching, lookalike/stale/ambiguous rejection (fail closed), typed
 * transport errors (never negative-cached), and ticker/feed-id normalization.
 *
 * Strictly offline: every Hermes interaction is a fake `PythFeedClient`.
 */
import { beforeEach, describe, expect, test } from "bun:test";

import type {
  PriceFeedMetadata,
  PriceUpdate,
} from "@pythnetwork/hermes-client";

import {
  __resetPythFeedCacheForTests,
  normalizePythUsdFeedId,
  normalizeTicker,
  PythFeedUnavailableError,
  resolvePythUsdFeed,
  STATIC_USD_FEEDS,
  type PythFeedClient,
} from "../src/core/pythFeeds";

const XRP_ID = `0x${"ab".repeat(32)}`;
const LTC_ID = `0x${"cd".repeat(32)}`;
const DOGE_ID = `0x${"ef".repeat(32)}`;
const NOW = 1_700_000_000;

function meta(
  id: string,
  base: string,
  quote: string,
  symbol: string,
  extra: Record<string, string> = {},
): PriceFeedMetadata {
  return {
    id,
    attributes: {
      base,
      quote_currency: quote,
      symbol,
      asset_type: "crypto",
      ...extra,
    },
  };
}

/**
 * Mirror the REAL live Hermes `/v2/price_feeds` attribute shape observed in
 * Stage C: no `base`, `asset_type: "Crypto"`, plus display/description/schedule
 * keys. This fixture is the regression guard for F1.
 */
function liveMeta(id: string, ticker: string): PriceFeedMetadata {
  return {
    id,
    attributes: {
      asset_type: "Crypto",
      description: `${ticker} / US Dollar`,
      display_symbol: `${ticker}/USD`,
      quote_currency: "USD",
      schedule: "America/New_York",
      symbol: `Crypto.${ticker}/USD`,
      min_channel: "real_time",
    },
  };
}

function priceUpdate(
  id: string,
  price: string,
  publishTime: number,
): PriceUpdate {
  return {
    binary: { data: [], encoding: "hex" },
    parsed: [
      {
        id,
        price: { price, conf: "1", expo: -8, publish_time: publishTime },
        ema_price: { price, conf: "1", expo: -8, publish_time: publishTime },
        metadata: {},
      },
    ],
  } as PriceUpdate;
}

interface FakeClientOptions {
  metadata?: PriceFeedMetadata[] | ((query?: string) => PriceFeedMetadata[]);
  price?: (ids: string[]) => PriceUpdate;
  throwOnFeeds?: boolean;
  throwOnPrice?: boolean;
}

function makeClient(opts: FakeClientOptions) {
  const state = {
    feedCalls: 0,
    priceCalls: 0,
    queries: [] as Array<string | undefined>,
    priceIds: [] as string[][],
  };
  const client: PythFeedClient = {
    async getPriceFeeds(o) {
      state.feedCalls += 1;
      state.queries.push(o?.query);
      if (opts.throwOnFeeds) throw new Error("hermes request timed out");
      const provided = opts.metadata ?? [];
      return typeof provided === "function" ? provided(o?.query) : provided;
    },
    async getLatestPriceUpdates(ids) {
      state.priceCalls += 1;
      state.priceIds.push(ids);
      if (opts.throwOnPrice || !opts.price) {
        throw new Error("hermes price request failed");
      }
      return opts.price(ids);
    },
  };
  return { client, state };
}

async function expectFeedError(
  promise: Promise<unknown>,
  code: PythFeedUnavailableError["code"],
): Promise<PythFeedUnavailableError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(PythFeedUnavailableError);
    const typed = error as PythFeedUnavailableError;
    expect(typed.code).toBe(code);
    return typed;
  }
  throw new Error(`expected PythFeedUnavailableError(${code})`);
}

beforeEach(() => {
  __resetPythFeedCacheForTests();
});

// ---------------------------------------------------------------------------
// Static fast path
// ---------------------------------------------------------------------------

describe("static fast path (SOL/BTC/ETH)", () => {
  test("returns normalized feeds with ZERO client construction or calls", async () => {
    const { client, state } = makeClient({ throwOnFeeds: true });

    for (const ticker of ["SOL", "BTC", "ETH"] as const) {
      const feed = await resolvePythUsdFeed(ticker, {
        client,
        nowSecs: NOW,
      });
      expect(feed.base).toBe(ticker);
      expect(feed.quote).toBe("USD");
      expect(feed.symbol).toBe(`Crypto.${ticker}/USD`);
      expect(feed.feedId).toBe(STATIC_USD_FEEDS.get(ticker)!);
      expect(feed.feedId).toMatch(/^0x[0-9a-f]{64}$/);
      expect(feed.publishTime).toBe(NOW);
    }

    expect(state.feedCalls).toBe(0);
    expect(state.priceCalls).toBe(0);
  });

  test("static feed ids are canonical 0x + lowercase hex", () => {
    expect(STATIC_USD_FEEDS.get("SOL")).toBe(
      "0xef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d",
    );
    expect(STATIC_USD_FEEDS.get("BTC")).toBe(
      "0xe62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43",
    );
    expect(STATIC_USD_FEEDS.get("ETH")).toBe(
      "0xff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace",
    );
  });
});

// ---------------------------------------------------------------------------
// Dynamic discovery + positive cache
// ---------------------------------------------------------------------------

describe("dynamic discovery", () => {
  test("XRP resolves and the second call is a positive cache hit", async () => {
    const { client, state } = makeClient({
      metadata: [meta(XRP_ID, "XRP", "USD", "Crypto.XRP/USD")],
      price: (ids) => priceUpdate(ids[0]!, "250000000", NOW - 5),
    });

    const feed = await resolvePythUsdFeed("xrp", { client, nowSecs: NOW });
    expect(feed).toEqual({
      feedId: XRP_ID,
      symbol: "Crypto.XRP/USD",
      base: "XRP",
      quote: "USD",
      publishTime: NOW - 5,
    });
    expect(state.feedCalls).toBe(1);
    expect(state.priceCalls).toBe(1);
    expect(state.queries[0]).toBe("XRP");

    const cached = await resolvePythUsdFeed("$XRP", { client, nowSecs: NOW + 1 });
    expect(cached.feedId).toBe(XRP_ID);
    expect(state.feedCalls).toBe(1);
    expect(state.priceCalls).toBe(1);
  });

  test("LTC resolves from normalized (0x-less) metadata id", async () => {
    const { client } = makeClient({
      metadata: [meta(LTC_ID.replace(/^0x/, ""), "LTC", "USD", "Crypto.LTC/USD")],
      price: (ids) => priceUpdate(ids[0]!, "80000000", NOW),
    });
    const feed = await resolvePythUsdFeed("LTC", { client, nowSecs: NOW });
    expect(feed.feedId).toBe(LTC_ID);
    expect(feed.base).toBe("LTC");
  });

  test("publish_time exactly 120s old is accepted (boundary)", async () => {
    const { client } = makeClient({
      metadata: [meta(XRP_ID, "XRP", "USD", "Crypto.XRP/USD")],
      price: (ids) => priceUpdate(ids[0]!, "250000000", NOW - 120),
    });
    const feed = await resolvePythUsdFeed("XRP", { client, nowSecs: NOW });
    expect(feed.feedId).toBe(XRP_ID);
  });
});

// ---------------------------------------------------------------------------
// F1 regression — real live payload shape has NO attributes.base
// ---------------------------------------------------------------------------

describe("live-shaped payload (no attributes.base)", () => {
  test("XRP resolves from the real payload without a base attribute", async () => {
    const { client, state } = makeClient({
      metadata: [liveMeta(XRP_ID, "XRP")],
      price: (ids) => priceUpdate(ids[0]!, "80979084", NOW - 1),
    });
    const feed = await resolvePythUsdFeed("XRP", { client, nowSecs: NOW });
    expect(feed.feedId).toBe(XRP_ID);
    expect(feed.symbol).toBe("Crypto.XRP/USD");
    expect(feed.base).toBe("XRP");
    expect(state.feedCalls).toBe(1);
    expect(state.priceCalls).toBe(1);
  });

  test("DOGE resolves from the real payload without a base attribute", async () => {
    const { client } = makeClient({
      metadata: [liveMeta(DOGE_ID, "DOGE")],
      price: (ids) => priceUpdate(ids[0]!, "5071226", NOW),
    });
    const feed = await resolvePythUsdFeed("DOGE", { client, nowSecs: NOW });
    expect(feed.feedId).toBe(DOGE_ID);
    expect(feed.symbol).toBe("Crypto.DOGE/USD");
  });

  test("LTC resolves (discovery) from the real payload without a base attribute", async () => {
    const { client } = makeClient({
      metadata: [liveMeta(LTC_ID, "LTC")],
      price: (ids) => priceUpdate(ids[0]!, "80000000", NOW),
    });
    const feed = await resolvePythUsdFeed("LTC", { client, nowSecs: NOW });
    expect(feed.feedId).toBe(LTC_ID);
    expect(feed.symbol).toBe("Crypto.LTC/USD");
  });

  test("a present-and-matching base is still accepted", async () => {
    const { client } = makeClient({
      metadata: [meta(XRP_ID, "XRP", "USD", "Crypto.XRP/USD")],
      price: (ids) => priceUpdate(ids[0]!, "250000000", NOW),
    });
    const feed = await resolvePythUsdFeed("XRP", { client, nowSecs: NOW });
    expect(feed.feedId).toBe(XRP_ID);
  });
});

// ---------------------------------------------------------------------------
// Fail-closed filtering
// ---------------------------------------------------------------------------

describe("lookalike rejection (fail closed)", () => {
  test("redemption-rate (.RR) symbol rejected", async () => {
    const { client, state } = makeClient({
      metadata: [meta(XRP_ID, "XRP", "USD", "Crypto.XRP.RR/USD")],
      throwOnPrice: true,
    });
    const error = await expectFeedError(
      resolvePythUsdFeed("XRP", { client, nowSecs: NOW }),
      "NO_ACTIVE_FEED",
    );
    expect(error.message).toBe("No active Pyth USD price feed found for XRP");
    expect(state.priceCalls).toBe(0);
  });

  test("non-USD quote (USDT) rejected", async () => {
    const { client, state } = makeClient({
      metadata: [meta(XRP_ID, "XRP", "USDT", "Crypto.XRP/USDT")],
      throwOnPrice: true,
    });
    await expectFeedError(
      resolvePythUsdFeed("XRP", { client, nowSecs: NOW }),
      "NO_ACTIVE_FEED",
    );
    expect(state.priceCalls).toBe(0);
  });

  test("EUR quote rejected", async () => {
    const { client, state } = makeClient({
      metadata: [meta(XRP_ID, "XRP", "EUR", "Crypto.XRP/EUR")],
      throwOnPrice: true,
    });
    await expectFeedError(
      resolvePythUsdFeed("XRP", { client, nowSecs: NOW }),
      "NO_ACTIVE_FEED",
    );
    expect(state.priceCalls).toBe(0);
  });

  test("NAV symbol rejected", async () => {
    const { client, state } = makeClient({
      metadata: [meta(XRP_ID, "XRP", "USD", "Crypto.XRP/NAV")],
      throwOnPrice: true,
    });
    await expectFeedError(
      resolvePythUsdFeed("XRP", { client, nowSecs: NOW }),
      "NO_ACTIVE_FEED",
    );
    expect(state.priceCalls).toBe(0);
  });

  test("non-crypto asset_type rejected even with matching base/quote/symbol", async () => {
    const { client, state } = makeClient({
      metadata: [
        meta(XRP_ID, "XRP", "USD", "Crypto.XRP/USD", {
          asset_type: "crypto_nav",
        }),
      ],
      throwOnPrice: true,
    });
    await expectFeedError(
      resolvePythUsdFeed("XRP", { client, nowSecs: NOW }),
      "NO_ACTIVE_FEED",
    );
    expect(state.priceCalls).toBe(0);
  });

  test("present-but-mismatched base is rejected even when symbol matches", async () => {
    const { client, state } = makeClient({
      // Symbol would match XRP/USD, but a present `base` must agree.
      metadata: [meta(XRP_ID, "WRONG", "USD", "Crypto.XRP/USD")],
      throwOnPrice: true,
    });
    await expectFeedError(
      resolvePythUsdFeed("XRP", { client, nowSecs: NOW }),
      "NO_ACTIVE_FEED",
    );
    expect(state.priceCalls).toBe(0);
  });

  test("symbol base mismatch (Crypto.XRPX/USD for XRP) is rejected", async () => {
    const { client, state } = makeClient({
      metadata: [liveMeta(XRP_ID, "XRPX")],
      throwOnPrice: true,
    });
    await expectFeedError(
      resolvePythUsdFeed("XRP", { client, nowSecs: NOW }),
      "NO_ACTIVE_FEED",
    );
    expect(state.priceCalls).toBe(0);
  });

  test("ambiguous duplicate exact matches fail closed as AMBIGUOUS_FEED", async () => {
    const { client, state } = makeClient({
      metadata: [
        meta(XRP_ID, "XRP", "USD", "Crypto.XRP/USD"),
        meta(LTC_ID, "XRP", "USD", "Crypto.XRP/USD"),
      ],
      throwOnPrice: true,
    });
    const error = await expectFeedError(
      resolvePythUsdFeed("XRP", { client, nowSecs: NOW }),
      "AMBIGUOUS_FEED",
    );
    expect(error.message).toBe("No active Pyth USD price feed found for XRP");
    expect(state.priceCalls).toBe(0);
  });

  test("substring lookalike (query XRP, only XRPX) is not guessed", async () => {
    const { client } = makeClient({
      metadata: [meta(XRP_ID, "XRPX", "USD", "Crypto.XRPX/USD")],
      throwOnPrice: true,
    });
    await expectFeedError(
      resolvePythUsdFeed("XRP", { client, nowSecs: NOW }),
      "NO_ACTIVE_FEED",
    );
  });
});

// ---------------------------------------------------------------------------
// Staleness + negative cache
// ---------------------------------------------------------------------------

describe("staleness gate", () => {
  test("stale publish_time (>120s) is rejected and negative-cached", async () => {
    const { client, state } = makeClient({
      metadata: [meta(XRP_ID, "XRP", "USD", "Crypto.XRP/USD")],
      price: (ids) => priceUpdate(ids[0]!, "250000000", NOW - 121),
    });

    await expectFeedError(
      resolvePythUsdFeed("XRP", { client, nowSecs: NOW }),
      "NO_ACTIVE_FEED",
    );
    expect(state.feedCalls).toBe(1);
    expect(state.priceCalls).toBe(1);

    // Negative cache prevents a second Hermes round-trip.
    await expectFeedError(
      resolvePythUsdFeed("XRP", { client, nowSecs: NOW + 5 }),
      "NO_ACTIVE_FEED",
    );
    expect(state.feedCalls).toBe(1);
    expect(state.priceCalls).toBe(1);
  });

  test("non-positive price is rejected", async () => {
    const { client } = makeClient({
      metadata: [meta(XRP_ID, "XRP", "USD", "Crypto.XRP/USD")],
      price: (ids) => priceUpdate(ids[0]!, "0", NOW),
    });
    await expectFeedError(
      resolvePythUsdFeed("XRP", { client, nowSecs: NOW }),
      "NO_ACTIVE_FEED",
    );
  });
});

// ---------------------------------------------------------------------------
// Transport failure vs empty success
// ---------------------------------------------------------------------------

describe("transport failures", () => {
  test("discovery throw maps to DISCOVERY_UNAVAILABLE (never empty success)", async () => {
    const { client } = makeClient({ throwOnFeeds: true });
    const error = await expectFeedError(
      resolvePythUsdFeed("XRP", { client, nowSecs: NOW }),
      "DISCOVERY_UNAVAILABLE",
    );
    expect(error.message).toBe(
      "Pyth feed lookup is temporarily unavailable; try again.",
    );
  });

  test("transport failure is NOT negative-cached (retries are attempted)", async () => {
    const { client, state } = makeClient({ throwOnFeeds: true });
    await expectFeedError(
      resolvePythUsdFeed("XRP", { client, nowSecs: NOW }),
      "DISCOVERY_UNAVAILABLE",
    );
    await expectFeedError(
      resolvePythUsdFeed("XRP", { client, nowSecs: NOW + 1 }),
      "DISCOVERY_UNAVAILABLE",
    );
    expect(state.feedCalls).toBe(2);
  });

  test("price-update throw maps to DISCOVERY_UNAVAILABLE", async () => {
    const { client } = makeClient({
      metadata: [meta(XRP_ID, "XRP", "USD", "Crypto.XRP/USD")],
      throwOnPrice: true,
    });
    await expectFeedError(
      resolvePythUsdFeed("XRP", { client, nowSecs: NOW }),
      "DISCOVERY_UNAVAILABLE",
    );
  });
});

// ---------------------------------------------------------------------------
// Normalization
// ---------------------------------------------------------------------------

describe("normalizeTicker", () => {
  test("trims, strips one leading $, uppercases", () => {
    expect(normalizeTicker(" xrp ")).toBe("XRP");
    expect(normalizeTicker("$btc")).toBe("BTC");
    expect(normalizeTicker("sol")).toBe("SOL");
  });

  test("invalid tickers throw INVALID_TICKER", async () => {
    for (const bad of ["", "   ", "$", "$-XRP", "X-RP", "TOOLONGTICKER123"]) {
      const error = await expectFeedError(
        Promise.resolve().then(() => normalizeTicker(bad)),
        "INVALID_TICKER",
      );
      expect(error.message).toContain("Invalid ticker");
    }
  });
});

describe("normalizePythUsdFeedId", () => {
  test("strips 0x case-insensitively and lowercases", () => {
    const upper = `0X${"AB".repeat(32)}`;
    expect(normalizePythUsdFeedId(upper)).toBe(`0x${"ab".repeat(32)}`);
    expect(normalizePythUsdFeedId(`${"CD".repeat(32)}`)).toBe(
      `0x${"cd".repeat(32)}`,
    );
  });

  test("rejects malformed ids", () => {
    expect(() => normalizePythUsdFeedId("0x1234")).toThrow();
    expect(() => normalizePythUsdFeedId(`${"zz".repeat(32)}`)).toThrow();
  });
});
