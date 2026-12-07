/**
 * Phase 3 Pyth auto-resolver.
 *
 * Watches PRICE_PYTH markets whose expiry has passed, fetches the committed
 * Pyth price snapshot from Hermes, evaluates the market's `ABOVE`/`BELOW`
 * condition with **pure integer `bigint` math** (zero floating point), and
 * resolves the market on-chain through the isolated authority signer.
 *
 * Safety:
 *   - Fail-closed unless BOTH `PYTH_RESOLVER_ENABLED` and `AUTHORITY_OPS_ENABLED`
 *     are true. In `$0` / dev mode the authority send is a simulation only.
 *   - Skips (never resolves) on missing feed/operator/strike, missing snapshot,
 *     non-positive price, a publish timestamp that is >60s before expiry, or an
 *     excessively wide confidence interval.
 *   - Idempotently skips markets already resolved on-chain and reconciles DB.
 *   - The public proof URL ALWAYS uses the fixed public base and NEVER embeds
 *     `PYTH_API_KEY`; any occurrence of the key is redacted from logs/errors.
 *
 * This worker never edits chat cards directly: it only marks
 * `group_syndications.is_dirty = true` so `CardBroadcaster` flushes terminally.
 */
import { HermesClient } from "@pythnetwork/hermes-client";
import { PublicKey, type Connection } from "@solana/web3.js";
import { and, eq, isNull, lte, ne } from "drizzle-orm";

import { resolveMarketWithAuthority } from "../bots/authorityOps";
import type { AppConfig } from "../config";
import type { Database } from "../db";
import { groupSyndications, markets } from "../db/schema";
import {
  createPmammClient,
  mapWinningSide,
} from "../core/pmamm";

// ---------------------------------------------------------------------------
// Locked constants
// ---------------------------------------------------------------------------

/** Max allowed gap between the resolved publish time and market expiry. */
export const PYTH_MAX_PUBLISH_LAG_SECS = 60n;
/** Max relative confidence interval (5% = 500 bps). */
export const PYTH_MAX_CONF_BPS = 500n;
/** Max absolute confidence interval ($5.00 = 5_000_000 micro-USD). */
export const PYTH_MAX_CONF_ABS_USD_E6 = 5_000_000n;
/**
 * Fixed PUBLIC proof base. This is deliberately NOT `config.PYTH_HERMES_URL`
 * (which may carry an API key in the query string) and NEVER includes
 * `PYTH_API_KEY`.
 */
export const PYTH_PUBLIC_PROOF_BASE = "https://hermes.pyth.network";

// ---------------------------------------------------------------------------
// Provider-neutral oracle port
// ---------------------------------------------------------------------------

/** Normalized Pyth price snapshot (integer only; `price`/`conf` are raw ints). */
export interface PythPriceSnapshot {
  readonly feedId: string;
  /** Raw integer price (`price × 10^expo` USD). */
  readonly price: bigint;
  /** Raw integer confidence interval in the same exponent. */
  readonly conf: bigint;
  /** Price exponent (usually negative, e.g. -8). */
  readonly expo: number;
  /** Unix publish time in seconds. */
  readonly publishTime: number;
}

/** Provider-neutral port: fetch the Pyth snapshot committed at a timestamp. */
export interface PriceOracleProvider {
  getPriceAtTimestamp(
    feedId: string,
    publishTimeSecs: number,
  ): Promise<PythPriceSnapshot | null>;
}

/** Normalize a feed id to lowercase `0x`-prefixed form. */
export function normalizePythFeedId(feedId: string): string {
  const stripped = feedId.trim().replace(/^0x/i, "").toLowerCase();
  return `0x${stripped}`;
}

/**
 * Build a Hermes-backed oracle. Sends `Authorization: Bearer <PYTH_API_KEY>`
 * when a key is configured (handled by the SDK) and normalizes the feed id
 * before calling the timestamp endpoint.
 */
export function createHermesPriceOracle(
  config: AppConfig,
): PriceOracleProvider {
  const client = new HermesClient(config.PYTH_HERMES_URL, {
    accessToken: config.PYTH_API_KEY,
    timeout: 8_000,
    httpRetries: 2,
  });
  return {
    async getPriceAtTimestamp(feedId, publishTimeSecs) {
      const normalized = normalizePythFeedId(feedId);
      const update = await client.getPriceUpdatesAtTimestamp(
        publishTimeSecs,
        [normalized],
        { parsed: true },
      );
      const parsed = update.parsed?.[0];
      if (!parsed) return null;
      return {
        feedId: normalizePythFeedId(parsed.id ?? normalized),
        price: BigInt(parsed.price.price),
        conf: BigInt(parsed.price.conf),
        expo: parsed.price.expo,
        publishTime: parsed.price.publish_time,
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Pure integer bigint math (ZERO floating point)
// ---------------------------------------------------------------------------

/**
 * Convert a raw Pyth price with exponent `expo` to micro-USD (`× 10^6`).
 * Uses integer scaling only; negative results are floored toward zero by
 * integer division (values here are always non-negative in practice).
 */
export function pythPriceToUsdE6(price: bigint, expo: number): bigint {
  const shift = expo + 6;
  if (shift >= 0) {
    return price * 10n ** BigInt(shift);
  }
  return price / 10n ** BigInt(-shift);
}

/**
 * Exact integer comparison of the Pyth price against a micro-USD strike.
 * Returns -1 / 0 / 1 without ever converting to floating point.
 */
export function comparePythToStrikeE6(
  price: bigint,
  expo: number,
  strikeE6: bigint,
): -1 | 0 | 1 {
  // Compare `price * 10^(expo+6)` against `strikeE6` by cross-multiplying with
  // `10^-(expo+6)` when the exponent is negative, so no truncation occurs.
  const shift = expo + 6;
  let lhs: bigint;
  let rhs: bigint;
  if (shift >= 0) {
    lhs = price * 10n ** BigInt(shift);
    rhs = strikeE6;
  } else {
    lhs = price;
    rhs = strikeE6 * 10n ** BigInt(-shift);
  }
  if (lhs < rhs) return -1;
  if (lhs > rhs) return 1;
  return 0;
}

/**
 * Evaluate the market price condition (Neon Locked `F1` decision):
 *   - `ABOVE` ⇒ `"YES"` iff price ≥ strike (GTE).
 *   - `BELOW` ⇒ `"YES"` iff price < strike (LT).
 * Rejects a non-positive price.
 */
export function evaluatePriceCondition(
  price: bigint,
  expo: number,
  operator: "ABOVE" | "BELOW",
  strikeE6: bigint,
): "YES" | "NO" {
  if (price <= 0n) {
    throw new Error("Pyth price must be positive");
  }
  const cmp = comparePythToStrikeE6(price, expo, strikeE6);
  if (operator === "ABOVE") {
    return cmp >= 0 ? "YES" : "NO";
  }
  return cmp < 0 ? "YES" : "NO";
}

/** True when the confidence interval breaches either configured ceiling. */
export function isConfidenceBreached(
  price: bigint,
  conf: bigint,
  expo: number,
): boolean {
  if (conf <= 0n) return false;
  const priceE6 = pythPriceToUsdE6(price, expo);
  const confE6 = pythPriceToUsdE6(conf, expo);
  if (confE6 > PYTH_MAX_CONF_ABS_USD_E6) return true;
  if (priceE6 <= 0n) return true;
  return confE6 * 10_000n > priceE6 * PYTH_MAX_CONF_BPS;
}

// ---------------------------------------------------------------------------
// Zero-leak proof URLs + redaction
// ---------------------------------------------------------------------------

/** Build the fixed public Hermes proof URL (never keyed, never config-derived). */
export function buildHermesProofUrl(
  feedId: string,
  publishTime: number,
): string {
  const normalized = normalizePythFeedId(feedId);
  return `${PYTH_PUBLIC_PROOF_BASE}/v2/updates/price/${publishTime}?ids=${encodeURIComponent(
    normalized,
  )}`;
}

/**
 * Build the persisted resolution proof URL. Prefers the Solscan transaction
 * link when a signature exists (the strongest proof), otherwise the fixed
 * public Hermes snapshot URL.
 */
export function buildResolutionProofUrl(
  feedId: string,
  publishTime: number,
  txSig?: string | null,
): string {
  if (txSig && txSig.length > 0) {
    return `https://solscan.io/tx/${txSig}`;
  }
  return buildHermesProofUrl(feedId, publishTime);
}

/** Redact any occurrence of the API key from a message (defensive). */
export function redactApiKey(message: string, apiKey?: string): string {
  if (!apiKey || apiKey.length === 0) return message;
  return message.split(apiKey).join("[REDACTED]");
}

/**
 * Assert a URL does not embed the API key before persisting/logging it.
 * Throws (never silently persists) if the key appears.
 */
export function assertNoApiKeyInUrl(url: string, apiKey?: string): void {
  if (apiKey && apiKey.length > 0 && url.includes(apiKey)) {
    throw new Error("Refusing to persist a proof URL that embeds the API key");
  }
}

// ---------------------------------------------------------------------------
// Resolver worker
// ---------------------------------------------------------------------------

export interface PythResolverLogger {
  debug?: (...args: unknown[]) => void;
  info?: (...args: unknown[]) => void;
  warn?: (...args: unknown[]) => void;
  error?: (...args: unknown[]) => void;
}

export interface MarketResolvedEvent {
  readonly marketPda: string;
  readonly shortCode: string;
  readonly winningSide: "YES" | "NO";
  readonly signature: string | null;
}

export interface ResolveOnChainParams {
  readonly marketPda: string;
  readonly winningSide: "YES" | "NO";
  readonly idempotencyKey: string;
}

export interface PythResolverDeps {
  readonly db: Database;
  readonly config: AppConfig;
  readonly connection: Connection;
  /** Oracle override (tests / alternate providers). */
  readonly oracle?: PriceOracleProvider;
  readonly now?: () => number;
  readonly logger?: PythResolverLogger;
  /** Poll cadence override (defaults to `config.pythPollIntervalMs`). */
  readonly pollIntervalMs?: number;
  /** Fired after a successful DB reconcile (never edits cards directly). */
  readonly onMarketResolved?: (
    event: MarketResolvedEvent,
  ) => void | Promise<void>;
  /** Test seam: on-chain winning side, or `null` when unresolved. */
  readonly fetchOnChainWinningSide?: (
    marketPda: string,
  ) => Promise<"YES" | "NO" | null>;
  /** Test seam: perform the resolve transaction. */
  readonly resolveMarket?: (
    params: ResolveOnChainParams,
  ) => Promise<{ signature: string | null; sent?: boolean }>;
}

export interface PythPollResult {
  readonly checked: number;
  readonly resolved: number;
  readonly skipped: number;
  readonly failed: number;
}

interface CandidateMarket {
  readonly marketPda: string;
  readonly shortCode: string;
  readonly pythFeedId: string | null;
  readonly priceOperator: "ABOVE" | "BELOW" | null;
  readonly strikePriceE6: bigint | null;
  readonly expiryTs: bigint;
}

export class PythResolver {
  private readonly deps: PythResolverDeps;
  private readonly oracle: PriceOracleProvider;
  private readonly now: () => number;
  private readonly pollIntervalMs: number;
  private timer?: ReturnType<typeof setInterval>;
  private running = false;
  private ticking = false;

  constructor(deps: PythResolverDeps) {
    this.deps = deps;
    this.oracle = deps.oracle ?? createHermesPriceOracle(deps.config);
    this.now = deps.now ?? Date.now;
    this.pollIntervalMs =
      deps.pollIntervalMs ?? deps.config.pythPollIntervalMs;
  }

  /** Whether the worker may perform any resolution at all. */
  isEnabled(): boolean {
    return this.deps.config.PYTH_RESOLVER_ENABLED && this.deps.config.authorityOpsEnabled;
  }

  private async winningSideOnChain(
    marketPda: string,
  ): Promise<"YES" | "NO" | null> {
    if (this.deps.fetchOnChainWinningSide) {
      return this.deps.fetchOnChainWinningSide(marketPda);
    }
    const client = createPmammClient(this.deps.connection);
    const account = await client.fetchMarket(new PublicKey(marketPda));
    if (!account) return null;
    return mapWinningSide(account.winningSide);
  }

  private async resolveOnChain(
    params: ResolveOnChainParams,
  ): Promise<{ signature: string | null; sent?: boolean }> {
    if (this.deps.resolveMarket) {
      return this.deps.resolveMarket(params);
    }
    const result = await resolveMarketWithAuthority({
      connection: this.deps.connection,
      config: this.deps.config,
      marketPda: params.marketPda,
      winningSide: params.winningSide,
      idempotencyKey: params.idempotencyKey,
    });
    // `sent` distinguishes a real on-chain resolution from a `$0` simulation.
    return { signature: result.signature, sent: result.sent };
  }

  /** Reconcile DB to RESOLVED and mark every syndication dirty (terminal flush). */
  private async reconcile(
    marketPda: string,
    winningSide: "YES" | "NO",
    proofUrl: string | null,
  ): Promise<void> {
    await this.deps.db.transaction(async (tx) => {
      await tx
        .update(markets)
        .set({
          status: "RESOLVED",
          winningSide,
          ...(proofUrl ? { resolutionProofUrl: proofUrl } : {}),
          updatedAt: new Date(),
        })
        .where(eq(markets.marketPda, marketPda));
      await tx
        .update(groupSyndications)
        .set({ isDirty: true, lastActivityAt: new Date() })
        .where(eq(groupSyndications.marketPda, marketPda));
    });
  }

  /** One resolver pass. Returns counters for observability/tests. */
  async pollOnce(): Promise<PythPollResult> {
    if (this.ticking) return { checked: 0, resolved: 0, skipped: 0, failed: 0 };
    if (!this.isEnabled()) return { checked: 0, resolved: 0, skipped: 0, failed: 0 };
    this.ticking = true;
    const counters = { checked: 0, resolved: 0, skipped: 0, failed: 0 };
    try {
      const nowSecs = BigInt(Math.floor(this.now() / 1000));
      const rows = (await this.deps.db
        .select({
          marketPda: markets.marketPda,
          shortCode: markets.shortCode,
          pythFeedId: markets.pythFeedId,
          priceOperator: markets.priceOperator,
          strikePriceE6: markets.strikePriceE6,
          expiryTs: markets.expiryTs,
        })
        .from(markets)
        .where(
          and(
            eq(markets.marketType, "PRICE_PYTH"),
            isNull(markets.winningSide),
            lte(markets.expiryTs, nowSecs),
            ne(markets.status, "RESOLVED"),
            ne(markets.status, "REFUNDED"),
          ),
        )
        .limit(100)) as CandidateMarket[];

      for (const market of rows) {
        counters.checked += 1;
        try {
          const outcome = await this.tryResolve(market);
          if (outcome === "resolved") counters.resolved += 1;
          else counters.skipped += 1;
        } catch (error) {
          counters.failed += 1;
          const message = error instanceof Error ? error.message : String(error);
          this.deps.logger?.warn?.(
            "pythResolver: market resolution failed",
            {
              marketPda: market.marketPda,
              reason: redactApiKey(message, this.deps.config.PYTH_API_KEY),
            },
          );
        }
      }
      return counters;
    } finally {
      this.ticking = false;
    }
  }

  private async tryResolve(
    market: CandidateMarket,
  ): Promise<"resolved" | "skipped"> {
    const feedId = market.pythFeedId;
    const operator = market.priceOperator;
    const strikeE6 = market.strikePriceE6;
    // Never resolve without a complete Pyth market definition.
    if (!feedId || !operator || strikeE6 == null) return "skipped";

    // On-chain idempotency: already resolved ⇒ reconcile DB and stop.
    const onChainSide = await this.winningSideOnChain(market.marketPda);
    if (onChainSide) {
      const proofUrl = buildResolutionProofUrl(feedId, Number(market.expiryTs));
      await this.reconcile(market.marketPda, onChainSide, proofUrl);
      // Phase 9: cover crash/reconcile cases (no signature available) with a
      // guarded, fire-and-forget auto-payout trigger. Never awaited, never
      // allowed to break the resolver loop.
      if (this.deps.onMarketResolved) {
        const event: MarketResolvedEvent = {
          marketPda: market.marketPda,
          shortCode: market.shortCode,
          winningSide: onChainSide,
          signature: null,
        };
        void Promise.resolve()
          .then(() => this.deps.onMarketResolved!(event))
          .catch(() => undefined);
      }
      this.deps.logger?.info?.("pythResolver: reconciled already-resolved market", {
        marketPda: market.marketPda,
        winningSide: onChainSide,
      });
      return "skipped";
    }

    const publishTimeSecs = Number(market.expiryTs);
    const snapshot = await this.oracle.getPriceAtTimestamp(
      feedId,
      publishTimeSecs,
    );
    if (!snapshot) return "skipped";
    if (snapshot.price <= 0n) return "skipped";

    // Stale: the committed snapshot is too far before expiry to be authoritative.
    if (
      market.expiryTs - BigInt(snapshot.publishTime) >
      PYTH_MAX_PUBLISH_LAG_SECS
    ) {
      return "skipped";
    }

    // Confidence interval too wide ⇒ refuse to resolve on unreliable data.
    if (isConfidenceBreached(snapshot.price, snapshot.conf, snapshot.expo)) {
      return "skipped";
    }

    const winningSide = evaluatePriceCondition(
      snapshot.price,
      snapshot.expo,
      operator,
      strikeE6,
    );

    const resolution = await this.resolveOnChain({
      marketPda: market.marketPda,
      winningSide,
      idempotencyKey: `pyth-resolve:${market.marketPda}:${market.expiryTs.toString()}`,
    });

    // Dry-run / simulation guard: ONLY mutate Postgres when the on-chain
    // resolve actually executed (`sent === true` AND a real signature). A `$0`
    // simulation must never flip the market to RESOLVED.
    if (!resolution.signature || resolution.sent === false) {
      this.deps.logger?.info?.(
        "pythResolver: simulated resolution (no on-chain send); DB unchanged",
        { marketPda: market.marketPda, winningSide },
      );
      return "resolved";
    }
    const signature = resolution.signature;

    const proofUrl = buildResolutionProofUrl(
      feedId,
      snapshot.publishTime,
      signature,
    );
    // Zero-leak: never persist a URL that embeds the API key.
    assertNoApiKeyInUrl(proofUrl, this.deps.config.PYTH_API_KEY);

    await this.reconcile(market.marketPda, winningSide, proofUrl);

    if (this.deps.onMarketResolved) {
      try {
        await this.deps.onMarketResolved({
          marketPda: market.marketPda,
          shortCode: market.shortCode,
          winningSide,
          signature,
        });
      } catch {
        // Winner alert hooks are best-effort and must never undo a resolution.
      }
    }

    this.deps.logger?.info?.("pythResolver: market resolved", {
      marketPda: market.marketPda,
      winningSide,
      simulated: signature == null,
    });
    return "resolved";
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.timer = setInterval(() => {
      void this.pollOnce().catch((error) => {
        const message = error instanceof Error ? error.message : String(error);
        this.deps.logger?.warn?.("pythResolver: poll failed", {
          reason: redactApiKey(message, this.deps.config.PYTH_API_KEY),
        });
      });
    }, this.pollIntervalMs);
    (this.timer as { unref?: () => void }).unref?.();
  }

  stop(): void {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }
}
