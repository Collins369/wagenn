/**
 * Phase 7 — `PRICE_PYTH` create-spec parsing unit tests.
 *
 * Covers strike → integer micro-USD conversion (including the sub-$0.000001
 * floor, >6-decimal rejection, and separators), full spec parsing (case
 * insensitivity, `$` ticker normalization, strict date/token validation), and
 * canonical-hash determinism (`xrp` vs `$XRP`).
 *
 * Pure and offline.
 */
import { describe, expect, test } from "bun:test";

import { computePythCanonicalHash } from "../src/core/canonical";
import {
  parsePythCreateSpec,
  parseStrikeToE6,
  PythCreateSpecError,
  type PythCreateSpecErrorCode,
} from "../src/core/pythCreateSpec";

const FEED_ID = `0x${"ab".repeat(32)}`;

/** A date `daysAhead` whole days in the future (within the 30-day horizon). */
function futureDate(daysAhead = 2): string {
  const ms = Date.now() + daysAhead * 86_400_000;
  return new Date(ms).toISOString().slice(0, 10);
}

function expectSpecError(
  fn: () => unknown,
  code?: PythCreateSpecErrorCode,
): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(PythCreateSpecError);
    if (code) expect((error as PythCreateSpecError).code).toBe(code);
    return;
  }
  throw new Error("expected PythCreateSpecError");
}

// ---------------------------------------------------------------------------
// parseStrikeToE6
// ---------------------------------------------------------------------------

describe("parseStrikeToE6", () => {
  test("accepted values", () => {
    expect(parseStrikeToE6("0.000001")).toBe(1n);
    expect(parseStrikeToE6("0.5")).toBe(500_000n);
    expect(parseStrikeToE6("200")).toBe(200_000_000n);
    expect(parseStrikeToE6("$200")).toBe(200_000_000n);
    expect(parseStrikeToE6("1_000")).toBe(1_000_000_000n);
    expect(parseStrikeToE6("$1_000.25")).toBe(1_000_250_000n);
    expect(parseStrikeToE6("123.456789")).toBe(123_456_789n);
  });

  test("sub-$0.000001 values are rejected", () => {
    expectSpecError(() => parseStrikeToE6("0.0000001"), "INVALID_STRIKE");
    expectSpecError(() => parseStrikeToE6("0"), "INVALID_STRIKE");
    expectSpecError(() => parseStrikeToE6("0.000000"), "INVALID_STRIKE");
  });

  test("scientific notation, negatives, and >6 decimals are rejected (no truncation)", () => {
    expectSpecError(() => parseStrikeToE6("1e6"), "INVALID_STRIKE");
    expectSpecError(() => parseStrikeToE6("-5"), "INVALID_STRIKE");
    expectSpecError(() => parseStrikeToE6("1.1234567"), "INVALID_STRIKE");
    expectSpecError(() => parseStrikeToE6(".5"), "INVALID_STRIKE");
    expectSpecError(() => parseStrikeToE6("abc"), "INVALID_STRIKE");
  });
});

// ---------------------------------------------------------------------------
// parsePythCreateSpec
// ---------------------------------------------------------------------------

describe("parsePythCreateSpec", () => {
  test("valid ABOVE spec", () => {
    const date = futureDate(2);
    const spec = parsePythCreateSpec(`PRICE_PYTH SOL ABOVE 200 ${date}`);
    expect(spec.asset).toBe("SOL");
    expect(spec.operator).toBe("ABOVE");
    expect(spec.strikePriceE6).toBe(200_000_000n);
    expect(spec.expiryTs).toBe(
      BigInt(Math.floor(Date.parse(`${date}T23:59:59Z`) / 1000)),
    );
    expect(spec.question).toContain("SOL/USD");
    expect(spec.question).toContain("above");
    expect(spec.question).toContain("$200");
  });

  test("command and operator are case-insensitive; $ticker is normalized", () => {
    const date = futureDate(3);
    const spec = parsePythCreateSpec(`price_pyth $xrp below 0.5 ${date}`);
    expect(spec.asset).toBe("XRP");
    expect(spec.operator).toBe("BELOW");
    expect(spec.strikePriceE6).toBe(500_000n);
    expect(spec.question).toContain("below");
    expect(spec.question).toContain("$0.5");
  });

  test("malformed token counts are rejected", () => {
    const date = futureDate(2);
    expectSpecError(
      () => parsePythCreateSpec(`PRICE_PYTH SOL ABOVE 200 ${date} extra`),
      "INVALID_SPEC",
    );
    expectSpecError(
      () => parsePythCreateSpec(`PRICE_PYTH SOL ABOVE 200`),
      "INVALID_SPEC",
    );
    expectSpecError(
      () => parsePythCreateSpec(`SOCIAL SOL ABOVE 200 ${date}`),
      "INVALID_SPEC",
    );
    expectSpecError(
      () => parsePythCreateSpec(`PRICE_PYTH SOL MAYBE 200 ${date}`),
      "INVALID_SPEC",
    );
  });

  test("malformed / rolled-over dates are rejected", () => {
    expectSpecError(
      () => parsePythCreateSpec("PRICE_PYTH SOL ABOVE 200 2026-13-01"),
      "INVALID_DATE",
    );
    expectSpecError(
      () => parsePythCreateSpec("PRICE_PYTH SOL ABOVE 200 2026-02-31"),
      "INVALID_DATE",
    );
    expectSpecError(
      () => parsePythCreateSpec("PRICE_PYTH SOL ABOVE 200 20260101"),
      "INVALID_DATE",
    );
  });

  test("expiry beyond the 30-day horizon is rejected by assertExpirySanity", () => {
    const farDate = futureDate(60);
    expect(() =>
      parsePythCreateSpec(`PRICE_PYTH SOL ABOVE 200 ${farDate}`),
    ).toThrow();
  });
});

// ---------------------------------------------------------------------------
// Canonical determinism
// ---------------------------------------------------------------------------

describe("canonical hash determinism", () => {
  test("xrp and $XRP parse to the same asset and yield identical hashes", () => {
    const date = futureDate(2);
    const a = parsePythCreateSpec(`PRICE_PYTH xrp ABOVE 1.25 ${date}`);
    const b = parsePythCreateSpec(`PRICE_PYTH $XRP ABOVE 1.25 ${date}`);

    expect(a.asset).toBe("XRP");
    expect(b.asset).toBe("XRP");
    expect(a.operator).toBe(b.operator);
    expect(a.strikePriceE6).toBe(b.strikePriceE6);
    expect(a.expiryTs).toBe(b.expiryTs);

    const hashA = computePythCanonicalHash({
      asset: a.asset,
      pythFeedId: FEED_ID,
      operator: a.operator,
      strikePriceE6: a.strikePriceE6,
      expiryTs: a.expiryTs,
    });
    const hashB = computePythCanonicalHash({
      asset: b.asset,
      pythFeedId: FEED_ID,
      operator: b.operator,
      strikePriceE6: b.strikePriceE6,
      expiryTs: b.expiryTs,
    });
    expect(hashA).toBe(hashB);
  });
});
