/**
 * Phase 1 — canonical market helpers.
 *
 * Covers deterministic SHA-256 Pyth hashing, timestamp/wager sanity guards,
 * short codes, the exact integer 30/10/20/40 creator-fee waterfall (with the
 * conservation invariant), thin-market presets, and status classification.
 *
 * No network, no `.env`, no signing.
 */
import { describe, expect, test } from "bun:test";

import { createHash } from "crypto";

import {
  CREATOR_FEE_SPLIT_BPS,
  DEV_SAFETY_CAPS,
  SAFETY_LIMITS,
} from "../src/config";
import {
  PREDICT_CREATOR_FEE_BPS,
  assertExpirySanity,
  assertWagerFloor,
  calculateCreatorFeeUsdcE6,
  classifyMarketStatus,
  computePythCanonicalHash,
  generateShortCode,
  getQuickBetPresets,
  normalizePythCanonicalInput,
  splitCreatorFee,
} from "../src/core/canonical";

describe("canonical Pyth hashing", () => {
  const FEED = "0xEF0D8B6FDA2CEBA41DA15D4095D1DA392A0D2F8ED0C6C7BC0F4CFAC8C280B56D";

  test("normalizes asset case, 0x prefix and feed case", () => {
    const normalized = normalizePythCanonicalInput({
      asset: " sol ",
      pythFeedId: FEED,
      operator: "ABOVE",
      strikePriceE6: 200_000_000n,
      expiryTs: 1_800_000_000n,
    });
    expect(normalized.asset).toBe("SOL");
    expect(normalized.pythFeedId).toBe(FEED.slice(2).toLowerCase());
    expect(normalized.strikePriceE6).toBe("200000000");
    expect(normalized.expiryTs).toBe("1800000000");
  });

  test("is a deterministic sha256 of the exact normalized payload", () => {
    const input = {
      asset: "sol",
      pythFeedId: FEED,
      operator: "ABOVE" as const,
      strikePriceE6: 200_000_000n,
      expiryTs: 1_800_000_000n,
    };
    const normalized = {
      asset: "SOL",
      pythFeedId: FEED.slice(2).toLowerCase(),
      operator: "ABOVE",
      strikePriceE6: "200000000",
      expiryTs: "1800000000",
    };
    const expected = createHash("sha256")
      .update(JSON.stringify(normalized), "utf8")
      .digest("hex");
    const hash = computePythCanonicalHash(input);
    expect(hash).toBe(expected);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    // Same market + different case/prefix ⇒ identical hash.
    expect(
      computePythCanonicalHash({ ...input, asset: "SOL", pythFeedId: FEED.slice(2) }),
    ).toBe(hash);
    // Any material field change ⇒ different hash.
    expect(computePythCanonicalHash({ ...input, expiryTs: 1_800_000_001n })).not.toBe(
      hash,
    );
    expect(computePythCanonicalHash({ ...input, strikePriceE6: 200_000_001n })).not.toBe(
      hash,
    );
  });

  test("rejects negative strike/expiry inputs", () => {
    expect(() =>
      normalizePythCanonicalInput({
        asset: "SOL",
        pythFeedId: FEED,
        operator: "ABOVE",
        strikePriceE6: -1n,
        expiryTs: 1_800_000_000n,
      }),
    ).toThrow(/strikePriceE6 cannot be negative/);
    expect(() =>
      normalizePythCanonicalInput({
        asset: "SOL",
        pythFeedId: FEED,
        operator: "ABOVE",
        strikePriceE6: 1n,
        expiryTs: -1n,
      }),
    ).toThrow(/expiryTs cannot be negative/);
  });
});

describe("timestamp + wager sanity guards", () => {
  const NOW = 1_800_000_000n;

  test("rejects millisecond-shaped timestamps outright", () => {
    expect(() => assertExpirySanity(10_000_000_000n, NOW)).toThrow(/milliseconds/);
    expect(() => assertExpirySanity(1_800_000_000_000n, NOW)).toThrow(/milliseconds/);
  });

  test("requires at least 300 seconds of future runway", () => {
    expect(() => assertExpirySanity(NOW + 300n, NOW)).toThrow(/5 minutes/);
    expect(() => assertExpirySanity(NOW + 299n, NOW)).toThrow(/5 minutes/);
    expect(() => assertExpirySanity(NOW + 301n, NOW)).not.toThrow();
  });

  test("caps expiry at the 30-day horizon", () => {
    const thirtyDays = BigInt(SAFETY_LIMITS.MAX_EXPIRY_HORIZON_SECS);
    expect(() => assertExpirySanity(NOW + thirtyDays + 1n, NOW)).toThrow(/30-day/);
    expect(() => assertExpirySanity(NOW + thirtyDays, NOW)).not.toThrow();
  });

  test("wager floor: $1.00 USDC / 0.01 SOL accepted, dust rejected", () => {
    expect(() => assertWagerFloor("USDC", 1_000_000n)).not.toThrow();
    expect(() => assertWagerFloor("USDC", 999_999n)).toThrow(/\$1.00 minimum/);
    expect(() => assertWagerFloor("SOL", 10_000_000n)).not.toThrow();
    expect(() => assertWagerFloor("SOL", 9_999_999n)).toThrow(/0.01 SOL minimum/);
    expect(() => assertWagerFloor("USDC", -1n)).toThrow(/cannot be negative/);
  });
});

describe("short codes", () => {
  test("are WGN-XXXX with an unambiguous alphabet", () => {
    const codes = Array.from({ length: 50 }, () => generateShortCode());
    for (const code of codes) {
      expect(code).toMatch(/^WGN-[A-HJ-NP-Z2-9]{4}$/);
      // Crockford ambiguity exclusions.
      expect(code.slice(4)).not.toMatch(/[ILOU01]/);
    }
    expect(new Set(codes).size).toBeGreaterThan(40);
  });
});

describe("creator-fee waterfall (30/10/20/40)", () => {
  test("split bps sum to 10,000", () => {
    const sum =
      CREATOR_FEE_SPLIT_BPS.LP_PRO_RATA +
      CREATOR_FEE_SPLIT_BPS.CREATOR +
      CREATOR_FEE_SPLIT_BPS.GROUP_ADMIN +
      CREATOR_FEE_SPLIT_BPS.WAGENN;
    expect(sum).toBe(10_000);
  });

  test("calculateCreatorFeeUsdcE6 is 1% and zero for 0%-fee flips", () => {
    expect(calculateCreatorFeeUsdcE6(100_000_000n, "usdcToYes")).toBe(1_000_000n);
    expect(calculateCreatorFeeUsdcE6(1_000_000n, "usdcToNo")).toBe(10_000n);
    expect(calculateCreatorFeeUsdcE6(100_000_000n, "yesToNo")).toBe(0n);
    expect(calculateCreatorFeeUsdcE6(100_000_000n, "noToYes")).toBe(0n);
    expect(() => calculateCreatorFeeUsdcE6(-1n, "usdcToYes")).toThrow(/negative/);
  });

  test("F1 regression — 100 bps fee rate is distinct from the 10% waterfall bucket", () => {
    expect(PREDICT_CREATOR_FEE_BPS).toBe(100n);
    expect(CREATOR_FEE_SPLIT_BPS.CREATOR).toBe(1_000);
    // The fee rate (1% of volume) must never be the creator's 10% fee slice.
    expect(PREDICT_CREATOR_FEE_BPS).not.toBe(
      BigInt(CREATOR_FEE_SPLIT_BPS.CREATOR),
    );
  });

  test("F1 regression — $1.00 volume => $0.01 fee => 0.30/0.10/0.20/0.40", () => {
    const fee = calculateCreatorFeeUsdcE6(1_000_000n, "usdcToYes");
    expect(fee).toBe(10_000n);
    const split = splitCreatorFee({
      creatorFeeUsdcE6: fee,
      lpPositions: [{ wallet: "LP", lpSharesRaw: 1n }],
      adminFeeUnlocked: false,
      joinTier: "ORIGIN",
      isZeroFeeSwap: false,
    });
    expect(split.lpAllocatedTotalUsdcE6).toBe(3_000n); // 0.30% of volume
    expect(split.creatorUsdcE6).toBe(1_000n); // 0.10% of volume
    expect(split.adminUsdcE6).toBe(2_000n); // 0.20% of volume
    expect(split.wagennUsdcE6).toBe(4_000n); // 0.40% of volume
  });

  test("conservation holds across dust and prime amounts", () => {
    for (const fee of [1n, 7n, 999n, 10_003n]) {
      const split = splitCreatorFee({
        creatorFeeUsdcE6: fee,
        lpPositions: [{ wallet: "LP", lpSharesRaw: 1n }],
        adminFeeUnlocked: false,
        joinTier: "ORIGIN",
        isZeroFeeSwap: false,
      });
      const total =
        split.lpAllocatedTotalUsdcE6 +
        split.creatorUsdcE6 +
        split.adminUsdcE6 +
        split.wagennUsdcE6;
      expect(total).toBe(fee);
      expect(split.creatorUsdcE6).toBe((fee * 1_000n) / 10_000n);
      expect(split.adminUsdcE6).toBe((fee * 2_000n) / 10_000n);
      expect(split.lpAllocatedTotalUsdcE6).toBe((fee * 3_000n) / 10_000n);
      expect(split.wagennUsdcE6).toBeGreaterThanOrEqual((fee * 4_000n) / 10_000n);
    }
  });

  test("multi-LP rounding dust is routed to Wagenn", () => {
    const fee = 10_003n;
    const split = splitCreatorFee({
      creatorFeeUsdcE6: fee,
      lpPositions: [
        { wallet: "LP1", lpSharesRaw: 1n },
        { wallet: "LP2", lpSharesRaw: 2n },
      ],
      adminFeeUnlocked: false,
      joinTier: "CO_HOST",
      isZeroFeeSwap: false,
    });
    expect(split.lpAllocations.length).toBe(2);
    const dustCheck =
      split.lpAllocatedTotalUsdcE6 +
      split.creatorUsdcE6 +
      split.adminUsdcE6 +
      split.wagennUsdcE6;
    expect(dustCheck).toBe(fee);
    // LP pool is floor(30%); per-position floors leave dust for Wagenn.
    expect(split.lpAllocatedTotalUsdcE6).toBeLessThanOrEqual((fee * 3_000n) / 10_000n);
  });

  test("admin bucket unlocks for ORIGIN/CO_HOST or an unlocked MIRROR", () => {
    const fee = 1_000_000n;
    const expectedAdmin = (fee * 2_000n) / 10_000n;
    for (const tier of ["ORIGIN", "CO_HOST"] as const) {
      const split = splitCreatorFee({
        creatorFeeUsdcE6: fee,
        lpPositions: [],
        adminFeeUnlocked: false,
        joinTier: tier,
        isZeroFeeSwap: false,
      });
      expect(split.adminUsdcE6).toBe(expectedAdmin);
    }
    const lockedMirror = splitCreatorFee({
      creatorFeeUsdcE6: fee,
      lpPositions: [],
      adminFeeUnlocked: false,
      joinTier: "MIRROR",
      isZeroFeeSwap: false,
    });
    expect(lockedMirror.adminUsdcE6).toBe(0n);
    const unlockedMirror = splitCreatorFee({
      creatorFeeUsdcE6: fee,
      lpPositions: [],
      adminFeeUnlocked: true,
      joinTier: "MIRROR",
      isZeroFeeSwap: false,
    });
    expect(unlockedMirror.adminUsdcE6).toBe(expectedAdmin);
  });

  test("0%-fee swaps are excluded from every fee bucket", () => {
    const split = splitCreatorFee({
      creatorFeeUsdcE6: 0n,
      lpPositions: [{ wallet: "LP", lpSharesRaw: 5n }],
      adminFeeUnlocked: true,
      joinTier: "ORIGIN",
      isZeroFeeSwap: true,
    });
    expect(split.lpAllocatedTotalUsdcE6).toBe(0n);
    expect(split.creatorUsdcE6).toBe(0n);
    expect(split.adminUsdcE6).toBe(0n);
    expect(split.wagennUsdcE6).toBe(0n);
    expect(split.totalUsdcE6).toBe(0n);
    expect(split.lpAllocations).toEqual([]);
  });

  test("negative creator fee is rejected", () => {
    expect(() =>
      splitCreatorFee({
        creatorFeeUsdcE6: -1n,
        lpPositions: [],
        adminFeeUnlocked: false,
        joinTier: "MIRROR",
        isZeroFeeSwap: false,
      }),
    ).toThrow(/cannot be negative/);
  });
});

describe("thin-market presets + status badges", () => {
  test("presets are capped under DEV_SAFETY_CAPS and never below the floor", () => {
    const presets = getQuickBetPresets(1_000_000_000n, true);
    expect(presets.length).toBeGreaterThan(0);
    for (const preset of presets) {
      expect(preset.amountUsdcE6).toBeLessThanOrEqual(
        DEV_SAFETY_CAPS.MAX_WAGER_USDC_E6,
      );
      expect(preset.amountUsdcE6).toBeGreaterThanOrEqual(
        SAFETY_LIMITS.MIN_WAGER_USDC_E6,
      );
    }
    expect(presets.map((p) => p.amountUsdcE6)).toContain(1_000_000n);
    expect(presets.map((p) => p.amountUsdcE6)).not.toContain(5_000_000n);
  });

  test("thin pools hide oversized presets but always keep the floor", () => {
    const presets = getQuickBetPresets(1_000_000n, true);
    expect(presets.length).toBeGreaterThanOrEqual(1);
    expect(presets[0]?.amountUsdcE6).toBe(SAFETY_LIMITS.MIN_WAGER_USDC_E6);
  });

  test("presets uncapped when DEV_SAFETY_CAPS is off", () => {
    const presets = getQuickBetPresets(1_000_000_000n, false);
    expect(presets.map((p) => p.amountUsdcE6)).toContain(25_000_000n);
    expect(presets.map((p) => p.amountUsdcE6)).toContain(50_000_000n);
  });

  test("status classifier follows lifecycle precedence", () => {
    const base = {
      status: "LIVE" as const,
      poolUsdcE6: 5_000_000n,
      targetUsdcE6: 10_000_000n,
      expiryTs: 2_000n,
      winningSide: null,
      nowSecs: 1_000n,
    };
    expect(classifyMarketStatus({ ...base, winningSide: "YES" })).toBe("RESOLVED");
    expect(classifyMarketStatus({ ...base, status: "RESOLVED" })).toBe("RESOLVED");
    expect(classifyMarketStatus({ ...base, status: "REFUNDED" })).toBe("REFUNDED");
    expect(classifyMarketStatus({ ...base, nowSecs: 2_000n })).toBe("LOCKED");
    expect(classifyMarketStatus({ ...base, poolUsdcE6: 0n })).toBe("FUNDING");
    expect(classifyMarketStatus(base)).toBe("THIN");
    expect(
      classifyMarketStatus({ ...base, poolUsdcE6: 10_000_000n }),
    ).toBe("LIVE");
  });
});
