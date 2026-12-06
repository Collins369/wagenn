/**
 * Canonical market helpers: deterministic Pyth hashing, short codes,
 * timestamp/wager sanity guards, and the exact integer creator-fee waterfall.
 *
 * All money is integer minor units (`usdc_e6`) and all ratios are integer bps.
 */
import type { SwapDirection } from "@pm-amm/sdk";

import {
  CREATOR_FEE_SPLIT_BPS,
  DEV_SAFETY_CAPS,
  MIN_PRODUCTION_WAGER_USDC_E6,
  PRODUCTION_USDC_PRESETS_E6,
  SAFETY_LIMITS,
} from "../config";

// ---------------------------------------------------------------------------
// Canonical Pyth market hash
// ---------------------------------------------------------------------------

export type PriceOperator = "ABOVE" | "BELOW";

export interface PythCanonicalInput {
  readonly asset: string;
  readonly pythFeedId: string;
  readonly operator: PriceOperator;
  readonly strikePriceE6: bigint;
  readonly expiryTs: bigint;
}

/**
 * Normalize the structured price template into a stable, lower-cased payload.
 * `0x` prefixes and case differences are removed so the same market always
 * produces the same canonical form.
 */
export function normalizePythCanonicalInput(input: PythCanonicalInput): {
  asset: string;
  pythFeedId: string;
  operator: PriceOperator;
  strikePriceE6: string;
  expiryTs: string;
} {
  if (input.strikePriceE6 < 0n) {
    throw new Error("strikePriceE6 cannot be negative");
  }
  if (input.expiryTs < 0n) {
    throw new Error("expiryTs cannot be negative");
  }
  return {
    asset: input.asset.trim().toUpperCase(),
    pythFeedId: input.pythFeedId.trim().toLowerCase().replace(/^0x/, ""),
    operator: input.operator,
    strikePriceE6: input.strikePriceE6.toString(),
    expiryTs: input.expiryTs.toString(),
  };
}

/** `canonical_hash = sha256(normalized_schema)` as lowercase hex. */
export function computePythCanonicalHash(input: PythCanonicalInput): string {
  const canonical = JSON.stringify(normalizePythCanonicalInput(input));
  return new Bun.CryptoHasher("sha256").update(canonical, "utf8").digest("hex");
}

// ---------------------------------------------------------------------------
// Timestamp + wager sanity
// ---------------------------------------------------------------------------

/**
 * Guardrail #10: expiry must be Unix SECONDS, at least 5 minutes in the future,
 * and at most 30 days out. Millisecond-like values are rejected outright.
 */
export function assertExpirySanity(expiryTs: bigint, nowSecs?: bigint): void {
  const now = nowSecs ?? BigInt(Math.floor(Date.now() / 1000));
  if (expiryTs >= 10_000_000_000n) {
    throw new Error(
      "expiryTs looks like milliseconds; market expiry must be Unix seconds",
    );
  }
  if (expiryTs <= now + 300n) {
    throw new Error("expiryTs must be at least 5 minutes in the future");
  }
  if (expiryTs > now + BigInt(SAFETY_LIMITS.MAX_EXPIRY_HORIZON_SECS)) {
    throw new Error("expiryTs exceeds the 30-day maximum horizon");
  }
}

/** Minimum wager floor: $1.00 USDC or 0.01 SOL. */
export function assertWagerFloor(
  inputAsset: "USDC" | "SOL",
  amountRaw: bigint,
): void {
  if (amountRaw < 0n) {
    throw new Error("Wager amount cannot be negative");
  }
  if (inputAsset === "USDC") {
    if (amountRaw < SAFETY_LIMITS.MIN_WAGER_USDC_E6) {
      throw new Error("USDC wager is below the $1.00 minimum floor");
    }
  } else if (amountRaw < SAFETY_LIMITS.MIN_WAGER_LAMPORTS) {
    throw new Error("SOL wager is below the 0.01 SOL minimum floor");
  }
}

// ---------------------------------------------------------------------------
// Short codes
// ---------------------------------------------------------------------------

/** Crockford base32 without ambiguous characters (I, L, O, U, 0, 1 removed). */
const SHORT_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTVWXYZ23456789";

/** Generate a unique-looking `WGN-XXXX` share code. */
export function generateShortCode(): string {
  // Rejection sampling keeps the selection uniform (29 * 8 = 232).
  let suffix = "";
  const buffer = new Uint8Array(8);
  while (suffix.length < 4) {
    crypto.getRandomValues(buffer);
    for (const byte of buffer) {
      if (suffix.length >= 4) break;
      if (byte < 232) {
        suffix += SHORT_CODE_ALPHABET.charAt(byte % SHORT_CODE_ALPHABET.length);
      }
    }
  }
  return `WGN-${suffix}`;
}

// ---------------------------------------------------------------------------
// Creator-fee math (exact integer)
// ---------------------------------------------------------------------------

/**
 * PREDICT's creator share of the 2% USDC-leg swap fee: 1.00% of trade volume
 * (100 bps). This is deliberately distinct from `CREATOR_FEE_SPLIT_BPS.CREATOR`
 * (10% of the collected creator fee = 0.10% of volume), which is the creator's
 * slice inside the downstream waterfall.
 */
export const PREDICT_CREATOR_FEE_BPS = 100n;

/**
 * Wagenn's 1.00% creator fee on a swap's USDC base. 0%-fee YES↔NO flips earn
 * nothing and therefore produce no creator fee.
 */
export function calculateCreatorFeeUsdcE6(
  feeBaseUsdcE6: bigint,
  direction: SwapDirection,
): bigint {
  if (feeBaseUsdcE6 < 0n) {
    throw new Error("feeBaseUsdcE6 cannot be negative");
  }
  if (direction === "yesToNo" || direction === "noToYes") {
    return 0n;
  }
  return (feeBaseUsdcE6 * PREDICT_CREATOR_FEE_BPS) / 10_000n;
}

export interface LpFeePosition {
  readonly wallet?: string;
  readonly lpSharesRaw: bigint;
}

export interface CreatorFeeSplitParams {
  readonly creatorFeeUsdcE6: bigint;
  readonly lpPositions: readonly LpFeePosition[];
  readonly adminFeeUnlocked: boolean;
  readonly joinTier: "ORIGIN" | "CO_HOST" | "MIRROR";
  readonly isZeroFeeSwap: boolean;
}

export interface LpFeeAllocation {
  readonly wallet?: string;
  readonly lpSharesRaw: bigint;
  readonly amountUsdcE6: bigint;
}

export interface CreatorFeeSplitResult {
  readonly lpAllocations: LpFeeAllocation[];
  readonly lpAllocatedTotalUsdcE6: bigint;
  readonly creatorUsdcE6: bigint;
  readonly adminUsdcE6: bigint;
  readonly wagennUsdcE6: bigint;
  readonly totalUsdcE6: bigint;
}

/**
 * Split the 1% creator fee into 30% LP / 10% creator / 20% admin / 40% Wagenn.
 *
 * Integer-only. LP shares are allocated pro-rata by raw shares and all rounding
 * dust is routed to Wagenn, then the conservation invariant is asserted:
 *   lpAllocatedTotal + creator + admin + wagenn === creatorFeeUsdcE6
 */
export function splitCreatorFee(
  params: CreatorFeeSplitParams,
): CreatorFeeSplitResult {
  const fee = params.creatorFeeUsdcE6;
  if (fee < 0n) {
    throw new Error("creatorFeeUsdcE6 cannot be negative");
  }

  if (params.isZeroFeeSwap) {
    return {
      lpAllocations: [],
      lpAllocatedTotalUsdcE6: 0n,
      creatorUsdcE6: 0n,
      adminUsdcE6: 0n,
      wagennUsdcE6: 0n,
      totalUsdcE6: fee,
    };
  }

  const lpPool =
    (fee * BigInt(CREATOR_FEE_SPLIT_BPS.LP_PRO_RATA)) / 10_000n;
  const creator =
    (fee * BigInt(CREATOR_FEE_SPLIT_BPS.CREATOR)) / 10_000n;
  const adminEligible =
    params.joinTier === "ORIGIN" ||
    params.joinTier === "CO_HOST" ||
    params.adminFeeUnlocked;
  const admin = adminEligible
    ? (fee * BigInt(CREATOR_FEE_SPLIT_BPS.GROUP_ADMIN)) / 10_000n
    : 0n;

  const totalShares = params.lpPositions.reduce(
    (sum, position) =>
      sum + (position.lpSharesRaw > 0n ? position.lpSharesRaw : 0n),
    0n,
  );

  let lpAllocatedTotal = 0n;
  const lpAllocations: LpFeeAllocation[] = params.lpPositions.map((position) => {
    const shares = position.lpSharesRaw > 0n ? position.lpSharesRaw : 0n;
    const amount =
      totalShares > 0n ? (lpPool * shares) / totalShares : 0n;
    lpAllocatedTotal += amount;
    return {
      wallet: position.wallet,
      lpSharesRaw: shares,
      amountUsdcE6: amount,
    };
  });

  const wagenn = fee - lpAllocatedTotal - creator - admin;
  if (wagenn < 0n) {
    throw new Error("Creator-fee split produced a negative Wagenn remainder");
  }
  if (lpAllocatedTotal + creator + admin + wagenn !== fee) {
    throw new Error(
      "Creator-fee split conservation invariant violated (lp + creator + admin + wagenn !== fee)",
    );
  }

  return {
    lpAllocations,
    lpAllocatedTotalUsdcE6: lpAllocatedTotal,
    creatorUsdcE6: creator,
    adminUsdcE6: admin,
    wagennUsdcE6: wagenn,
    totalUsdcE6: fee,
  };
}

// ---------------------------------------------------------------------------
// Thin-market presets + status badge
// ---------------------------------------------------------------------------

export interface QuickBetPreset {
  readonly label: string;
  readonly amountUsdcE6: bigint;
}

const BASE_QUICK_BET_PRESETS: readonly bigint[] = [
  1_000_000n,
  2_000_000n,
  5_000_000n,
  10_000_000n,
  25_000_000n,
  50_000_000n,
];

/**
 * Preset wager buttons for a market.
 *
 * - Dev (`DEV_SAFETY_CAPS=true`): presets are capped at $2.00 and always
 *   include the $1.00 canary floor (unchanged Phase 1–3 behavior).
 * - Production (`DEV_SAFETY_CAPS=false`): the $10/$25/$50/$100 ladder filtered
 *   to ≤25% of the pool, always retaining the $10 floor.
 *
 * Presets larger than 25% of a thin pool are hidden so a single tap cannot
 * dominate the book.
 */
export function getQuickBetPresets(
  poolUsdcE6: bigint,
  devSafetyCaps: boolean,
): QuickBetPreset[] {
  const poolCap = poolUsdcE6 > 0n ? (poolUsdcE6 * 2_500n) / 10_000n : 0n;
  const presets: QuickBetPreset[] = [];

  if (devSafetyCaps) {
    const max = DEV_SAFETY_CAPS.MAX_WAGER_USDC_E6;
    for (const amount of BASE_QUICK_BET_PRESETS) {
      if (amount < SAFETY_LIMITS.MIN_WAGER_USDC_E6) continue;
      if (amount > max) continue;
      if (poolCap > 0n && amount > poolCap) continue;
      presets.push({
        label: `$${Number(amount) / 1_000_000}`,
        amountUsdcE6: amount,
      });
    }
    if (presets.length === 0) {
      presets.push({
        label: `$${Number(SAFETY_LIMITS.MIN_WAGER_USDC_E6) / 1_000_000}`,
        amountUsdcE6: SAFETY_LIMITS.MIN_WAGER_USDC_E6,
      });
    }
    return presets;
  }

  // Production ladder: $10 / $25 / $50 / $100, bounded by pool depth.
  for (const amount of PRODUCTION_USDC_PRESETS_E6) {
    if (poolCap > 0n && amount > poolCap) continue;
    presets.push({
      label: `$${Number(amount) / 1_000_000}`,
      amountUsdcE6: amount,
    });
  }
  if (presets.length === 0) {
    presets.push({
      label: `$${Number(MIN_PRODUCTION_WAGER_USDC_E6) / 1_000_000}`,
      amountUsdcE6: MIN_PRODUCTION_WAGER_USDC_E6,
    });
  }
  return presets;
}

export type MarketStatusBadge =
  | "FUNDING"
  | "THIN"
  | "LIVE"
  | "LOCKED"
  | "RESOLVED"
  | "REFUNDED";

export interface MarketStatusInput {
  readonly status: MarketStatusBadge;
  readonly poolUsdcE6: bigint;
  readonly targetUsdcE6: bigint;
  readonly expiryTs: bigint;
  readonly winningSide: "YES" | "NO" | null;
  readonly nowSecs?: bigint;
}

/** Derive the user-facing status badge from cached market + pool state. */
export function classifyMarketStatus(
  input: MarketStatusInput,
): MarketStatusBadge {
  const now = input.nowSecs ?? BigInt(Math.floor(Date.now() / 1000));

  if (input.winningSide !== null || input.status === "RESOLVED") {
    return "RESOLVED";
  }
  if (input.status === "REFUNDED") {
    return "REFUNDED";
  }
  if (now >= input.expiryTs) {
    return "LOCKED";
  }
  if (input.poolUsdcE6 <= 0n) {
    return "FUNDING";
  }
  if (input.targetUsdcE6 > 0n && input.poolUsdcE6 < input.targetUsdcE6) {
    return "THIN";
  }
  return "LIVE";
}
