/**
 * Phase 13 — optional leading pool seed in `/create` parsing.
 *
 * Purely offline. Proves:
 *   - seeded legacy / natural / SOCIAL forms parse a `poolUsdcE6`;
 *   - `$`, case, and up-to-6-decimal pool tokens are accepted;
 *   - pool-less forms stay byte-compatible (`poolUsdcE6 === null`);
 *   - a malformed pool is `INVALID_POOL`;
 *   - a ticker like `1INCH` is never treated as a pool;
 *   - usage examples stay inside the approved $2–$10 seed range.
 */
import { describe, expect, test } from "bun:test";

import {
  CREATE_USAGE_TEXT,
  classifyCreateSpec,
  parsePythCreateSpec,
  parsePoolToE6,
  parseSocialCreateSpec,
  PythCreateSpecError,
} from "../src/core/pythCreateSpec";

const NOW = Date.UTC(2026, 11, 7, 10, 0, 0) / 1000;

function expectPoolError(fn: () => unknown): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(PythCreateSpecError);
    expect((error as PythCreateSpecError).code).toBe("INVALID_POOL");
    return;
  }
  throw new Error("expected PythCreateSpecError(INVALID_POOL)");
}

describe("phase 13 — parsePoolToE6", () => {
  test("accepts $, separators, and up to 6 decimals", () => {
    expect(parsePoolToE6("5")).toBe(5_000_000n);
    expect(parsePoolToE6("$5")).toBe(5_000_000n);
    expect(parsePoolToE6("5.5")).toBe(5_500_000n);
    expect(parsePoolToE6("$2.00")).toBe(2_000_000n);
    expect(parsePoolToE6("1_0")).toBe(10_000_000n);
    expect(parsePoolToE6("2,5")).toBe(25_000_000n);
    expect(parsePoolToE6("0.123456")).toBe(123_456n);
  });

  test("rejects malformed / non-positive pools", () => {
    expectPoolError(() => parsePoolToE6("0"));
    expectPoolError(() => parsePoolToE6("0.000000"));
    expectPoolError(() => parsePoolToE6("5.1234567"));
    expectPoolError(() => parsePoolToE6("5."));
    expectPoolError(() => parsePoolToE6("abc"));
  });
});

describe("phase 13 — seeded PRICE_PYTH", () => {
  test("seeded legacy form carries the pool and unchanged strike/date", () => {
    const spec = parsePythCreateSpec(
      "5 PRICE_PYTH XRP ABOVE 0.5 2026-12-07",
      { nowSecs: NOW },
    );
    expect(spec.poolUsdcE6).toBe(5_000_000n);
    expect(spec.asset).toBe("XRP");
    expect(spec.operator).toBe("ABOVE");
    expect(spec.strikePriceE6).toBe(500_000n);
    expect(spec.question).toBe(
      "Will XRP/USD be above $0.5 by 2026-12-07 23:59 UTC?",
    );
  });

  test("seeded natural form supports $, case, and decimals", () => {
    const spec = parsePythCreateSpec("$5 XRP above 0.50 in 15m", {
      nowSecs: NOW,
    });
    expect(spec.poolUsdcE6).toBe(5_000_000n);
    expect(spec.expiryTs).toBe(BigInt(NOW + 15 * 60));

    const decimalPool = parsePythCreateSpec("2.5 xrp BELOW 1.25 IN 2H", {
      nowSecs: NOW,
    });
    expect(decimalPool.poolUsdcE6).toBe(2_500_000n);
  });

  test("pool-less legacy and natural forms remain byte-identical", () => {
    const legacy = parsePythCreateSpec(
      "PRICE_PYTH XRP ABOVE 0.50 2026-12-07",
      { nowSecs: NOW },
    );
    expect(legacy.poolUsdcE6).toBeNull();
    expect(legacy.question).toBe(
      "Will XRP/USD be above $0.5 by 2026-12-07 23:59 UTC?",
    );

    const natural = parsePythCreateSpec("XRP above 0.50 in 15m", {
      nowSecs: NOW,
    });
    expect(natural.poolUsdcE6).toBeNull();
    expect(natural.question).toBe(
      "Will XRP/USD be above $0.5 by 2026-12-07 10:15 UTC?",
    );
  });

  test("a malformed pool is INVALID_POOL", () => {
    expectPoolError(() =>
      parsePythCreateSpec("5.1234567 XRP above 0.5 in 15m", { nowSecs: NOW }),
    );
    expectPoolError(() =>
      parsePythCreateSpec("0 XRP above 0.5 in 15m", { nowSecs: NOW }),
    );
  });

  test("a ticker like 1INCH is not a pool", () => {
    const spec = parsePythCreateSpec("1INCH above 0.5 in 15m", {
      nowSecs: NOW,
    });
    expect(spec.poolUsdcE6).toBeNull();
    expect(spec.asset).toBe("1INCH");
  });
});

describe("phase 13 — seeded SOCIAL", () => {
  test("5 \"Will ...?\" 15m carries the pool and strips it from the question", () => {
    const spec = parseSocialCreateSpec('5 "Will it rain?" 15m', {
      nowSecs: NOW,
    });
    expect(spec.poolUsdcE6).toBe(5_000_000n);
    expect(spec.question).toBe("Will it rain?");
    expect(spec.expiryTs).toBe(BigInt(NOW + 15 * 60));
  });

  test("pool-less SOCIAL remains poolUsdcE6 null", () => {
    const spec = parseSocialCreateSpec('"Will it rain?" 15m', {
      nowSecs: NOW,
    });
    expect(spec.poolUsdcE6).toBeNull();
  });

  test("seeded malformed pool is INVALID_POOL", () => {
    expectPoolError(() =>
      parseSocialCreateSpec('5.1234567 "Will it rain?" 15m', { nowSecs: NOW }),
    );
  });
});

describe("phase 13 — classifier + usage", () => {
  test("seeded forms route to the correct kind", () => {
    expect(classifyCreateSpec("5 PRICE_PYTH XRP ABOVE 0.5 2026-12-07")).toBe(
      "PRICE_PYTH",
    );
    expect(classifyCreateSpec("$5 XRP above 0.50 in 15m")).toBe("PRICE_PYTH");
    expect(classifyCreateSpec('5 "Will it rain?" 15m')).toBe("SOCIAL");
    expect(classifyCreateSpec("1INCH above 0.5 in 15m")).toBe("PRICE_PYTH");
  });

  test("usage examples stay in the approved $2–$10 range (never 50)", () => {
    expect(CREATE_USAGE_TEXT).toContain("Seeded: 5 ");
    expect(CREATE_USAGE_TEXT).toContain("$2–$10");
    expect(CREATE_USAGE_TEXT).not.toContain("Seeded: 50");
  });
});
