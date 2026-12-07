/**
 * Phase 7 — dynamic Pyth Hermes USD feed discovery.
 *
 * Resolves an arbitrary crypto ticker (e.g. XRP, LTC, DOGE) to an active Pyth
 * USD price feed id using the installed `@pythnetwork/hermes-client`, with:
 *
 *   - a static, zero-network fast path for SOL/BTC/ETH (fail-closed default),
 *   - a short in-memory positive cache + negative cache (definitive misses only),
 *   - a strict exact-symbol / exact base / exact quote filter (never guess),
 *   - a freshness gate (`publish_time` within 120s and a positive price),
 *   - typed, user-safe errors (`PythFeedUnavailableError`).
 *
 * The module is side-effect free at import: the real Hermes client is
 * constructed lazily only on a dynamic (non-static, cache-miss) lookup with no
 * injected client. Transport/auth/timeout failures are surfaced as
 * `DISCOVERY_UNAVAILABLE` and are never negative-cached for the full TTL so a
 * transient outage cannot poison discovery for five minutes.
 */
import {
  HermesClient,
  type AssetType,
  type PriceFeedMetadata,
  type PriceUpdate,
} from "@pythnetwork/hermes-client";

import {
  PYTH_BTC_USD_FEED_ID,
  PYTH_SOL_USD_FEED_ID,
  getConfig,
} from "../config";

// ---------------------------------------------------------------------------
// Provider-neutral port (isolates Hermes-specific DTOs at the boundary)
// ---------------------------------------------------------------------------

/**
 * Structural interface over the parts of `HermesClient` used by discovery.
 * Tests inject a fake; production uses `createDefaultPythFeedClient()`.
 *
 * `getLatestPriceUpdates` mirrors the installed client's arity
 * `(ids, options?, fetchOptions?)`.
 */
export interface PythFeedClient {
  getPriceFeeds(opts?: {
    query?: string;
    assetType?: string;
    fetchOptions?: RequestInit;
  }): Promise<PriceFeedMetadata[]>;
  getLatestPriceUpdates(
    ids: string[],
    opts?: { parsed?: boolean; ignoreInvalidPriceIds?: boolean },
    fetchOptions?: RequestInit,
  ): Promise<PriceUpdate>;
}

/** Normalized active Pyth crypto/USD feed. `feedId` is `0x` + lowercase hex. */
export interface PythUsdFeed {
  readonly feedId: string;
  readonly symbol: string;
  readonly base: string;
  readonly quote: "USD";
  /** Unix seconds of the freshest observed Pyth publish time. */
  readonly publishTime: number;
}

// ---------------------------------------------------------------------------
// Typed errors
// ---------------------------------------------------------------------------

export type PythFeedErrorCode =
  | "INVALID_TICKER"
  | "NO_ACTIVE_FEED"
  | "AMBIGUOUS_FEED"
  | "DISCOVERY_UNAVAILABLE";

/**
 * User-safe discovery error. `message` is deliberately free of provider
 * internals, headers, or API keys; bot handlers may reply with it verbatim.
 */
export class PythFeedUnavailableError extends Error {
  readonly code: PythFeedErrorCode;
  readonly ticker: string;

  constructor(code: PythFeedErrorCode, ticker: string, message: string) {
    super(message);
    this.name = "PythFeedUnavailableError";
    this.code = code;
    this.ticker = ticker;
  }
}

function noActiveFeedError(ticker: string): PythFeedUnavailableError {
  return new PythFeedUnavailableError(
    "NO_ACTIVE_FEED",
    ticker,
    `No active Pyth USD price feed found for ${ticker}`,
  );
}

function invalidTickerError(raw: string): PythFeedUnavailableError {
  return new PythFeedUnavailableError(
    "INVALID_TICKER",
    raw.trim(),
    `Invalid ticker "${raw.trim()}"`,
  );
}

function discoveryUnavailableError(ticker: string): PythFeedUnavailableError {
  return new PythFeedUnavailableError(
    "DISCOVERY_UNAVAILABLE",
    ticker,
    "Pyth feed lookup is temporarily unavailable; try again.",
  );
}

// ---------------------------------------------------------------------------
// Normalization
// ---------------------------------------------------------------------------

const TICKER_PATTERN = /^[A-Z0-9]{1,12}$/;
const FEED_ID_PATTERN = /^[0-9a-f]{64}$/;

/** Trim, strip one optional leading `$`, uppercase, and validate a ticker. */
export function normalizeTicker(raw: string): string {
  const trimmed = raw.trim();
  const withoutDollar = trimmed.startsWith("$") ? trimmed.slice(1) : trimmed;
  const upper = withoutDollar.toUpperCase();
  if (upper.length === 0 || !TICKER_PATTERN.test(upper)) {
    throw invalidTickerError(raw);
  }
  return upper;
}

/**
 * Normalize a Pyth feed id to canonical `0x` + lowercase 64-hex. Throws on any
 * malformed id so provider payloads cannot smuggle a bad value downstream.
 */
export function normalizePythUsdFeedId(id: string): string {
  const stripped = id.trim().replace(/^0x/i, "").toLowerCase();
  if (!FEED_ID_PATTERN.test(stripped)) {
    throw new Error(`Invalid Pyth feed id: ${id}`);
  }
  return `0x${stripped}`;
}

// ---------------------------------------------------------------------------
// Static fast path (SOL/BTC/ETH) — zero network, zero client construction
// ---------------------------------------------------------------------------

/**
 * ETH/USD mainnet feed id (from the installed Hermes package quickstart). SOL
 * and BTC reuse the locked mainnet constants already in `src/config.ts`.
 */
export const PYTH_ETH_USD_FEED_ID =
  "0xff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace";

/** SOL/BTC/ETH → normalized mainnet feed ids. */
export const STATIC_USD_FEEDS: ReadonlyMap<string, string> = new Map([
  ["SOL", normalizePythUsdFeedId(PYTH_SOL_USD_FEED_ID)],
  ["BTC", normalizePythUsdFeedId(PYTH_BTC_USD_FEED_ID)],
  ["ETH", normalizePythUsdFeedId(PYTH_ETH_USD_FEED_ID)],
]);

// ---------------------------------------------------------------------------
// Caches
// ---------------------------------------------------------------------------

/** Positive + negative cache lifetimes (seconds). */
export const PYTH_FEED_CACHE_TTL_SECS = 300;
/** Max age of a Pyth price publish time to count as "active" (seconds). */
export const PYTH_FEED_MAX_STALENESS_SECS = 120;

interface PositiveEntry {
  readonly feed: PythUsdFeed;
  readonly expiresAtSecs: number;
}

interface NegativeEntry {
  readonly code: PythFeedErrorCode;
  readonly message: string;
  readonly expiresAtSecs: number;
}

const positiveCache = new Map<string, PositiveEntry>();
const negativeCache = new Map<string, NegativeEntry>();

/** Test helper: clear the positive + negative discovery caches. */
export function __resetPythFeedCacheForTests(): void {
  positiveCache.clear();
  negativeCache.clear();
}

// ---------------------------------------------------------------------------
// Default client (lazy)
// ---------------------------------------------------------------------------

function createDefaultPythFeedClient(): PythFeedClient {
  const cfg = getConfig();
  const hermes = new HermesClient(cfg.PYTH_HERMES_URL, {
    timeout: 4_000,
    httpRetries: 1,
    ...(cfg.PYTH_API_KEY ? { accessToken: cfg.PYTH_API_KEY } : {}),
  });
  return {
    getPriceFeeds: (opts) =>
      hermes.getPriceFeeds({
        query: opts?.query,
        assetType: opts?.assetType as AssetType | undefined,
        fetchOptions: opts?.fetchOptions,
      }),
    getLatestPriceUpdates: (ids, opts, fetchOptions) =>
      hermes.getLatestPriceUpdates(ids, opts, fetchOptions),
  };
}

// ---------------------------------------------------------------------------
// Strict filter
// ---------------------------------------------------------------------------

/** Tickers whose symbol marks them as redemption-rate / NAV / non-spot. */
const REJECTED_SYMBOL_MARKERS = [".RR", "NAV"];

function isNonSpotSymbol(symbol: string): boolean {
  const upper = symbol.toUpperCase();
  return REJECTED_SYMBOL_MARKERS.some((marker) => upper.includes(marker));
}

/**
 * A metadata entry is an exact match only when ALL hold:
 *   - the exact `symbol` is `Crypto.<TICKER>/USD` (case-sensitive literal),
 *   - `quote_currency` uppercases to `USD`,
 *   - the symbol is not a redemption-rate (`*.RR`) / NAV variant,
 *   - `asset_type` is absent or `crypto` (live sends `"Crypto"`).
 *   - if `attributes.base` IS present, its uppercase value equals the ticker.
 *
 * Live Hermes `/v2/price_feeds` payloads OMIT `attributes.base`, so the exact
 * `symbol` is the authoritative base/quote check (it also rejects
 * `Crypto.CBXRP/USD`, `Crypto.BABYDOGE/USD`, wrapped, `.RR`, and NAV variants).
 * A present-but-mismatched `base` is still rejected.
 *
 * Anything else is rejected; the caller fails closed on 0 matches and on >1
 * exact match.
 */
function isExactUsdCryptoMatch(
  metadata: PriceFeedMetadata,
  ticker: string,
): boolean {
  const attributes = metadata.attributes ?? {};
  const rawBase = attributes.base;
  const quote = attributes.quote_currency?.toUpperCase();
  const symbol = attributes.symbol ?? "";
  const assetType = attributes.asset_type?.toLowerCase();

  // `base` is optional: require agreement only when the provider includes it.
  if (rawBase !== undefined && rawBase.toUpperCase() !== ticker) return false;
  if (quote !== "USD") return false;
  if (symbol !== `Crypto.${ticker}/USD`) return false;
  if (isNonSpotSymbol(symbol)) return false;
  if (rawBase !== undefined && isNonSpotSymbol(rawBase)) return false;
  if (assetType !== undefined && assetType !== "crypto") return false;
  return true;
}

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

export interface ResolvePythUsdFeedDeps {
  readonly client?: PythFeedClient;
  /** Injected current time (Unix seconds) for deterministic tests. */
  readonly nowSecs?: number;
  /** Override the 120s freshness window (tests). */
  readonly maxStalenessSecs?: number;
}

/**
 * Resolve a ticker to an active Pyth crypto/USD feed.
 *
 * Order: normalize → static fast path → positive cache → negative cache →
 * Hermes discovery (strict filter) → single freshness check → positive cache.
 *
 * Fails closed with a typed `PythFeedUnavailableError`. Never returns an empty
 * success.
 */
export async function resolvePythUsdFeed(
  ticker: string,
  deps: ResolvePythUsdFeedDeps = {},
): Promise<PythUsdFeed> {
  const normalized = normalizeTicker(ticker);
  const nowSecs = deps.nowSecs ?? Math.floor(Date.now() / 1000);

  // 1) Static fast path — no client construction, no network, no cache.
  const staticFeedId = STATIC_USD_FEEDS.get(normalized);
  if (staticFeedId) {
    return {
      feedId: staticFeedId,
      symbol: `Crypto.${normalized}/USD`,
      base: normalized,
      quote: "USD",
      publishTime: nowSecs,
    };
  }

  // 2) Positive cache.
  const positive = positiveCache.get(normalized);
  if (positive && positive.expiresAtSecs > nowSecs) {
    return positive.feed;
  }
  if (positive) positiveCache.delete(normalized);

  // 3) Negative cache (definitive misses only; transport failures excluded).
  const negative = negativeCache.get(normalized);
  if (negative) {
    if (negative.expiresAtSecs > nowSecs) {
      throw new PythFeedUnavailableError(
        negative.code,
        normalized,
        negative.message,
      );
    }
    negativeCache.delete(normalized);
  }

  // 4) Discovery.
  const client = deps.client ?? createDefaultPythFeedClient();
  const maxStalenessSecs =
    deps.maxStalenessSecs ?? PYTH_FEED_MAX_STALENESS_SECS;

  let metadata: PriceFeedMetadata[];
  let update: PriceUpdate;
  try {
    metadata = await client.getPriceFeeds({
      query: normalized,
      assetType: "crypto",
    });
  } catch {
    // Transport/auth/timeout: explicitly NOT negative-cached.
    throw discoveryUnavailableError(normalized);
  }

  const matches = (metadata ?? []).filter((entry) =>
    isExactUsdCryptoMatch(entry, normalized),
  );

  if (matches.length === 0) {
    const error = noActiveFeedError(normalized);
    negativeCache.set(normalized, {
      code: error.code,
      message: error.message,
      expiresAtSecs: nowSecs + PYTH_FEED_CACHE_TTL_SECS,
    });
    throw error;
  }
  if (matches.length > 1) {
    const error = new PythFeedUnavailableError(
      "AMBIGUOUS_FEED",
      normalized,
      `No active Pyth USD price feed found for ${normalized}`,
    );
    negativeCache.set(normalized, {
      code: error.code,
      message: error.message,
      expiresAtSecs: nowSecs + PYTH_FEED_CACHE_TTL_SECS,
    });
    throw error;
  }

  const match = matches[0]!;
  const feedId = normalizePythUsdFeedId(match.id);

  // 5) Freshness: one parsed latest-price lookup on cache miss.
  try {
    update = await client.getLatestPriceUpdates([feedId], { parsed: true });
  } catch {
    throw discoveryUnavailableError(normalized);
  }

  const parsed = update?.parsed?.[0];
  const publishTime = parsed?.price?.publish_time;
  let priceRaw: bigint | null = null;
  if (parsed?.price?.price !== undefined) {
    try {
      priceRaw = BigInt(parsed.price.price);
    } catch {
      priceRaw = null;
    }
  }

  const fresh =
    typeof publishTime === "number" &&
    Number.isFinite(publishTime) &&
    nowSecs - publishTime <= maxStalenessSecs &&
    priceRaw !== null &&
    priceRaw > 0n;

  if (!fresh) {
    const error = noActiveFeedError(normalized);
    negativeCache.set(normalized, {
      code: error.code,
      message: error.message,
      expiresAtSecs: nowSecs + PYTH_FEED_CACHE_TTL_SECS,
    });
    throw error;
  }

  const feed: PythUsdFeed = {
    feedId,
    symbol: `Crypto.${normalized}/USD`,
    base: normalized,
    quote: "USD",
    publishTime,
  };

  // 6) Positive cache.
  positiveCache.set(normalized, {
    feed,
    expiresAtSecs: nowSecs + PYTH_FEED_CACHE_TTL_SECS,
  });

  return feed;
}
