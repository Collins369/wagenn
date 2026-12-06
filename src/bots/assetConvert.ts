/**
 * Shared USDC ⇄ SOL conversion + SOL preset derivation for BOTH platforms.
 *
 * This is the single source of truth for the "+3% buffer + ATA-rent" SOL
 * conversion used by Telegram and Discord alike (D6: Discord must never treat
 * raw micro-USDC as lamports). It is intentionally pure (no config, no I/O) so
 * both bots supply the live `solUsdE6` and the `DEV_SAFETY_CAPS` flag.
 */
import { DEV_SAFETY_CAPS, SAFETY_LIMITS } from "../config";

/** Lamports per SOL. */
const LAMPORTS_PER_SOL = 1_000_000_000n;
/** Production USD ticket ladder (mirrors `PRODUCTION_USDC_PRESETS_E6`). */
const PRODUCTION_SOL_USD_TARGETS_E6: readonly bigint[] = Object.freeze([
  10_000_000n,
  25_000_000n,
  50_000_000n,
  100_000_000n,
]);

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

  // Production: USD targets → ceil lamports at the live rate.
  return PRODUCTION_SOL_USD_TARGETS_E6.map((usdE6) => {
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
    : 10_000_000n;
}
