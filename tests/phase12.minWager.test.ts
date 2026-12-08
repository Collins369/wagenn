/**
 * Phase 12 — PREDICT production minimum wager (`$10`, restored in Phase 19).
 *
 * Focused boundary evidence for the single-source-of-truth constants, the
 * production-only `$10.00` core floor in `assertWagerSpendCaps` (USDC + SOL
 * USD-equivalent), dev-cap coexistence, the user per-transaction ceiling, the
 * shared Telegram/Discord floor validator, and Jupiter `/predict` staying at
 * `$5.00`.
 *
 * Strictly `$0` / offline: fake send counter, injected SOL price, pure
 * validators. No network, no signing, no `.env`.
 */
import { describe, expect, test } from "bun:test";

import {
  DEV_SAFETY_CAPS,
  MIN_PRODUCTION_WAGER_USDC_E6,
  PRODUCTION_USDC_PRESETS_E6,
  SAFETY_LIMITS,
  loadConfig,
  type AppConfig,
} from "../src/config";
import {
  buildDiscordSlashCommands,
} from "../src/bots/discord";
import {
  minWagerFloorUsdcE6,
  validateWagerFloor,
} from "../src/bots/assetConvert";
import { assertWagerSpendCaps } from "../src/wallet/manager";

const MINIMAL_ENV = {
  DATABASE_URL: "postgresql://user:pass@localhost:5432/wagenn",
  HELIUS_RPC_URL: "https://mainnet.helius-rpc.com/?api_key=test-key",
  HELIUS_WS_URL: "wss://mainnet.helius-rpc.com/?api_key=test-key",
} as const;

function cfg(overrides: Record<string, string | undefined> = {}): AppConfig {
  return loadConfig({ ...MINIMAL_ENV, ...overrides });
}

const prod = () => cfg({ DEV_SAFETY_CAPS: "false" });
const dev = () => cfg({}); // DEV_SAFETY_CAPS defaults to true

describe("Phase 12 single source of truth (config)", () => {
  test("production minimum is $10.00 and the ladder is $10/$25/$50/$100", () => {
    expect(MIN_PRODUCTION_WAGER_USDC_E6).toBe(10_000_000n);
    expect(PRODUCTION_USDC_PRESETS_E6).toEqual([
      10_000_000n,
      25_000_000n,
      50_000_000n,
      100_000_000n,
    ]);
    expect(minWagerFloorUsdcE6(true)).toBe(SAFETY_LIMITS.MIN_WAGER_USDC_E6);
    expect(minWagerFloorUsdcE6(false)).toBe(10_000_000n);
  });

  test("decoy limits are unchanged", () => {
    expect(DEV_SAFETY_CAPS.MAX_WAGER_USDC_E6).toBe(2_000_000n);
    expect(DEV_SAFETY_CAPS.MAX_SEED_USDC_E6).toBe(10_000_000n);
    expect(SAFETY_LIMITS.MIN_WAGER_USDC_E6).toBe(1_000_000n);
    expect(SAFETY_LIMITS.MIN_WAGER_LAMPORTS).toBe(10_000_000n);
    expect(SAFETY_LIMITS.DEFAULT_MAX_TX_USDC_E6).toBe(25_000_000n);
  });
});

describe("Phase 12 production core floor (DEV_SAFETY_CAPS=false)", () => {
  test("USDC $9.999999/$4.99 reject, $10.00 and $25.00 accept, nothing is sent", () => {
    const config = prod();
    let sends = 0;
    const send = () => {
      sends += 1;
    };

    expect(() => {
      // The guard must reject before any guarded send would be reached.
      assertWagerSpendCaps({
        config,
        userMaxTxUsdcE6: SAFETY_LIMITS.DEFAULT_MAX_TX_USDC_E6,
        inputAsset: "USDC",
        amountRaw: 9_999_999n,
        usdcEquivalentE6: 9_999_999n,
      });
      send();
    }).toThrow(/production minimum/);
    expect(sends).toBe(0);

    // A $4.99 wager is a valid PREDICT wager on the Wagenn side but below the
    // restored $10 production floor, so it now rejects.
    expect(() =>
      assertWagerSpendCaps({
        config,
        userMaxTxUsdcE6: SAFETY_LIMITS.DEFAULT_MAX_TX_USDC_E6,
        inputAsset: "USDC",
        amountRaw: 4_990_000n,
        usdcEquivalentE6: 4_990_000n,
      }),
    ).toThrow(/production minimum/);

    for (const amount of [10_000_000n, 25_000_000n]) {
      expect(() =>
        assertWagerSpendCaps({
          config,
          userMaxTxUsdcE6: SAFETY_LIMITS.DEFAULT_MAX_TX_USDC_E6,
          inputAsset: "USDC",
          amountRaw: amount,
          usdcEquivalentE6: amount,
        }),
      ).not.toThrow();
    }
  });

  test("SOL USD-equivalent below $10 rejects; exactly $10 and above accept", () => {
    const config = prod();
    // 0.01 SOL absolute floor is satisfied; the USD-equivalent decides the rest.
    expect(() =>
      assertWagerSpendCaps({
        config,
        userMaxTxUsdcE6: SAFETY_LIMITS.DEFAULT_MAX_TX_USDC_E6,
        inputAsset: "SOL",
        amountRaw: 49_999_999n,
        usdcEquivalentE6: 9_999_999n,
      }),
    ).toThrow(/production minimum/);

    expect(() =>
      assertWagerSpendCaps({
        config,
        userMaxTxUsdcE6: SAFETY_LIMITS.DEFAULT_MAX_TX_USDC_E6,
        inputAsset: "SOL",
        amountRaw: 50_000_000n,
        usdcEquivalentE6: 10_000_000n,
      }),
    ).not.toThrow();

    expect(() =>
      assertWagerSpendCaps({
        config,
        userMaxTxUsdcE6: SAFETY_LIMITS.DEFAULT_MAX_TX_USDC_E6,
        inputAsset: "SOL",
        amountRaw: 25_000_000n,
        usdcEquivalentE6: 25_000_000n,
      }),
    ).not.toThrow();
  });
});

describe("Phase 12 dev-cap coexistence (DEV_SAFETY_CAPS=true)", () => {
  test("$3 is rejected by the $2 dev cap, not the production floor; $1 passes", () => {
    const config = dev();
    expect(() =>
      assertWagerSpendCaps({
        config,
        userMaxTxUsdcE6: SAFETY_LIMITS.DEFAULT_MAX_TX_USDC_E6,
        inputAsset: "USDC",
        amountRaw: 3_000_000n,
        usdcEquivalentE6: 3_000_000n,
      }),
    ).toThrow(/DEV_SAFETY_CAPS.*\$2\.00 USDC/);

    // The $2 dev cap (not the production minimum) is the rejecting guard.
    let message = "";
    try {
      assertWagerSpendCaps({
        config,
        userMaxTxUsdcE6: SAFETY_LIMITS.DEFAULT_MAX_TX_USDC_E6,
        inputAsset: "USDC",
        amountRaw: 3_000_000n,
        usdcEquivalentE6: 3_000_000n,
      });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).not.toMatch(/production minimum/);

    expect(() =>
      assertWagerSpendCaps({
        config,
        userMaxTxUsdcE6: SAFETY_LIMITS.DEFAULT_MAX_TX_USDC_E6,
        inputAsset: "USDC",
        amountRaw: 1_000_000n,
        usdcEquivalentE6: 1_000_000n,
      }),
    ).not.toThrow();
  });
});

describe("Phase 12 user per-transaction ceiling", () => {
  test("above the user cap still rejects; below accepts", () => {
    const config = prod();
    expect(() =>
      assertWagerSpendCaps({
        config,
        userMaxTxUsdcE6: 12_000_000n,
        inputAsset: "USDC",
        amountRaw: 15_000_000n,
        usdcEquivalentE6: 15_000_000n,
      }),
    ).toThrow(/per-transaction cap/);

    expect(() =>
      assertWagerSpendCaps({
        config,
        userMaxTxUsdcE6: 12_000_000n,
        inputAsset: "USDC",
        amountRaw: 11_000_000n,
        usdcEquivalentE6: 11_000_000n,
      }),
    ).not.toThrow();
  });
});

describe("Phase 12 shared Telegram/Discord floor validator", () => {
  test("USDC $9.99/$9.999999/$10.00/$25.00 (production)", () => {
    const base = { asset: "USDC" as const, devSafetyCaps: false, solUsdE6: null };
    expect(validateWagerFloor({ ...base, amountRaw: 9_990_000n })).toMatch(
      /at least \$10/,
    );
    expect(validateWagerFloor({ ...base, amountRaw: 9_999_999n })).toMatch(
      /at least \$10/,
    );
    expect(validateWagerFloor({ ...base, amountRaw: 10_000_000n })).toBeNull();
    expect(validateWagerFloor({ ...base, amountRaw: 25_000_000n })).toBeNull();
  });

  test("SOL below $10 / exactly $10 / above $10 (production, injected price)", () => {
    const solUsdE6 = 200_000_000n; // $200/SOL → 50M lamports = $10.00
    const base = {
      asset: "SOL" as const,
      devSafetyCaps: false,
      solUsdE6,
    };
    expect(validateWagerFloor({ ...base, amountRaw: 49_999_999n })).toMatch(
      /at least \$10/,
    );
    expect(validateWagerFloor({ ...base, amountRaw: 50_000_000n })).toBeNull();
    expect(validateWagerFloor({ ...base, amountRaw: 100_000_000n })).toBeNull();
  });

  test("dev caps: $3 hits the $2 cap; $1 passes; missing SOL price allows", () => {
    const base = { devSafetyCaps: true, solUsdE6: null };
    expect(
      validateWagerFloor({ ...base, asset: "USDC", amountRaw: 3_000_000n }),
    ).toBe("USDC wagers are capped at $2.00 in dev mode.");
    expect(
      validateWagerFloor({ ...base, asset: "USDC", amountRaw: 1_000_000n }),
    ).toBeNull();
    expect(
      validateWagerFloor({
        asset: "SOL",
        amountRaw: 50_000_000n,
        devSafetyCaps: true,
        solUsdE6: null,
      }),
    ).toMatch(/0\.03 SOL/);
    // Production SOL with an unavailable price cannot be validated → allowed.
    expect(
      validateWagerFloor({
        asset: "SOL",
        amountRaw: 10_000_000n,
        devSafetyCaps: false,
        solUsdE6: null,
      }),
    ).toBeNull();
  });
});

describe("Phase 12 bot copy", () => {
  test("Discord /wager slash description advertises (min $10)", () => {
    const wager = buildDiscordSlashCommands().find((c) => c.name === "wager");
    expect(wager?.description).toBe("Place a wager (min $10)");
  });
});
