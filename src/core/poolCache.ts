/**
 * In-memory pm-AMM pool cache + pure quote simulator.
 *
 * `quotePool` is synchronous and does zero I/O. Buys use the SDK's
 * `estimateSwapOutput` (fee-unaware), sells use the closed-form
 * capitalPhi/phi inverse, and the 2% USDC-leg fee is applied as an exact
 * integer before slippage bounds.
 */
import type { MarketAccount, SwapDirection } from "@pm-amm/sdk";
import {
  capitalPhi,
  estimateSwapOutput,
  i80f48ToNumber,
  phi,
  priceFromReserves,
} from "@pm-amm/sdk/math";

import { SAFETY_LIMITS } from "../config";

export interface PoolState {
  readonly marketPda: string;
  readonly startTs: number;
  readonly endTs: number;
  readonly lZero: number;
  readonly reserveYes: number;
  readonly reserveNo: number;
  readonly cumYesPerShare: number;
  readonly cumNoPerShare: number;
  /**
   * On-chain timestamp at which the reserves were last accrued to the current
   * L(t). PREDICT's `swap` accrues first, scaling reserves by
   * `L(now) / L(lastAccrualTs)` before pricing.
   */
  readonly lastAccrualTs: number;
  readonly initialPriceBps: number;
  readonly resolved: boolean;
  readonly winningSide: number;
  readonly updatedAtMs: number;
}

/** Process-wide cache keyed by market PDA. Updated by the Helius listener. */
export const poolCache = new Map<string, PoolState>();

/** Time-decayed liquidity: L_t = L_0 * sqrt(max(0, T - t)). */
export function computeLEff(
  lZero: number,
  endTs: number,
  nowSecs: number,
): number {
  return lZero * Math.sqrt(Math.max(0, endTs - nowSecs));
}

/** Convert a decoded on-chain `MarketAccount` into a cache entry. */
export function ingestMarketAccount(
  marketPda: string,
  account: MarketAccount,
): PoolState {
  const state: PoolState = {
    marketPda,
    startTs: Number(account.startTs.toString()),
    endTs: Number(account.endTs.toString()),
    lZero: i80f48ToNumber(account.lZero),
    reserveYes: i80f48ToNumber(account.reserveYes),
    reserveNo: i80f48ToNumber(account.reserveNo),
    cumYesPerShare: i80f48ToNumber(account.cumYesPerShare),
    cumNoPerShare: i80f48ToNumber(account.cumNoPerShare),
    lastAccrualTs: Number(account.lastAccrualTs.toString()),
    initialPriceBps: account.initialPriceBps,
    resolved: account.resolved,
    winningSide: account.winningSide,
    updatedAtMs: Date.now(),
  };
  poolCache.set(marketPda, state);
  return state;
}

export function getPoolState(marketPda: string): PoolState | undefined {
  return poolCache.get(marketPda);
}

export function clearPoolCache(): void {
  poolCache.clear();
}

export interface QuoteParams {
  readonly direction: SwapDirection;
  readonly amountInRaw: bigint;
  readonly slippageBps: number;
  /** Card price at click time (bps of YES), if available. */
  readonly cardYesPriceBps?: number;
  readonly missingAtaCount: number;
  readonly rentReimbUsdcE6: bigint;
  readonly nowSecs?: number;
}

export interface QuoteResult {
  readonly direction: SwapDirection;
  readonly side: "yes" | "no";
  readonly isBuy: boolean;
  readonly isZeroFee: boolean;
  readonly amountInRaw: bigint;
  readonly feeUsdcE6: bigint;
  readonly netInRaw: bigint;
  /** Raw shares out (buys) or gross USDC out (sells). */
  readonly grossOutRaw: bigint;
  /** Raw shares out (buys) or net USDC out (sells). */
  readonly netOutRaw: bigint;
  readonly rentReimbUsdcE6: bigint;
  readonly priceBeforeBps: number;
  readonly priceAfterBps: number;
  readonly priceImpactBps: number;
  readonly priceDriftBps: number;
  readonly estFillPriceBps: number;
  readonly minOutRaw: bigint;
  readonly slippageBps: number;
  readonly missingAtaCount: number;
  readonly needsConfirm: boolean;
  readonly lEff: number;
  /** `L(now) / L(lastAccrualTs)` applied to the cached reserves. */
  readonly accrualFactor: number;
}

const clamp = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, value));

const clampBps = (bps: number): number =>
  Math.round(clamp(Number.isFinite(bps) ? bps : 0, 0, 10_000));

const toBps = (fraction: number): number =>
  clampBps(Math.round((Number.isFinite(fraction) ? fraction : 0) * 10_000));

function g(u: number): number {
  return u * capitalPhi(u) + phi(u);
}

/**
 * Pure synchronous quote. Target latency < 0.2 ms (deterministic Math only).
 */
export function quotePool(state: PoolState, params: QuoteParams): QuoteResult {
  if (params.amountInRaw < 0n) {
    throw new Error("amountInRaw cannot be negative");
  }
  const requestedNow = params.nowSecs ?? Date.now() / 1000;
  const lastAccrualTs =
    state.lastAccrualTs > 0 ? state.lastAccrualTs : state.startTs;
  const nowSecs = Math.max(requestedNow, lastAccrualTs);
  const lEff = computeLEff(state.lZero, state.endTs, nowSecs);
  if (!Number.isFinite(lEff) || lEff <= 0) {
    throw new Error("Market liquidity has expired (L_eff <= 0)");
  }

  // Mirror on-chain accrual: the program scales cached reserves by
  // L(now)/L(lastAccrualTs) before pricing (and advances lastAccrualTs).
  const lPrev = computeLEff(state.lZero, state.endTs, lastAccrualTs);
  const accrualFactor = lPrev > 0 ? Math.min(1, lEff / lPrev) : 1;
  const x = state.reserveYes * accrualFactor;
  const y = state.reserveNo * accrualFactor;
  const direction = params.direction;
  const side: "yes" | "no" =
    direction === "usdcToYes" || direction === "yesToUsdc" ||
    direction === "yesToNo"
      ? "yes"
      : "no";
  const isBuy = direction === "usdcToYes" || direction === "usdcToNo";
  const isZeroFee = direction === "yesToNo" || direction === "noToYes";

  const priceBefore = priceFromReserves(x, y, lEff);
  const priceBeforeBps = toBps(priceBefore);

  let feeUsdcE6 = 0n;
  let netInRaw = params.amountInRaw;
  let grossOutRaw = 0n;
  let netOutRaw = 0n;
  let priceAfter = priceBefore;
  let priceImpactFraction = 0;
  let protectedOutRaw = 0n;

  if (isZeroFee) {
    // 0%-fee YES↔NO flip is a 1:1 share conversion.
    grossOutRaw = params.amountInRaw;
    netOutRaw = params.amountInRaw;
    protectedOutRaw = params.amountInRaw;
  } else if (isBuy) {
    feeUsdcE6 = (params.amountInRaw * 2n) / 100n;
    netInRaw = params.amountInRaw - feeUsdcE6;
    const estimate = estimateSwapOutput(
      x,
      y,
      lEff,
      Number(netInRaw),
      side,
    );
    grossOutRaw = BigInt(Math.max(0, Math.floor(estimate.output)));
    netOutRaw = grossOutRaw;
    protectedOutRaw = grossOutRaw;
    priceAfter = estimate.priceAfter;
    priceImpactFraction = estimate.priceImpact;
  } else {
    // Sell YES/NO shares for USDC using the closed-form inverse.
    const sharesIn = Number(params.amountInRaw);
    const w = side === "yes" ? (y - x) / lEff : (x - y) / lEff;
    const v = w - sharesIn / lEff;
    const baseReserve = side === "yes" ? y : x;
    const gross = Math.max(0, baseReserve - lEff * g(v));
    grossOutRaw = BigInt(Math.max(0, Math.floor(gross)));
    feeUsdcE6 = (grossOutRaw * 2n) / 100n;
    netOutRaw = grossOutRaw - feeUsdcE6;
    protectedOutRaw = netOutRaw;
    priceAfter =
      side === "yes" ? capitalPhi(v) : capitalPhi(-v);
    priceImpactFraction =
      priceBefore > 0 ? Math.abs(priceAfter - priceBefore) / priceBefore : 0;
  }

  const priceAfterBps = toBps(priceAfter);
  const priceImpactBps = toBps(priceImpactFraction);
  const priceDriftBps =
    params.cardYesPriceBps == null
      ? 0
      : Math.abs(priceBeforeBps - clampBps(params.cardYesPriceBps));

  const estFillPriceBps = isZeroFee
    ? 10_000
    : isBuy
      ? grossOutRaw > 0n
        ? clampBps(
            Number((params.amountInRaw * 10_000n) / grossOutRaw),
          )
        : 0
      : params.amountInRaw > 0n
        ? clampBps(Number((netOutRaw * 10_000n) / params.amountInRaw))
        : 0;

  const effectiveSlippage = clampBps(params.slippageBps);
  const minOutRaw =
    (protectedOutRaw * BigInt(10_000 - effectiveSlippage)) / 10_000n;

  const needsConfirm =
    priceDriftBps > SAFETY_LIMITS.DRIFT_CONFIRM_BPS ||
    priceImpactBps > SAFETY_LIMITS.IMPACT_CONFIRM_BPS ||
    params.missingAtaCount > 0;

  return {
    direction,
    side,
    isBuy,
    isZeroFee,
    amountInRaw: params.amountInRaw,
    feeUsdcE6,
    netInRaw,
    grossOutRaw,
    netOutRaw,
    rentReimbUsdcE6: params.rentReimbUsdcE6,
    priceBeforeBps,
    priceAfterBps,
    priceImpactBps,
    priceDriftBps,
    estFillPriceBps,
    minOutRaw,
    slippageBps: effectiveSlippage,
    missingAtaCount: params.missingAtaCount,
    needsConfirm,
    lEff,
    accrualFactor,
  };
}

// ---------------------------------------------------------------------------
// Phase 2 — cache freshness + card-facing price helpers (additive)
// ---------------------------------------------------------------------------

/** A cached pool state older than this is considered stale for quoting. */
export const POOL_STALE_MS = 15_000;

/**
 * True when the cached pool state is missing or has not been refreshed within
 * `staleMs`. A non-finite/negative threshold fails safe (treated as stale).
 */
export function isPoolStale(
  state: PoolState | null | undefined,
  nowMs = Date.now(),
  staleMs = POOL_STALE_MS,
): boolean {
  if (!state) return true;
  if (!Number.isFinite(staleMs) || staleMs < 0) return true;
  return nowMs - state.updatedAtMs > staleMs;
}

/**
 * Current YES price in basis points, accrual-aware to exactly match the
 * reserve scaling `quotePool` applies before pricing. When liquidity has fully
 * decayed the initial seed price is returned instead of throwing.
 */
export function priceBpsFromPoolState(
  state: PoolState,
  nowSecs = Date.now() / 1000,
): number {
  const lastAccrualTs =
    state.lastAccrualTs > 0 ? state.lastAccrualTs : state.startTs;
  const now = Math.max(nowSecs, lastAccrualTs);
  const lEff = computeLEff(state.lZero, state.endTs, now);
  if (!Number.isFinite(lEff) || lEff <= 0) {
    return clampBps(state.initialPriceBps);
  }
  const lPrev = computeLEff(state.lZero, state.endTs, lastAccrualTs);
  const accrualFactor = lPrev > 0 ? Math.min(1, lEff / lPrev) : 1;
  const x = state.reserveYes * accrualFactor;
  const y = state.reserveNo * accrualFactor;
  return toBps(priceFromReserves(x, y, lEff));
}

/** Aggregate cache health for `/health` and the metrics dashboard. */
export interface PoolCacheStatus {
  /** Number of cached markets. */
  readonly size: number;
  /** Number of cached markets considered stale. */
  readonly staleCount: number;
  /** Alias of `size` (descriptive). */
  readonly markets: number;
  /** Alias of `staleCount` (descriptive). */
  readonly stale: number;
  readonly oldestUpdatedAtMs: number | null;
}

/** Summarize the process-wide pool cache. */
export function getPoolCacheStatus(
  nowMs = Date.now(),
  staleMs = POOL_STALE_MS,
): PoolCacheStatus {
  let stale = 0;
  let oldestUpdatedAtMs: number | null = null;
  for (const state of poolCache.values()) {
    if (isPoolStale(state, nowMs, staleMs)) stale += 1;
    if (
      oldestUpdatedAtMs === null ||
      state.updatedAtMs < oldestUpdatedAtMs
    ) {
      oldestUpdatedAtMs = state.updatedAtMs;
    }
  }
  const size = poolCache.size;
  return {
    size,
    staleCount: stale,
    markets: size,
    stale,
    oldestUpdatedAtMs,
  };
}
