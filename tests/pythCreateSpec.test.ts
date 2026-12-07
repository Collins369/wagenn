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
  CREATE_USAGE_TEXT,
  MIN_EXPIRY_SECS,
  SOCIAL_QUOTE_REQUIRED_HINT,
  classifyCreateSpec,
  formatExpiryMinuteUtc,
  parsePythCreateSpec,
  parseSocialCreateSpec,
  parseStrikeToE6,
  truncateUtf8,
  PythCreateSpecError,
  type PythCreateSpecErrorCode,
} from "../src/core/pythCreateSpec";

// Monday 2026-12-07 10:00:00 UTC — a fixed clock for deterministic parsing.
const NOW = Date.UTC(2026, 11, 7, 10, 0, 0) / 1000;
const HOUR = 3_600;
const DAY = 86_400;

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

// ---------------------------------------------------------------------------
// Phase 10 — natural PRICE_PYTH grammar (deterministic `nowSecs`)
// ---------------------------------------------------------------------------

describe("parsePythCreateSpec — natural PRICE_PYTH", () => {
  test("XRP above 0.50 in 15m resolves a relative expiry", () => {
    const spec = parsePythCreateSpec("XRP above 0.50 in 15m", { nowSecs: NOW });
    expect(spec.asset).toBe("XRP");
    expect(spec.operator).toBe("ABOVE");
    expect(spec.strikePriceE6).toBe(500_000n);
    expect(spec.expiryTs).toBe(BigInt(NOW + 15 * 60));
    expect(spec.question).toBe(
      "Will XRP/USD be above $0.5 by 2026-12-07 10:15 UTC?",
    );
  });

  test("by <Day> <HH:MM> UTC picks the next upcoming UTC weekday", () => {
    const spec = parsePythCreateSpec("XRP above 0.50 by Mon 15:00 UTC", {
      nowSecs: NOW,
    });
    expect(spec.expiryTs).toBe(BigInt(NOW + 5 * HOUR));
    expect(spec.question).toBe(
      "Will XRP/USD be above $0.5 by 2026-12-07 15:00 UTC?",
    );

    // A weekday/time already passed today rolls a full week forward.
    const past = parsePythCreateSpec("XRP above 0.50 by Mon 09:00 UTC", {
      nowSecs: NOW,
    });
    expect(past.expiryTs).toBe(BigInt(NOW + 7 * DAY - 1 * HOUR));
  });

  test("by <YYYY-MM-DD> <HH:MM> UTC resolves an absolute expiry", () => {
    const spec = parsePythCreateSpec(
      "XRP above 0.50 by 2026-12-07 15:00 UTC",
      { nowSecs: NOW },
    );
    expect(spec.expiryTs).toBe(BigInt(NOW + 5 * HOUR));
    expect(spec.question).toBe(
      "Will XRP/USD be above $0.5 by 2026-12-07 15:00 UTC?",
    );
  });

  test("by <HH:MM> UTC uses today if still in the future, else tomorrow", () => {
    const future = parsePythCreateSpec("XRP above 0.50 by 15:00 UTC", {
      nowSecs: NOW,
    });
    expect(future.expiryTs).toBe(BigInt(NOW + 5 * HOUR));

    const past = parsePythCreateSpec("XRP above 0.50 by 09:00 UTC", {
      nowSecs: NOW,
    });
    expect(past.expiryTs).toBe(BigInt(NOW + DAY - HOUR));
  });

  test("optional $ and _ separators, case-insensitive, both relations", () => {
    const a = parsePythCreateSpec("$xrp BELOW $0.50 IN 2H", { nowSecs: NOW });
    expect(a.asset).toBe("XRP");
    expect(a.operator).toBe("BELOW");
    expect(a.strikePriceE6).toBe(500_000n);
    expect(a.expiryTs).toBe(BigInt(NOW + 2 * HOUR));

    const b = parsePythCreateSpec("BTC above 1_000 in 1h", { nowSecs: NOW });
    expect(b.strikePriceE6).toBe(1_000_000_000n);
  });

  test("legacy form is byte-identical and unchanged", () => {
    const spec = parsePythCreateSpec(
      "PRICE_PYTH XRP ABOVE 0.50 2026-12-07",
      { nowSecs: NOW },
    );
    expect(spec.expiryTs).toBe(
      BigInt(Math.floor(Date.parse("2026-12-07T23:59:59Z") / 1000)),
    );
    expect(spec.question).toBe(
      "Will XRP/USD be above $0.5 by 2026-12-07 23:59 UTC?",
    );
  });
});

// ---------------------------------------------------------------------------
// Phase 10 — 6m boundary, horizon, and past rejection
// ---------------------------------------------------------------------------

describe("parsePythCreateSpec — duration/expiry boundaries", () => {
  test("in 6m and in 30d are accepted", () => {
    expect(
      parsePythCreateSpec("XRP above 0.50 in 6m", { nowSecs: NOW }).expiryTs,
    ).toBe(BigInt(NOW + MIN_EXPIRY_SECS));
    expect(
      parsePythCreateSpec("XRP above 0.50 in 30d", { nowSecs: NOW }).expiryTs,
    ).toBe(BigInt(NOW + 30 * DAY));
  });

  test("in 5m and in 4m return the exact 6m error", () => {
    for (const label of ["5m", "4m"]) {
      try {
        parsePythCreateSpec(`XRP above 0.50 in ${label}`, { nowSecs: NOW });
        throw new Error("expected duration rejection");
      } catch (error) {
        expect(error).toBeInstanceOf(PythCreateSpecError);
        expect((error as PythCreateSpecError).code).toBe("INVALID_DURATION");
        expect((error as PythCreateSpecError).message).toBe(
          `Duration "${label}" is too short: minimum is 6m (expiry must be more than 5 minutes in the future).`,
        );
      }
    }
  });

  test("in 31d exceeds the 30-day horizon", () => {
    try {
      parsePythCreateSpec("XRP above 0.50 in 31d", { nowSecs: NOW });
      throw new Error("expected horizon rejection");
    } catch (error) {
      expect(error).toBeInstanceOf(PythCreateSpecError);
      expect((error as PythCreateSpecError).code).toBe("INVALID_EXPIRY");
    }
  });

  test("explicit past date is rejected; malformed forms are INVALID_SPEC", () => {
    try {
      parsePythCreateSpec("XRP above 0.50 by 2020-01-01 15:00 UTC", {
        nowSecs: NOW,
      });
      throw new Error("expected past rejection");
    } catch (error) {
      expect((error as PythCreateSpecError).code).toBe("INVALID_EXPIRY");
    }

    for (const raw of [
      "XRP above 0.50",
      "XRP above 0.50 in",
      "XRP above 0.50 in 15x",
      "hello world",
    ]) {
      try {
        parsePythCreateSpec(raw, { nowSecs: NOW });
        throw new Error(`expected rejection for ${raw}`);
      } catch (error) {
        expect(error).toBeInstanceOf(PythCreateSpecError);
        expect((error as PythCreateSpecError).code).toBe("INVALID_SPEC");
        expect((error as PythCreateSpecError).message).toBe(CREATE_USAGE_TEXT);
      }
    }

    // A malformed `by` tail is an INVALID_DATE, not a generic spec error.
    try {
      parsePythCreateSpec("XRP above 0.50 by tomorrow", { nowSecs: NOW });
      throw new Error("expected by-tail rejection");
    } catch (error) {
      expect((error as PythCreateSpecError).code).toBe("INVALID_DATE");
    }
  });
});

// ---------------------------------------------------------------------------
// Phase 10 — SOCIAL parsing
// ---------------------------------------------------------------------------

describe("parseSocialCreateSpec", () => {
  test('"Will Wagenn complete live social auto-payout?" 15m is SOCIAL', () => {
    const spec = parseSocialCreateSpec(
      '"Will Wagenn complete live social auto-payout?" 15m',
      { nowSecs: NOW },
    );
    expect(spec.question).toBe(
      "Will Wagenn complete live social auto-payout?",
    );
    expect(spec.expiryTs).toBe(BigInt(NOW + 15 * 60));
  });

  test("single and curly quotes are accepted verbatim", () => {
    expect(
      parseSocialCreateSpec("'Will it rain?' 1h", { nowSecs: NOW }).question,
    ).toBe("Will it rain?");
    expect(
      parseSocialCreateSpec("\u201cWill it rain?\u201d 1h", { nowSecs: NOW })
        .expiryTs,
    ).toBe(BigInt(NOW + HOUR));
  });

  test("unquoted question requires quotes via SOCIAL_QUOTE_REQUIRED", () => {
    try {
      parseSocialCreateSpec("Will it rain? 15m", { nowSecs: NOW });
      throw new Error("expected quote rejection");
    } catch (error) {
      expect((error as PythCreateSpecError).code).toBe("SOCIAL_QUOTE_REQUIRED");
      expect((error as PythCreateSpecError).message).toBe(
        SOCIAL_QUOTE_REQUIRED_HINT,
      );
    }
  });

  test("1–200 code points, no line breaks/control chars, 6m minimum", () => {
    expect(() =>
      parseSocialCreateSpec(`"${"a".repeat(201)}" 15m`, { nowSecs: NOW }),
    ).toThrow();
    try {
      parseSocialCreateSpec(`"${"a".repeat(201)}" 15m`, { nowSecs: NOW });
    } catch (error) {
      expect((error as PythCreateSpecError).code).toBe("INVALID_QUESTION");
    }

    try {
      parseSocialCreateSpec('"Will\nit?" 15m', { nowSecs: NOW });
    } catch (error) {
      expect((error as PythCreateSpecError).code).toBe("INVALID_QUESTION");
    }

    try {
      parseSocialCreateSpec('"Will it?" 5m', { nowSecs: NOW });
    } catch (error) {
      expect((error as PythCreateSpecError).code).toBe("INVALID_DURATION");
      expect((error as PythCreateSpecError).message).toContain("minimum is 6m");
    }
  });
});

// ---------------------------------------------------------------------------
// Phase 10 — classifier + UTF-8 truncation
// ---------------------------------------------------------------------------

describe("classifyCreateSpec", () => {
  test("routes quoted → SOCIAL, price → PRICE_PYTH, unquoted social → hint", () => {
    expect(classifyCreateSpec('  "Will it rain?" 15m')).toBe("SOCIAL");
    expect(classifyCreateSpec("'Will it rain?' 15m")).toBe("SOCIAL");
    expect(classifyCreateSpec("PRICE_PYTH XRP ABOVE 0.50 2026-12-07")).toBe(
      "PRICE_PYTH",
    );
    expect(classifyCreateSpec("XRP above 0.50 in 15m")).toBe("PRICE_PYTH");
    expect(classifyCreateSpec("$XRP below 0.5 by 15:00 UTC")).toBe("PRICE_PYTH");
    expect(classifyCreateSpec("Will it rain? 15m")).toBe("INVALID_SOCIAL_LIKE");
    expect(classifyCreateSpec("hello world")).toBe("INVALID");
    expect(classifyCreateSpec("   ")).toBe("INVALID");
  });
});

describe("truncateUtf8", () => {
  test("stops on a code-point boundary without exceeding the byte cap", () => {
    expect(truncateUtf8("hello", 10)).toBe("hello");
    expect(truncateUtf8("Will 🚀🚀 moon?", 12)).toBe("Will 🚀");
    // Multi-byte char that would overflow is dropped whole.
    expect(Buffer.byteLength(truncateUtf8("🚀🚀🚀", 8), "utf8")).toBe(8);
    expect(truncateUtf8("abc", 0)).toBe("");
  });
});

describe("formatExpiryMinuteUtc", () => {
  test("renders YYYY-MM-DD HH:MM in UTC", () => {
    expect(formatExpiryMinuteUtc(BigInt(NOW))).toBe("2026-12-07 10:00");
  });
});
