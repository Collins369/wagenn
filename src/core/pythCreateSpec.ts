/**
 * Phase 7 — `PRICE_PYTH` create-spec parsing.
 *
 * Pure, network-free parsing of the operator command
 *   `PRICE_PYTH <asset> <ABOVE|BELOW> <strike> <YYYY-MM-DD>`
 * into a normalized structured spec:
 *   - the asset ticker is normalized exactly like discovery (`$XRP`/`xrp` → `XRP`),
 *   - the strike is converted to integer micro-USD (`strike_price_e6`) with
 *     sub-$0.000001 rejection and NO silent truncation of extra decimals,
 *   - the expiry becomes Unix seconds at 23:59:59Z, validated by the repo's
 *     existing `assertExpirySanity` guard (no duplicated sanity logic).
 *
 * This module performs no network I/O and has no import-time side effects.
 */
import { assertExpirySanity, type PriceOperator } from "./canonical";
import { normalizeTicker } from "./pythFeeds";

export type PythCreateSpecErrorCode =
  | "INVALID_SPEC"
  | "INVALID_STRIKE"
  | "INVALID_DATE";

/** Typed, user-safe parse error. */
export class PythCreateSpecError extends Error {
  readonly code: PythCreateSpecErrorCode;

  constructor(code: PythCreateSpecErrorCode, message: string) {
    super(message);
    this.name = "PythCreateSpecError";
    this.code = code;
  }
}

export interface PythCreateSpec {
  readonly asset: string;
  readonly operator: PriceOperator;
  readonly strikePriceE6: bigint;
  readonly expiryTs: bigint;
  readonly question: string;
}

const MICRO = 1_000_000n;
const STRIKE_PATTERN = /^\d+(\.\d{1,6})?$/;
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * Parse a user strike string into integer micro-USD.
 *
 * Accepts `$`, `_` thousands separators, and up to 6 fractional digits.
 * Rejects scientific notation, negatives, sub-$0.000001 values, and >6
 * fractional digits (never silently truncates).
 */
export function parseStrikeToE6(text: string): bigint {
  const cleaned = text.trim().replace(/_/g, "").replace(/^\$/, "");
  if (!STRIKE_PATTERN.test(cleaned)) {
    throw new PythCreateSpecError(
      "INVALID_STRIKE",
      `Invalid strike price "${text.trim()}": use a positive USD amount with at most 6 decimals.`,
    );
  }

  const [wholePart = "0", fractionPart = ""] = cleaned.split(".");
  const fractionPadded = fractionPart.padEnd(6, "0");
  const e6 = BigInt(wholePart) * MICRO + BigInt(fractionPadded);

  if (e6 < 1n) {
    throw new PythCreateSpecError(
      "INVALID_STRIKE",
      `Strike price "${text.trim()}" is below the minimum of $0.000001.`,
    );
  }
  return e6;
}

/** Format an integer micro-USD value back to a compact decimal string. */
function formatE6(value: bigint): string {
  const whole = value / MICRO;
  const fraction = (value % MICRO).toString().padStart(6, "0").replace(/0+$/, "");
  return fraction.length > 0 ? `${whole}.${fraction}` : `${whole}`;
}

/** Parse a `YYYY-MM-DD` date into Unix seconds at 23:59:59Z, strictly validated. */
function parseExpiryToEpochSeconds(date: string): bigint {
  const match = DATE_PATTERN.exec(date);
  if (!match) {
    throw new PythCreateSpecError(
      "INVALID_DATE",
      `Invalid expiry date "${date}": expected YYYY-MM-DD.`,
    );
  }
  const [, year, month, day] = match;
  const y = Number(year);
  const m = Number(month);
  const d = Number(day);
  const parsedMs = Date.parse(`${date}T23:59:59Z`);
  if (!Number.isFinite(parsedMs)) {
    throw new PythCreateSpecError(
      "INVALID_DATE",
      `Invalid expiry date "${date}": expected YYYY-MM-DD.`,
    );
  }
  // Reject rollovers (e.g. 2026-02-31 becomes March) by round-tripping fields.
  const check = new Date(parsedMs);
  if (
    check.getUTCFullYear() !== y ||
    check.getUTCMonth() + 1 !== m ||
    check.getUTCDate() !== d
  ) {
    throw new PythCreateSpecError(
      "INVALID_DATE",
      `Invalid expiry date "${date}": expected YYYY-MM-DD.`,
    );
  }
  return BigInt(Math.floor(parsedMs / 1000));
}

/**
 * Parse a full `PRICE_PYTH` create command.
 *
 * Requires exactly five tokens: `PRICE_PYTH <asset> <ABOVE|BELOW> <strike>
 * <YYYY-MM-DD>`. The command and operator are case-insensitive; extra or
 * missing tokens are rejected.
 */
export function parsePythCreateSpec(raw: string): PythCreateSpec {
  const tokens = raw.trim().split(/\s+/).filter(Boolean);
  if (tokens.length !== 5) {
    throw new PythCreateSpecError(
      "INVALID_SPEC",
      "Usage: /create PRICE_PYTH <asset> <ABOVE|BELOW> <strike> <YYYY-MM-DD>",
    );
  }

  const [command, assetToken, operatorToken, strikeToken, date] = tokens as [
    string,
    string,
    string,
    string,
    string,
  ];

  if (command.toUpperCase() !== "PRICE_PYTH") {
    throw new PythCreateSpecError(
      "INVALID_SPEC",
      "Usage: /create PRICE_PYTH <asset> <ABOVE|BELOW> <strike> <YYYY-MM-DD>",
    );
  }

  const operator = operatorToken.toUpperCase();
  if (operator !== "ABOVE" && operator !== "BELOW") {
    throw new PythCreateSpecError(
      "INVALID_SPEC",
      `Invalid operator "${operatorToken}": expected ABOVE or BELOW.`,
    );
  }

  // Throws `PythFeedUnavailableError` (INVALID_TICKER) on a bad ticker; both are
  // user-safe and handled uniformly by the callers.
  const asset = normalizeTicker(assetToken);

  const strikePriceE6 = parseStrikeToE6(strikeToken);
  const expiryTs = parseExpiryToEpochSeconds(date);
  assertExpirySanity(expiryTs);

  const relation = operator === "ABOVE" ? "above" : "below";
  const question = `Will ${asset}/USD be ${relation} $${formatE6(
    strikePriceE6,
  )} by ${date} 23:59 UTC?`;

  return {
    asset,
    operator,
    strikePriceE6,
    expiryTs,
    question,
  };
}
