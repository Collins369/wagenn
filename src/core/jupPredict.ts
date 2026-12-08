/// <reference types="node" />
/**
 * Jupiter Prediction Market adapter (Phase 8).
 *
 * Responsibilities (all provider-specific behavior is contained here):
 *   - Native `fetch` calls to `https://api.jup.ag/prediction/v1` with a 6s
 *     timeout and no automatic retry of `/orders`.
 *   - Integer micro-USD parsing (`bigint` only — never `Number` for money).
 *   - Typed, secret-safe errors (the API key is never interpolated).
 *   - Discovery (trending/search), market/event detail, order build,
 *     `/execute` vs RPC submission, positions, close, claim.
 *
 * Signing isolation: `signAndSubmitJupTx` proves the user's DM wallet is the
 * fee payer, requires any additional required signer slot to be ALREADY
 * pre-signed by the build provider (an unsigned external signer fails closed),
 * reuses `withUserWalletKeypair` for AES-256-GCM decryption + buffer scrubbing,
 * and never touches the relayer or `sendGuardedTransaction`.
 */
import { Connection, VersionedTransaction } from "@solana/web3.js";
import bs58 from "bs58";

import {
  DEV_SAFETY_CAPS,
  JUPITER_PREDICT_BASE_URL_DEFAULT,
  MAINNET_USDC_MINT,
  MAX_TX_BYTES,
  type AppConfig,
} from "../config";
import type { Database } from "../db";
import {
  assertValidTransactionSignatures,
  broadcastAndConfirmIdempotent,
  withUserWalletKeypair,
} from "../wallet/manager";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Jupiter's hard minimum order size in micro-USDC ($5.00). */
export const JUP_PREDICT_MIN_ORDER_USDC_E6 = 5_000_000n;

/** Default request timeout. */
export const JUP_PREDICT_TIMEOUT_MS = 6_000;

/** Detail cache TTL (markets/events). */
export const JUP_PREDICT_CACHE_TTL_MS = 15_000;

/** Default number of discovery rows (the provider ignores `limit`). */
export const JUP_PREDICT_DEFAULT_LIMIT = 10;

// ---------------------------------------------------------------------------
// Typed errors
// ---------------------------------------------------------------------------

export type JupPredictErrorCode =
  | "HTTP_ERROR"
  | "AUTH"
  | "FORBIDDEN"
  | "UNSUPPORTED_REGION"
  | "RATE_LIMITED"
  | "TIMEOUT"
  | "BAD_JSON"
  | "MARKET_NOT_OPEN"
  | "MARKET_NOT_FOUND"
  | "ORDER_HISTORY_NOT_FOUND"
  | "MIN_ORDER"
  | "CAP_EXCEEDED"
  | "LIVE_TRADING_DISABLED"
  | "KALSHI_BUYS_DISABLED"
  | "NO_TRANSACTION"
  | "PAYER_MISMATCH"
  | "UNSIGNED_EXTERNAL_SIGNER"
  | "STALE_BUILD"
  | "UNSUPPORTED_PROVIDER"
  | "EXECUTE_FAILED";

/** Typed, secret-safe adapter error. Never carries the API key. */
export class JupPredictError extends Error {
  readonly code: JupPredictErrorCode;
  readonly httpStatus?: number;
  readonly retryAfterMs?: number;

  constructor(
    code: JupPredictErrorCode,
    message: string,
    options: { httpStatus?: number; retryAfterMs?: number } = {},
  ) {
    super(message);
    this.name = "JupPredictError";
    this.code = code;
    this.httpStatus = options.httpStatus;
    this.retryAfterMs = options.retryAfterMs;
  }
}

function badJson(message: string): JupPredictError {
  return new JupPredictError("BAD_JSON", message);
}

function unsupportedProvider(): JupPredictError {
  return new JupPredictError(
    "UNSUPPORTED_PROVIDER",
    "This prediction market is not supported.",
  );
}

// ---------------------------------------------------------------------------
// Money parsing (integer micro-USD only)
// ---------------------------------------------------------------------------

/**
 * Parse a provider money value into integer micro-USD.
 *
 * Accepts a non-negative integer number, a digit-only string, or a bigint.
 * Rejects floats (including `411000.5`), negatives, booleans, null, and any
 * other garbage. Never routes money through `Number`.
 */
export function parseMicroUsd(value: unknown): bigint {
  if (typeof value === "bigint") {
    if (value < 0n) throw badJson("micro-USD value cannot be negative");
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw badJson("micro-USD value must be a non-negative safe integer");
    }
    return BigInt(value);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) {
      throw badJson("micro-USD value must be a digit-only string");
    }
    return BigInt(trimmed);
  }
  throw badJson("micro-USD value must be a number, string, or bigint");
}

/** `parseMicroUsd`, but `null`/`undefined` map to `null`. */
export function parseOptionalMicroUsd(value: unknown): bigint | null {
  if (value === null || value === undefined || value === "") return null;
  return parseMicroUsd(value);
}

function toUnixSeconds(value: unknown): bigint | undefined {
  if (typeof value === "bigint") return value > 0n ? value : undefined;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return undefined;
    // Heuristic: milliseconds are > 10^12.
    const seconds = value > 1_000_000_000_000 ? Math.floor(value / 1000) : value;
    return BigInt(Math.floor(seconds));
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "") return undefined;
    if (/^\d+$/.test(trimmed)) return toUnixSeconds(Number(trimmed));
    const parsed = Date.parse(trimmed);
    if (!Number.isFinite(parsed)) return undefined;
    return BigInt(Math.floor(parsed / 1000));
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Provider DTO → domain models
// ---------------------------------------------------------------------------

export interface JupPredictMarketPricing {
  readonly buyYesPriceUsdE6: bigint | null;
  readonly buyNoPriceUsdE6: bigint | null;
  readonly sellYesPriceUsdE6: bigint | null;
  readonly sellNoPriceUsdE6: bigint | null;
}

export interface JupPredictMarket {
  readonly marketId: string;
  readonly provider: string;
  readonly status: string;
  readonly title: string;
  readonly eventId?: string;
  readonly closeTime?: string;
  readonly closeTimeSecs?: bigint;
  readonly openTime?: string;
  readonly pricing: JupPredictMarketPricing;
  /** Raw provider payload (kept for diagnostics; never key material). */
  readonly raw: unknown;
}

export interface JupPredictEvent {
  readonly eventId: string;
  readonly title: string;
  readonly category?: string;
  readonly provider?: string;
  readonly volumeUsdE6: bigint | null;
  readonly markets: readonly JupPredictMarket[];
  readonly raw: unknown;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object"
    ? (value as Record<string, unknown>)
    : {};
}

function stringField(
  record: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim() !== "") return value;
  }
  return undefined;
}

function mapPricing(raw: Record<string, unknown>): JupPredictMarketPricing {
  const pricing = asRecord(raw.pricing);
  return {
    buyYesPriceUsdE6: parseOptionalMicroUsd(pricing.buyYesPriceUsd),
    buyNoPriceUsdE6: parseOptionalMicroUsd(pricing.buyNoPriceUsd),
    sellYesPriceUsdE6: parseOptionalMicroUsd(pricing.sellYesPriceUsd),
    sellNoPriceUsdE6: parseOptionalMicroUsd(pricing.sellNoPriceUsd),
  };
}

/** Map one provider market. Throws `BAD_JSON` when the id is missing. */
export function mapMarket(rawValue: unknown): JupPredictMarket {
  const raw = asRecord(rawValue);
  const marketId =
    stringField(raw, ["marketId", "market_id", "id"]) ?? undefined;
  if (!marketId) throw badJson("prediction market is missing marketId");
  return {
    marketId,
    provider: stringField(raw, ["provider", "marketProvider"]) ?? "polymarket",
    status: stringField(raw, ["status", "marketStatus"]) ?? "unknown",
    title: stringField(raw, ["title", "question", "name"]) ?? marketId,
    eventId: stringField(raw, ["eventId", "event_id"]),
    closeTime: stringField(raw, ["closeTime", "close_time"]),
    closeTimeSecs: toUnixSeconds(raw.closeTime ?? raw.close_time),
    openTime: stringField(raw, ["openTime", "open_time"]),
    pricing: mapPricing(raw),
    raw: rawValue,
  };
}

function mapMarketList(value: unknown): JupPredictMarket[] {
  if (!Array.isArray(value)) return [];
  const markets: JupPredictMarket[] = [];
  for (const item of value) {
    try {
      markets.push(mapMarket(item));
    } catch {
      // A single malformed market must not poison a whole event list.
    }
  }
  return markets;
}

/** Map one provider event. Throws `BAD_JSON` when the id is missing. */
export function mapEvent(rawValue: unknown): JupPredictEvent {
  const raw = asRecord(rawValue);
  const eventId = stringField(raw, ["eventId", "event_id", "id"]);
  if (!eventId) throw badJson("prediction event is missing eventId");
  const includeMarkets = raw.markets ?? raw.includeMarkets;
  // Live Jupiter events carry the human title under `metadata.title` with no
  // top-level `title`/`question`/`name`. Prefer metadata, then any legacy
  // top-level field, and only fall back to the id when no title exists at all.
  const metadata = asRecord(raw.metadata);
  const title =
    stringField(metadata, ["title", "question", "name"]) ??
    stringField(raw, ["title", "question", "name"]) ??
    eventId;
  return {
    eventId,
    title,
    category: stringField(raw, ["category", "eventCategory"]),
    provider: stringField(raw, ["provider"]),
    volumeUsdE6: parseOptionalMicroUsd(
      raw.volumeUsd ?? raw.volume_usd ?? raw.volume,
    ),
    markets: mapMarketList(raw.markets ?? includeMarkets),
    raw: rawValue,
  };
}

/**
 * True when either the provider name or any id carries the BisonFi marker.
 * BisonFi markets are not tradable through the Jupiter Prediction adapter.
 */
export function isBisonfiProviderOrId(input: {
  provider?: string | null;
  eventId?: string | null;
  marketId?: string | null;
}): boolean {
  const provider = input.provider?.trim().toLowerCase();
  if (provider === "bisonfi") return true;
  const eventId = input.eventId?.trim().toUpperCase();
  if (eventId?.startsWith("BISON-")) return true;
  const marketId = input.marketId?.trim().toUpperCase();
  if (marketId?.startsWith("BISON-")) return true;
  return false;
}

/**
 * Strip BisonFi from a mapped event. Returns `null` when the event itself is
 * BisonFi or when it originally listed markets but every one was BisonFi.
 * Non-BisonFi events with no markets are preserved.
 */
export function stripBisonfiEvent(event: JupPredictEvent): JupPredictEvent | null {
  if (
    isBisonfiProviderOrId({
      provider: event.provider,
      eventId: event.eventId,
    })
  ) {
    return null;
  }
  const originalCount = event.markets.length;
  const markets = event.markets.filter(
    (market) =>
      !isBisonfiProviderOrId({
        provider: market.provider,
        marketId: market.marketId,
        eventId: market.eventId,
      }),
  );
  if (originalCount > 0 && markets.length === 0) return null;
  if (markets.length === originalCount) return event;
  return { ...event, markets };
}

function unwrapDataArray(body: unknown): unknown[] {
  if (Array.isArray(body)) return body;
  const record = asRecord(body);
  if (Array.isArray(record.data)) return record.data;
  if (Array.isArray(record.events)) return record.events;
  if (Array.isArray(record.markets)) return record.markets;
  return [];
}

// ---------------------------------------------------------------------------
// HTTP transport
// ---------------------------------------------------------------------------

export interface JupPredictHttpResponse {
  readonly ok: boolean;
  readonly status: number;
  text(): Promise<string>;
  readonly headers?: { get(name: string): string | null };
}

export type JupPredictFetch = (
  url: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  },
) => Promise<JupPredictHttpResponse>;

const defaultFetch: JupPredictFetch = (url, init) =>
  fetch(url, init as RequestInit) as unknown as Promise<JupPredictHttpResponse>;

interface RequestContext {
  readonly fetchImpl: JupPredictFetch;
  readonly apiKey: string;
  readonly baseUrl: string;
  readonly timeoutMs: number;
}

interface RequestOptions {
  readonly method?: "GET" | "POST" | "DELETE";
  readonly query?: Record<string, string | number | boolean | undefined>;
  readonly body?: unknown;
}

function providerText(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, 160);
}

function mapHttpError(
  status: number,
  text: string,
  retryAfterSeconds: number | undefined,
): JupPredictError {
  let parsed: unknown;
  try {
    parsed = text.trim() === "" ? undefined : JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  const body = asRecord(parsed);
  const codeField =
    typeof body.error === "string"
      ? body.error
      : typeof body.code === "string"
        ? body.code
        : "";
  const messageField =
    typeof body.message === "string"
      ? body.message
      : typeof body.error_description === "string"
        ? body.error_description
        : "";
  const combined = `${codeField} ${messageField} ${text}`.toLowerCase();
  const detail = providerText(text);

  if (combined.includes("unsupported_region")) {
    return new JupPredictError(
      "UNSUPPORTED_REGION",
      "Jupiter Prediction is not available in your region.",
      { httpStatus: status },
    );
  }
  if (status === 401) {
    return new JupPredictError(
      "AUTH",
      "Jupiter Prediction rejected the API key (401).",
      { httpStatus: status },
    );
  }
  if (status === 429) {
    const retryAfterMs =
      retryAfterSeconds !== undefined && Number.isFinite(retryAfterSeconds)
        ? Math.max(0, retryAfterSeconds * 1000)
        : undefined;
    const hint =
      retryAfterMs !== undefined
        ? ` Try again in ~${Math.ceil(retryAfterMs / 1000)}s.`
        : " Try again shortly.";
    return new JupPredictError(
      "RATE_LIMITED",
      `Jupiter Prediction rate limit reached.${hint}`,
      { httpStatus: status, retryAfterMs },
    );
  }
  if (combined.includes("kalshi_buys_disabled")) {
    return new JupPredictError(
      "KALSHI_BUYS_DISABLED",
      "Kalshi buys are disabled by Jupiter. Discovery and quotes still work.",
      { httpStatus: status },
    );
  }
  if (combined.includes("minimum order") || combined.includes("min_order")) {
    return new JupPredictError("MIN_ORDER", "Minimum order is $5.00.", {
      httpStatus: status,
    });
  }
  if (status === 403) {
    return new JupPredictError(
      "FORBIDDEN",
      "Jupiter Prediction request was forbidden (403).",
      { httpStatus: status },
    );
  }
  if (status === 404 && combined.includes("order_history")) {
    return new JupPredictError(
      "ORDER_HISTORY_NOT_FOUND",
      "Order history was not found.",
      { httpStatus: status },
    );
  }
  if (status === 404) {
    return new JupPredictError("MARKET_NOT_FOUND", "Market not found.", {
      httpStatus: status,
    });
  }
  if (status >= 500) {
    return new JupPredictError(
      "HTTP_ERROR",
      `Jupiter Prediction is unavailable (HTTP ${status}).`,
      { httpStatus: status },
    );
  }
  return new JupPredictError(
    "HTTP_ERROR",
    `Jupiter Prediction request failed (HTTP ${status})${detail ? `: ${detail}` : ""}.`,
    { httpStatus: status },
  );
}

function isAbortError(error: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return true;
  return (
    error instanceof Error &&
    (error.name === "AbortError" || error.name === "TimeoutError")
  );
}

async function requestJson(
  ctx: RequestContext,
  path: string,
  options: RequestOptions = {},
): Promise<unknown> {
  const url = new URL(`${ctx.baseUrl.replace(/\/+$/, "")}${path}`);
  for (const [key, value] of Object.entries(options.query ?? {})) {
    if (value === undefined) continue;
    url.searchParams.set(key, String(value));
  }

  const headers: Record<string, string> = { accept: "application/json" };
  if (options.body !== undefined) headers["content-type"] = "application/json";
  // The key is sent only in the header and never logged or interpolated.
  if (ctx.apiKey) headers["x-api-key"] = ctx.apiKey;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ctx.timeoutMs);

  let response: JupPredictHttpResponse;
  try {
    response = await ctx.fetchImpl(url.toString(), {
      method: options.method ?? "GET",
      headers,
      ...(options.body !== undefined
        ? { body: JSON.stringify(options.body) }
        : {}),
      signal: controller.signal,
    });
  } catch (error) {
    if (isAbortError(error, controller.signal)) {
      throw new JupPredictError(
        "TIMEOUT",
        `Jupiter Prediction request timed out after ${ctx.timeoutMs}ms.`,
      );
    }
    throw new JupPredictError(
      "HTTP_ERROR",
      "Jupiter Prediction network request failed.",
    );
  } finally {
    clearTimeout(timer);
  }

  let text: string;
  try {
    text = await response.text();
  } catch {
    throw badJson("Jupiter Prediction returned an unreadable response");
  }

  if (!response.ok) {
    const retryAfterRaw = response.headers?.get?.("retry-after") ?? null;
    const retryAfter =
      retryAfterRaw !== null && /^\d+$/.test(retryAfterRaw.trim())
        ? Number(retryAfterRaw.trim())
        : undefined;
    // Defense in depth: never echo the API key even if a provider body does.
    const safeText = ctx.apiKey
      ? text.split(ctx.apiKey).join("[redacted]")
      : text;
    throw mapHttpError(response.status, safeText, retryAfter);
  }

  if (text.trim() === "") return null;
  try {
    return JSON.parse(text);
  } catch {
    throw badJson("Jupiter Prediction returned invalid JSON");
  }
}

// ---------------------------------------------------------------------------
// Detail cache (15s TTL)
// ---------------------------------------------------------------------------

interface CacheEntry {
  readonly expiresAtMs: number;
  readonly value: unknown;
}

const detailCache = new Map<string, CacheEntry>();

/** Clear the market/event detail cache (tests). */
export function __resetJupPredictCacheForTests(): void {
  detailCache.clear();
}

function cacheGet<T>(key: string, now: number): T | undefined {
  const entry = detailCache.get(key);
  if (!entry) return undefined;
  if (now >= entry.expiresAtMs) {
    detailCache.delete(key);
    return undefined;
  }
  return entry.value as T;
}

function cacheSet(key: string, value: unknown, now: number): void {
  detailCache.set(key, { value, expiresAtMs: now + JUP_PREDICT_CACHE_TTL_MS });
}

// ---------------------------------------------------------------------------
// Order-build / position / status models
// ---------------------------------------------------------------------------

export interface JupPredictTxMeta {
  readonly blockhash: string;
  readonly lastValidBlockHeight: number;
}

export interface JupPredictExecution {
  readonly context?: string;
  readonly endpoint?: string;
}

/** Base fields shared by order builds and claim builds. */
export interface JupPredictSignedBuild {
  readonly transactionB64: string;
  readonly txMeta: JupPredictTxMeta | null;
  readonly execution: JupPredictExecution | null;
  readonly requiredSigners: readonly string[];
  readonly ownerPubkey: string;
  readonly raw: unknown;
}

export interface JupPredictOrderBuild extends JupPredictSignedBuild {
  readonly kind: "order" | "close";
  readonly orderPubkey?: string;
  readonly positionPubkey?: string;
  readonly depositUsdcE6?: bigint | null;
}

export interface JupPredictClaimBuild extends JupPredictSignedBuild {
  readonly kind: "claim";
  readonly positionPubkey?: string;
  readonly payoutUsdE6: bigint | null;
}

export interface JupPredictOrderStatus {
  readonly orderPubkey: string;
  readonly status: string;
  readonly externalOrderId?: string;
  readonly raw: unknown;
}

export interface JupPredictPosition {
  readonly pubkey: string;
  readonly positionPubkey: string;
  readonly marketId: string;
  readonly provider: string;
  readonly isYes: boolean;
  readonly status?: string;
  readonly contractsMicro: bigint;
  readonly totalCostUsdE6: bigint | null;
  readonly valueUsdE6: bigint | null;
  readonly avgPriceUsdE6: bigint | null;
  readonly sellPriceUsdE6: bigint | null;
  readonly pnlUsdE6: bigint | null;
  readonly claimed: boolean;
  readonly claimedUsdE6: bigint | null;
  readonly claimable: boolean;
  readonly claimableAt?: string;
  readonly payoutUsdE6: bigint | null;
  readonly eventMetadata?: unknown;
  readonly marketMetadata?: unknown;
  readonly raw: unknown;
}

function parseTxMeta(value: unknown): JupPredictTxMeta | null {
  const raw = asRecord(value);
  const blockhash = stringField(raw, ["blockhash"]);
  const lastValidBlockHeightRaw = raw.lastValidBlockHeight;
  const lastValidBlockHeight =
    typeof lastValidBlockHeightRaw === "number" &&
    Number.isSafeInteger(lastValidBlockHeightRaw) &&
    lastValidBlockHeightRaw >= 0
      ? lastValidBlockHeightRaw
      : undefined;
  if (!blockhash || lastValidBlockHeight === undefined) return null;
  return { blockhash, lastValidBlockHeight };
}

function parseExecution(value: unknown): JupPredictExecution | null {
  const raw = asRecord(value);
  const context = stringField(raw, ["context"]);
  const endpoint = stringField(raw, ["endpoint"]);
  if (!context && !endpoint) return null;
  return { ...(context ? { context } : {}), ...(endpoint ? { endpoint } : {}) };
}

function parseRequiredSigners(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

function parseOrderBuild(
  body: unknown,
  ownerPubkey: string,
  kind: "order" | "close",
): JupPredictOrderBuild {
  const raw = asRecord(body);
  const transaction = stringField(raw, ["transaction"]);
  if (!transaction) {
    throw new JupPredictError(
      "NO_TRANSACTION",
      "Jupiter Prediction did not return a transaction to sign.",
    );
  }
  const order = asRecord(raw.order);
  return {
    kind,
    transactionB64: transaction,
    txMeta: parseTxMeta(raw.txMeta),
    execution: parseExecution(raw.execution),
    requiredSigners: parseRequiredSigners(raw.requiredSigners),
    ownerPubkey,
    orderPubkey: stringField(order, ["orderPubkey", "pubkey"]),
    positionPubkey: stringField(order, ["positionPubkey", "pubkey"]),
    depositUsdcE6: parseOptionalMicroUsd(
      raw.depositAmount ?? order.depositAmount,
    ),
    raw: body,
  };
}

function booleanField(
  record: Record<string, unknown>,
  keys: readonly string[],
): boolean {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "boolean") return value;
    if (value === "true") return true;
    if (value === "false") return false;
  }
  return false;
}

/** Map one provider position. Throws `BAD_JSON` when the id is missing. */
export function mapPosition(rawValue: unknown): JupPredictPosition {
  const raw = asRecord(rawValue);
  const pubkey = stringField(raw, ["pubkey", "positionPubkey"]);
  if (!pubkey) throw badJson("prediction position is missing pubkey");
  const marketMetadata = asRecord(raw.marketMetadata);
  return {
    pubkey,
    positionPubkey:
      stringField(raw, ["positionPubkey", "pubkey"]) ?? pubkey,
    marketId:
      stringField(raw, ["marketId"]) ??
      stringField(marketMetadata, ["marketId", "id"]) ??
      "unknown",
    provider:
      stringField(raw, ["provider"]) ??
      stringField(marketMetadata, ["provider"]) ??
      "polymarket",
    isYes: booleanField(raw, ["isYes"]),
    status: stringField(raw, ["status", "positionStatus"]),
    contractsMicro: parseMicroUsd(raw.contractsMicro ?? 0),
    totalCostUsdE6: parseOptionalMicroUsd(raw.totalCostUsd),
    valueUsdE6: parseOptionalMicroUsd(raw.valueUsd),
    avgPriceUsdE6: parseOptionalMicroUsd(raw.avgPriceUsd),
    sellPriceUsdE6: parseOptionalMicroUsd(raw.sellPriceUsd),
    pnlUsdE6: parseOptionalMicroUsd(raw.pnlUsd),
    claimed: booleanField(raw, ["claimed"]),
    claimedUsdE6: parseOptionalMicroUsd(raw.claimedUsd),
    claimable: booleanField(raw, ["claimable"]),
    claimableAt: stringField(raw, ["claimableAt"]),
    payoutUsdE6: parseOptionalMicroUsd(raw.payoutUsd),
    ...(raw.eventMetadata !== undefined
      ? { eventMetadata: raw.eventMetadata }
      : {}),
    ...(raw.marketMetadata !== undefined
      ? { marketMetadata: raw.marketMetadata }
      : {}),
    raw: rawValue,
  };
}

// ---------------------------------------------------------------------------
// Buy guards (shared by the adapter and the bots)
// ---------------------------------------------------------------------------

export interface BuyGuardParams {
  readonly status: string | undefined;
  readonly provider: string;
  readonly depositUsdcE6: bigint;
  readonly maxTxUsdcE6: bigint;
  readonly devSafetyCaps: boolean;
  readonly liveTradingEnabled: boolean;
}

/**
 * Enforce every pre-network buy guard. Throws `JupPredictError` with a clear,
 * user-safe message. `DEV_SAFETY_CAPS` is never bypassed.
 */
export function assertBuyGuards(params: BuyGuardParams): void {
  if (params.status !== "open") {
    throw new JupPredictError(
      "MARKET_NOT_OPEN",
      "This market is not open for trading.",
    );
  }
  if (params.provider === "kalshi") {
    throw new JupPredictError(
      "KALSHI_BUYS_DISABLED",
      "Kalshi buys are disabled by Jupiter. Discovery and quotes still work.",
    );
  }
  if (isBisonfiProviderOrId({ provider: params.provider })) {
    throw unsupportedProvider();
  }
  if (!params.liveTradingEnabled) {
    throw new JupPredictError(
      "LIVE_TRADING_DISABLED",
      "Prediction trading is disabled while LIVE_TRADING_ENABLED=false.",
    );
  }
  if (params.depositUsdcE6 < JUP_PREDICT_MIN_ORDER_USDC_E6) {
    throw new JupPredictError(
      "MIN_ORDER",
      "Minimum order is $5.00 (Jupiter Prediction).",
    );
  }
  if (params.depositUsdcE6 > params.maxTxUsdcE6) {
    throw new JupPredictError(
      "CAP_EXCEEDED",
      "That amount exceeds your per-transaction cap.",
    );
  }
  if (
    params.devSafetyCaps &&
    params.depositUsdcE6 > DEV_SAFETY_CAPS.MAX_WAGER_USDC_E6
  ) {
    throw new JupPredictError(
      "CAP_EXCEEDED",
      "DEV_SAFETY_CAPS blocks this order: the $5.00 Jupiter minimum exceeds the $2.00 dev wager cap. Prediction buys stay disabled under dev safety caps.",
    );
  }
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export interface JupPredictClientOptions {
  readonly apiKey?: string;
  readonly baseUrl?: string;
  readonly fetchImpl?: JupPredictFetch;
  readonly timeoutMs?: number;
  readonly now?: () => number;
}

export interface GetTrendingEventsParams {
  readonly provider?: string;
  readonly limit?: number;
}

export interface SearchEventsParams extends GetTrendingEventsParams {
  readonly query: string;
}

export interface GetEventParams {
  readonly includeMarkets?: boolean;
}

export interface BuildBuyOrderParams {
  readonly ownerPubkey: string;
  readonly market: { readonly marketId: string; readonly status: string };
  readonly provider: string;
  readonly isYes: boolean;
  readonly depositUsdcE6: bigint;
  readonly maxTxUsdcE6: bigint;
  readonly devSafetyCaps: boolean;
  readonly liveTradingEnabled: boolean;
}

export interface BuildPositionParams {
  readonly position: { readonly positionPubkey: string };
  readonly ownerPubkey: string;
}

export interface JupPredictClient {
  getTradingStatus(): Promise<{ readonly tradingActive: boolean }>;
  getTrendingEvents(params?: GetTrendingEventsParams): Promise<JupPredictEvent[]>;
  searchEvents(params: SearchEventsParams): Promise<JupPredictEvent[]>;
  getMarket(marketId: string): Promise<JupPredictMarket>;
  getEvent(eventId: string, params?: GetEventParams): Promise<JupPredictEvent>;
  buildBuyOrder(params: BuildBuyOrderParams): Promise<JupPredictOrderBuild>;
  getOrderStatus(orderPubkey: string): Promise<JupPredictOrderStatus>;
  getPositions(ownerPubkey: string): Promise<JupPredictPosition[]>;
  buildClosePosition(params: BuildPositionParams): Promise<JupPredictOrderBuild>;
  buildClaimPosition(params: BuildPositionParams): Promise<JupPredictClaimBuild>;
}

export function createJupPredictClient(
  options: JupPredictClientOptions = {},
): JupPredictClient {
  const context: RequestContext = {
    fetchImpl: options.fetchImpl ?? defaultFetch,
    apiKey: options.apiKey ?? "",
    baseUrl: options.baseUrl ?? JUPITER_PREDICT_BASE_URL_DEFAULT,
    timeoutMs: options.timeoutMs ?? JUP_PREDICT_TIMEOUT_MS,
  };
  const now = options.now ?? Date.now;
  const cacheKey = (kind: string, id: string): string =>
    `${context.baseUrl.replace(/\/+$/, "")}|${kind}|${id}`;

  return {
    async getTradingStatus() {
      const body = await requestJson(context, "/trading-status");
      const record = asRecord(body);
      return { tradingActive: booleanField(record, ["trading_active", "tradingActive"]) };
    },

    async getTrendingEvents(params = {}) {
      const limit = Math.max(0, params.limit ?? JUP_PREDICT_DEFAULT_LIMIT);
      const body = await requestJson(context, "/events", {
        query: {
          filter: "trending",
          includeMarkets: true,
          provider: params.provider,
        },
      });
      return unwrapDataArray(body)
        .slice(0, limit)
        .map((item) => mapEvent(item))
        .map((event) => stripBisonfiEvent(event))
        .filter((event): event is JupPredictEvent => event !== null);
    },

    async searchEvents(params) {
      const limit = Math.max(0, params.limit ?? JUP_PREDICT_DEFAULT_LIMIT);
      const body = await requestJson(context, "/events/search", {
        query: {
          query: params.query,
          limit,
          includeMarkets: true,
          provider: params.provider,
        },
      });
      return unwrapDataArray(body)
        .slice(0, limit)
        .map((item) => mapEvent(item))
        .map((event) => stripBisonfiEvent(event))
        .filter((event): event is JupPredictEvent => event !== null);
    },

    async getMarket(marketId) {
      if (!marketId) throw new JupPredictError("MARKET_NOT_FOUND", "Market not found.");
      if (isBisonfiProviderOrId({ marketId })) {
        throw unsupportedProvider();
      }
      const key = cacheKey("market", marketId);
      const cached = cacheGet<JupPredictMarket>(key, now());
      if (cached) return cached;
      const body = await requestJson(
        context,
        `/markets/${encodeURIComponent(marketId)}`,
      );
      const market = mapMarket(body);
      if (
        isBisonfiProviderOrId({
          provider: market.provider,
          marketId: market.marketId,
          eventId: market.eventId,
        })
      ) {
        throw unsupportedProvider();
      }
      cacheSet(key, market, now());
      return market;
    },

    async getEvent(eventId, params = {}) {
      if (!eventId) throw new JupPredictError("MARKET_NOT_FOUND", "Event not found.");
      if (isBisonfiProviderOrId({ eventId })) {
        throw unsupportedProvider();
      }
      const includeMarkets = params.includeMarkets ?? true;
      const key = cacheKey("event", `${eventId}|${includeMarkets ? "m" : "n"}`);
      const cached = cacheGet<JupPredictEvent>(key, now());
      if (cached) return cached;
      const body = await requestJson(
        context,
        `/events/${encodeURIComponent(eventId)}`,
        { query: { includeMarkets } },
      );
      const event = stripBisonfiEvent(mapEvent(body));
      if (!event) throw unsupportedProvider();
      cacheSet(key, event, now());
      return event;
    },

    async buildBuyOrder(params) {
      if (isBisonfiProviderOrId({ marketId: params.market.marketId })) {
        throw unsupportedProvider();
      }
      assertBuyGuards({
        status: params.market.status,
        provider: params.provider,
        depositUsdcE6: params.depositUsdcE6,
        maxTxUsdcE6: params.maxTxUsdcE6,
        devSafetyCaps: params.devSafetyCaps,
        liveTradingEnabled: params.liveTradingEnabled,
      });
      const body = await requestJson(context, "/orders", {
        method: "POST",
        body: {
          ownerPubkey: params.ownerPubkey,
          marketId: params.market.marketId,
          isYes: params.isYes,
          isBuy: true,
          depositAmount: params.depositUsdcE6.toString(),
          depositMint: MAINNET_USDC_MINT,
        },
      });
      return parseOrderBuild(body, params.ownerPubkey, "order");
    },

    async getOrderStatus(orderPubkey) {
      const body = await requestJson(
        context,
        `/orders/status/${encodeURIComponent(orderPubkey)}`,
      );
      const raw = asRecord(body);
      return {
        orderPubkey,
        status: (stringField(raw, ["status", "orderStatus"]) ?? "unknown").toLowerCase(),
        externalOrderId: stringField(raw, ["externalOrderId"]),
        raw: body,
      };
    },

    async getPositions(ownerPubkey) {
      if (!ownerPubkey) {
        throw new JupPredictError("BAD_JSON", "ownerPubkey is required for positions.");
      }
      const body = await requestJson(context, "/positions", {
        query: { ownerPubkey },
      });
      return unwrapDataArray(body)
        .map((item) => mapPosition(item))
        .filter(
          (position) =>
            !isBisonfiProviderOrId({
              provider: position.provider,
              marketId: position.marketId,
            }),
        );
    },

    async buildClosePosition(params) {
      const body = await requestJson(
        context,
        `/positions/${encodeURIComponent(params.position.positionPubkey)}`,
        { method: "DELETE", body: { ownerPubkey: params.ownerPubkey } },
      );
      return parseOrderBuild(body, params.ownerPubkey, "close");
    },

    async buildClaimPosition(params) {
      const body = await requestJson(
        context,
        `/positions/${encodeURIComponent(params.position.positionPubkey)}/claim`,
        { method: "POST", body: { ownerPubkey: params.ownerPubkey } },
      );
      const raw = asRecord(body);
      const transaction = stringField(raw, ["transaction"]);
      if (!transaction) {
        throw new JupPredictError(
          "NO_TRANSACTION",
          "Jupiter Prediction did not return a claim transaction to sign.",
        );
      }
      return {
        kind: "claim",
        transactionB64: transaction,
        txMeta: parseTxMeta(raw.txMeta),
        execution: null,
        requiredSigners: parseRequiredSigners(raw.requiredSigners),
        ownerPubkey: params.ownerPubkey,
        positionPubkey: params.position.positionPubkey,
        payoutUsdE6: parseOptionalMicroUsd(raw.payoutUsd ?? raw.payout),
        raw: body,
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Sign + submit (user-paid fee; any extra required signer must be pre-signed)
// ---------------------------------------------------------------------------

export interface JupPredictSubmitResult {
  readonly signature: string;
  readonly via: "execute" | "rpc";
  readonly status?: string;
}

export interface SignAndSubmitParams {
  readonly connection: Connection;
  readonly db: Database;
  readonly config: AppConfig;
  readonly userId: string;
  readonly build: JupPredictSignedBuild;
  readonly fetchImpl?: JupPredictFetch;
  readonly timeoutMs?: number;
}

function signatureFromTransaction(tx: VersionedTransaction): string {
  const signature = tx.signatures[0];
  if (!signature) return "";
  return bs58.encode(signature);
}

/**
 * Prove payer/signer isolation, decrypt the user's wallet, simulate, and submit.
 *
 * - The transaction's fee payer (`staticAccountKeys[0]`) MUST be the user's DM
 *   wallet. Any additional required signer slot MUST already be pre-signed by
 *   the build provider; an unsigned external signer fails closed.
 * - Uses `withUserWalletKeypair` (AES-256-GCM, buffers scrubbed in `finally`).
 * - Never uses the relayer / `sendGuardedTransaction`.
 * - Uses `/execute` only when the build carries an execution context; otherwise
 *   broadcasts the built transaction over RPC with its own `txMeta`.
 */
export async function signAndSubmitJupTx(
  params: SignAndSubmitParams,
): Promise<JupPredictSubmitResult> {
  const { connection, db, config, userId, build } = params;

  // D2: buy/sell/claim signing+submission require the real-transaction master
  // switch in addition to JUP_PREDICT_ENABLED. Fail closed before any key work.
  if (!config.liveTradingEnabled) {
    throw new JupPredictError(
      "LIVE_TRADING_DISABLED",
      "Prediction trading is disabled while LIVE_TRADING_ENABLED=false.",
    );
  }

  let tx: VersionedTransaction;
  try {
    tx = VersionedTransaction.deserialize(
      Buffer.from(build.transactionB64, "base64"),
    );
  } catch {
    throw new JupPredictError(
      "NO_TRANSACTION",
      "Jupiter Prediction returned a transaction that cannot be deserialized.",
    );
  }

  if (!build.txMeta) {
    throw new JupPredictError(
      "STALE_BUILD",
      "Jupiter Prediction did not return txMeta; refusing to sign an unverifiable build.",
    );
  }
  const txMeta = build.txMeta;

  const message = tx.message;
  const feePayer = message.staticAccountKeys[0];
  if (!feePayer) {
    throw new JupPredictError("PAYER_MISMATCH", "Transaction has no fee payer.");
  }
  if (build.ownerPubkey && feePayer.toBase58() !== build.ownerPubkey) {
    throw new JupPredictError(
      "PAYER_MISMATCH",
      "Transaction fee payer is not your wallet; refusing to sign.",
    );
  }

  return withUserWalletKeypair(db, config, userId, async (wallet) => {
    const userPubkey = wallet.publicKey.toBase58();

    if (!feePayer.equals(wallet.publicKey)) {
      throw new JupPredictError(
        "PAYER_MISMATCH",
        "Transaction fee payer is not your wallet; refusing to sign.",
      );
    }
    if (build.ownerPubkey && userPubkey !== build.ownerPubkey) {
      throw new JupPredictError(
        "PAYER_MISMATCH",
        "Order owner does not match your wallet; refusing to sign.",
      );
    }

    const required = message.header.numRequiredSignatures;
    if (required < 1) {
      throw new JupPredictError(
        "UNSIGNED_EXTERNAL_SIGNER",
        "Transaction has no required signers; refusing to sign.",
      );
    }

    // Every required signer slot must be either the user's wallet (signed below)
    // or an ALREADY pre-signed external signer. An unsigned external signer needs
    // a key we do not hold, so fail closed. Cryptographic proof for all slots is
    // later enforced by assertValidTransactionSignatures before any broadcast.
    const preSignedExternals = new Set<string>();
    for (let index = 0; index < required; index += 1) {
      const key = message.staticAccountKeys[index];
      if (!key) {
        throw new JupPredictError(
          "UNSIGNED_EXTERNAL_SIGNER",
          "Transaction requires an unsigned external signer; refusing to sign.",
        );
      }
      if (key.equals(wallet.publicKey)) continue;

      const sig = tx.signatures[index];
      const preSigned =
        sig != null && sig.length === 64 && sig.some((byte) => byte !== 0);
      if (!preSigned) {
        throw new JupPredictError(
          "UNSIGNED_EXTERNAL_SIGNER",
          "Transaction requires an unsigned external signer; refusing to sign.",
        );
      }
      preSignedExternals.add(key.toBase58());
    }

    for (const signer of build.requiredSigners) {
      if (signer === userPubkey) continue;
      if (preSignedExternals.has(signer)) continue;
      throw new JupPredictError(
        "UNSIGNED_EXTERNAL_SIGNER",
        "Jupiter requested an unsigned external signer; refusing to sign.",
      );
    }

    tx.sign([wallet]); // preserves pre-signed external slots byte-for-byte

    const blockHeight = await connection.getBlockHeight("confirmed");
    if (blockHeight > txMeta.lastValidBlockHeight) {
      throw new JupPredictError(
        "STALE_BUILD",
        "The quote expired before execution. Request a fresh quote.",
      );
    }

    const rawTx = tx.serialize();
    if (rawTx.length > MAX_TX_BYTES) {
      throw new JupPredictError(
        "EXECUTE_FAILED",
        `Transaction is ${rawTx.length} bytes; exceeds ${MAX_TX_BYTES}.`,
      );
    }

    // Mandatory fail-closed simulation.
    let simulation;
    try {
      simulation = await connection.simulateTransaction(tx, {
        sigVerify: false,
        replaceRecentBlockhash: true,
        commitment: "confirmed",
      });
    } catch {
      throw new JupPredictError(
        "EXECUTE_FAILED",
        "Transaction simulation failed; nothing was submitted.",
      );
    }
    if (simulation.value.err) {
      throw new JupPredictError(
        "EXECUTE_FAILED",
        "Transaction simulation failed; nothing was submitted.",
      );
    }

    assertValidTransactionSignatures(tx);
    const signature = signatureFromTransaction(tx);

    if (build.execution?.context) {
      const body = await requestJson(
        {
          fetchImpl: params.fetchImpl ?? defaultFetch,
          apiKey: config.jupiterApiKey ?? "",
          baseUrl: config.jupiterPredictBaseUrl,
          timeoutMs: params.timeoutMs ?? JUP_PREDICT_TIMEOUT_MS,
        },
        "/execute",
        {
          method: "POST",
          body: {
            signedTransaction: Buffer.from(rawTx).toString("base64"),
            context: build.execution.context,
          },
        },
      );
      const raw = asRecord(body);
      const status = stringField(raw, ["status"]);
      if (status !== "Success") {
        // Never re-submit the same bytes over RPC after an /execute failure.
        throw new JupPredictError(
          "EXECUTE_FAILED",
          `Jupiter Prediction /execute did not succeed (${status ?? "unknown"}).`,
        );
      }
      return {
        signature: stringField(raw, ["signature"]) ?? signature,
        via: "execute",
        status,
      };
    }

    const confirmation = await broadcastAndConfirmIdempotent({
      connection,
      rawTx,
      signature,
      lastValidBlockHeight: txMeta.lastValidBlockHeight,
    });
    return {
      signature: confirmation.signature,
      via: "rpc",
      ...(confirmation.confirmationStatus
        ? { status: confirmation.confirmationStatus }
        : {}),
    };
  });
}

// ---------------------------------------------------------------------------
// Injected service (bots receive this; never the API key)
// ---------------------------------------------------------------------------

export interface PrepareBuyOrderParams {
  readonly ownerPubkey: string;
  readonly market: { readonly marketId: string; readonly status: string };
  readonly provider: string;
  readonly isYes: boolean;
  readonly depositUsdcE6: bigint;
  readonly userMaxTxUsdcE6: bigint;
}

/** Narrow port injected into the Telegram/Discord bots. */
export interface JupPredictBotPort {
  readonly enabled: boolean;
  getTradingStatus(): Promise<{ readonly tradingActive: boolean }>;
  getTrendingEvents(params?: GetTrendingEventsParams): Promise<JupPredictEvent[]>;
  searchEvents(params: SearchEventsParams): Promise<JupPredictEvent[]>;
  getMarket(marketId: string): Promise<JupPredictMarket>;
  getEvent(eventId: string, params?: GetEventParams): Promise<JupPredictEvent>;
  prepareBuyOrder(params: PrepareBuyOrderParams): Promise<JupPredictOrderBuild>;
  submitOrder(
    build: JupPredictSignedBuild,
    userId: string,
  ): Promise<JupPredictSubmitResult>;
  getOrderStatus(orderPubkey: string): Promise<JupPredictOrderStatus>;
  getPositions(ownerPubkey: string): Promise<JupPredictPosition[]>;
  buildClosePosition(params: BuildPositionParams): Promise<JupPredictOrderBuild>;
  buildClaimPosition(params: BuildPositionParams): Promise<JupPredictClaimBuild>;
}

export interface JupPredictServiceDeps {
  readonly config: AppConfig;
  readonly connection: Connection;
  readonly db: Database;
  readonly fetchImpl?: JupPredictFetch;
  readonly now?: () => number;
  readonly logger?: { warn?: (...args: unknown[]) => void };
}

export interface JupPredictService extends JupPredictBotPort {
  readonly client: JupPredictClient;
}

export function createJupPredictService(
  deps: JupPredictServiceDeps,
): JupPredictService {
  const client = createJupPredictClient({
    apiKey: deps.config.jupiterApiKey,
    baseUrl: deps.config.jupiterPredictBaseUrl,
    fetchImpl: deps.fetchImpl,
    now: deps.now,
  });
  return {
    enabled: deps.config.jupPredictEnabled,
    client,
    getTradingStatus: () => client.getTradingStatus(),
    getTrendingEvents: (params) => client.getTrendingEvents(params),
    searchEvents: (params) => client.searchEvents(params),
    getMarket: (marketId) => client.getMarket(marketId),
    getEvent: (eventId, params) => client.getEvent(eventId, params),
    prepareBuyOrder: (params) =>
      client.buildBuyOrder({
        ownerPubkey: params.ownerPubkey,
        market: params.market,
        provider: params.provider,
        isYes: params.isYes,
        depositUsdcE6: params.depositUsdcE6,
        maxTxUsdcE6: params.userMaxTxUsdcE6,
        devSafetyCaps: deps.config.devSafetyCaps,
        liveTradingEnabled: deps.config.liveTradingEnabled,
      }),
    submitOrder: (build, userId) =>
      signAndSubmitJupTx({
        connection: deps.connection,
        db: deps.db,
        config: deps.config,
        userId,
        build,
        fetchImpl: deps.fetchImpl,
      }),
    getOrderStatus: (orderPubkey) => client.getOrderStatus(orderPubkey),
    getPositions: (ownerPubkey) => client.getPositions(ownerPubkey),
    buildClosePosition: (params) => client.buildClosePosition(params),
    buildClaimPosition: (params) => client.buildClaimPosition(params),
  };
}
