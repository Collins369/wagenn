/**
 * Shared USDC ⇄ SOL conversion + SOL preset derivation for BOTH platforms.
 *
 * This is the single source of truth for the "+3% buffer + ATA-rent" SOL
 * conversion used by Telegram and Discord alike (D6: Discord must never treat
 * raw micro-USDC as lamports). It is intentionally pure (no config, no I/O) so
 * both bots supply the live `solUsdE6` and the `DEV_SAFETY_CAPS` flag.
 */
import {
  DEV_SAFETY_CAPS,
  MIN_PRODUCTION_WAGER_USDC_E6,
  PRODUCTION_USDC_PRESETS_E6,
  SAFETY_LIMITS,
} from "../config";

/** Lamports per SOL. */
const LAMPORTS_PER_SOL = 1_000_000_000n;

export interface ConvertAmountInput {
  readonly amount: bigint;
  readonly from: "USDC" | "SOL";
  readonly to: "USDC" | "SOL";
  readonly solUsdE6: bigint | null;
  /** Extra micro-USDC to clear (e.g. dynamic ATA rent) when converting to SOL. */
  readonly extraUsdcE6?: bigint;
  readonly devSafetyCaps: boolean;
}

/**
 * Convert an amount between USDC (micro) and SOL (lamports).
 *
 * USDC → SOL applies a +3% buffer so even at 200 bps slippage the post-Jupiter
 * output still clears the wager + ATA rent; it floors at 0.01 SOL and, under dev
 * caps, clamps to the 0.03 SOL canary ceiling. This mirrors the proven Telegram
 * behavior exactly and is reused verbatim by Discord `t:` toggles (D6).
 */
export function convertAmountPure(input: ConvertAmountInput): bigint {
  const { amount, from, to, solUsdE6 } = input;
  if (from === to) return amount;
  const extraUsdcE6 = input.extraUsdcE6 ?? 0n;

  if (to === "SOL") {
    if (solUsdE6 && solUsdE6 > 0n) {
      const targetUsdcE6 = amount + (extraUsdcE6 > 0n ? extraUsdcE6 : 0n);
      const bufferedUsdcE6 = (targetUsdcE6 * 10_300n + 9_999n) / 10_000n;
      let lamports =
        (bufferedUsdcE6 * LAMPORTS_PER_SOL + solUsdE6 - 1n) / solUsdE6;
      if (lamports < SAFETY_LIMITS.MIN_WAGER_LAMPORTS) {
        lamports = SAFETY_LIMITS.MIN_WAGER_LAMPORTS;
      }
      if (
        input.devSafetyCaps &&
        lamports > DEV_SAFETY_CAPS.MAX_WAGER_LAMPORTS_E9
      ) {
        lamports = DEV_SAFETY_CAPS.MAX_WAGER_LAMPORTS_E9;
      }
      return lamports;
    }
    return 20_000_000n;
  }

  // SOL (lamports) → USDC (micro).
  if (solUsdE6 && solUsdE6 > 0n) {
    return (amount * solUsdE6) / LAMPORTS_PER_SOL;
  }
  return 2_000_000n;
}

export interface SolPreset {
  readonly lamports: bigint;
  readonly label: string;
  /** USD-equivalent micro-USD at the quote time (0n when unknown). */
  readonly usdE6: bigint;
}

/**
 * Derive SOL wager presets.
 *
 * - Dev (`devSafetyCaps=true`): the existing 0.01 / 0.02 / 0.03 SOL canary
 *   lamport presets (unchanged).
 * - Production: $10/$25/$50/$100 USD-equivalents at the live `solUsdE6` rate.
 *
 * The renderer is pure and never calls this; bots compute it with a live rate.
 */
export function computeSolPresets(
  solUsdE6: bigint | null,
  devSafetyCaps: boolean,
): SolPreset[] {
  if (devSafetyCaps || !solUsdE6 || solUsdE6 <= 0n) {
    return [10_000_000n, 20_000_000n, 30_000_000n]
      .filter((amount) => amount >= SAFETY_LIMITS.MIN_WAGER_LAMPORTS)
      .filter(
        (amount) =>
          !devSafetyCaps || amount <= DEV_SAFETY_CAPS.MAX_WAGER_LAMPORTS_E9,
      )
      .map((amount) => ({
        lamports: amount,
        label: `${(Number(amount) / 1_000_000_000).toFixed(2)} SOL`,
        usdE6:
          solUsdE6 && solUsdE6 > 0n
            ? (amount * solUsdE6) / LAMPORTS_PER_SOL
            : 0n,
      }));
  }

  // Production: shared USD ladder → ceil lamports at the live rate.
  return PRODUCTION_USDC_PRESETS_E6.map((usdE6) => {
    const lamports =
      (usdE6 * LAMPORTS_PER_SOL + solUsdE6 - 1n) / solUsdE6;
    return {
      lamports,
      label: `${(Number(lamports) / 1_000_000_000).toFixed(2)} SOL`,
      usdE6,
    };
  });
}

/** Minimum wager floor in micro-USDC for the active mode. */
export function minWagerFloorUsdcE6(devSafetyCaps: boolean): bigint {
  return devSafetyCaps
    ? SAFETY_LIMITS.MIN_WAGER_USDC_E6
    : MIN_PRODUCTION_WAGER_USDC_E6;
}

export interface WagerFloorCheckInput {
  readonly asset: "USDC" | "SOL";
  readonly amountRaw: bigint;
  readonly devSafetyCaps: boolean;
  /** Live SOL price in micro-USD (null/0 when unavailable). */
  readonly solUsdE6: bigint | null;
}

/**
 * Shared PREDICT wager floor + mode-cap validation for BOTH bots. Handles the
 * asset minimum and the `DEV_SAFETY_CAPS` ceilings (the user's per-transaction
 * cap is the caller's responsibility). Returns a user-facing message or null.
 *
 * - Dev (`devSafetyCaps`): $1.00 USDC / 0.01 SOL minimums, $2.00 / 0.03 SOL caps.
 * - Production: $10.00 USDC minimum; a SOL wager must be worth ≥ $10.00 at the
 *   live `solUsdE6` rate. A missing SOL price cannot be validated and is allowed
 *   (matches the historical bot behavior).
 */
export function validateWagerFloor(
  input: WagerFloorCheckInput,
): string | null {
  const { asset, amountRaw, devSafetyCaps, solUsdE6 } = input;

  if (asset === "USDC") {
    const floor = minWagerFloorUsdcE6(devSafetyCaps);
    if (amountRaw < floor) {
      return `USDC wagers must be at least $${Number(floor) / 1_000_000}.`;
    }
    if (devSafetyCaps && amountRaw > DEV_SAFETY_CAPS.MAX_WAGER_USDC_E6) {
      return "USDC wagers are capped at $2.00 in dev mode.";
    }
    return null;
  }

  if (devSafetyCaps && amountRaw < SAFETY_LIMITS.MIN_WAGER_LAMPORTS) {
    return "SOL wagers must be at least 0.01 SOL.";
  }
  if (devSafetyCaps && amountRaw > DEV_SAFETY_CAPS.MAX_WAGER_LAMPORTS_E9) {
    return "SOL wagers are capped at 0.03 SOL in dev mode.";
  }
  if (!devSafetyCaps && solUsdE6 !== null && solUsdE6 > 0n) {
    const usdE6 = (amountRaw * solUsdE6) / LAMPORTS_PER_SOL;
    if (usdE6 < MIN_PRODUCTION_WAGER_USDC_E6) {
      return `SOL wagers must be worth at least $${Number(MIN_PRODUCTION_WAGER_USDC_E6) / 1_000_000}.`;
    }
  }
  return null;
}
