/**
 * Phase 7 + Phase 10 — create-spec parsing.
 *
 * Pure, network-free parsing of the operator `/create` command. Two families:
 *
 *   PRICE_PYTH (Phase 7 legacy + Phase 10 natural):
 *     - legacy: `PRICE_PYTH <asset> <ABOVE|BELOW> <strike> <YYYY-MM-DD>`
 *     - natural: `<asset> <above|below> <strike> in <duration>`
 *     - natural: `<asset> <above|below> <strike> by <HH:MM> UTC`
 *     - natural: `<asset> <above|below> <strike> by <Day> <HH:MM> UTC`
 *     - natural: `<asset> <above|below> <strike> by <YYYY-MM-DD> <HH:MM> UTC`
 *
 *   SOCIAL (Phase 10):
 *     - `"<question>" <duration>` (straight / single / curly quotes).
 *
 * The asset ticker is normalized exactly like discovery (`$XRP`/`xrp` → `XRP`),
 * the strike is converted to integer micro-USD (`strike_price_e6`) with no
 * silent truncation, and the expiry is validated by the repo's existing
 * `assertExpirySanity` guard (no duplicated sanity logic). `nowSecs` is
 * injectable so parsing is deterministic in tests.
 *
 * This module performs no network I/O and has no import-time side effects.
 */
import { assertExpirySanity, type PriceOperator } from "./canonical";
import { normalizeTicker } from "./pythFeeds";

export type PythCreateSpecErrorCode =
  | "INVALID_SPEC"
  | "INVALID_STRIKE"
  | "INVALID_DATE"
  | "INVALID_DURATION"
  | "INVALID_EXPIRY"
  | "INVALID_QUESTION"
  | "SOCIAL_QUOTE_REQUIRED"
  | "INVALID_POOL";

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
  /** Phase 13: optional upfront LP pool seed (micro-USDC), else `null`. */
  readonly poolUsdcE6: bigint | null;
}

export interface SocialCreateSpec {
  readonly question: string;
  readonly expiryTs: bigint;
  /** Phase 13: optional upfront LP pool seed (micro-USDC), else `null`. */
  readonly poolUsdcE6: bigint | null;
}

export interface CreateSpecParseOptions {
  /** Injected current time in Unix seconds (deterministic tests). */
  readonly nowSecs?: number;
}

const MICRO = 1_000_000n;
const STRIKE_PATTERN = /^\d+(\.\d{1,6})?$/;
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Minimum practical expiry for the natural/SOCIAL forms: 6 minutes. */
export const MIN_EXPIRY_SECS = 6 * 60;
/** Per-unit duration seconds (m|h|d, case-insensitive). */
const DURATION_UNIT_SECONDS: Record<string, number> = {
  m: 60,
  h: 3_600,
  d: 86_400,
};

// ---------------------------------------------------------------------------
// Shared usage / error strings (used verbatim by both bots)
// ---------------------------------------------------------------------------

/** Full `/create` usage with natural PRICE_PYTH, legacy, seeded, and SOCIAL examples. */
export const CREATE_USAGE_TEXT =
  "Usage: /create <spec>\n" +
  "• PRICE_PYTH: XRP above 0.50 in 15m\n" +
  "• PRICE_PYTH: XRP above 0.50 by Mon 15:00 UTC\n" +
  "• PRICE_PYTH: XRP above 0.50 by 2026-12-07 15:00 UTC\n" +
  "• Legacy: PRICE_PYTH XRP ABOVE 0.50 2026-12-07\n" +
  "• Seeded: 5 XRP above 0.50 in 15m (optional $2–$10 pool)\n" +
  '• SOCIAL: "Will Wagenn complete live social auto-payout?" 15m\n' +
  '• Seeded SOCIAL: 5 "Will ...?" 15m (optional $2–$10 pool)';

/** Shown when a social-like question was typed without quotes. */
export const SOCIAL_QUOTE_REQUIRED_HINT =
  'Social market questions must be wrapped in quotes, e.g. "Will Wagenn ship Phase 10?" 15m';

/** Exact six-minute practical-minimum error for a rejected duration. */
export function durationTooShortMessage(label: string): string {
  return `Duration "${label}" is too short: minimum is 6m (expiry must be more than 5 minutes in the future).`;
}

// ---------------------------------------------------------------------------
// Strike parsing
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Phase 13 — optional leading pool seed
// ---------------------------------------------------------------------------

/** A strictly valid pool token: optional `$`, up to 6 decimals, `_`/`,` groups. */
const POOL_TOKEN_PATTERN = /^\$?[0-9][0-9,_]*(?:\.[0-9]{1,6})?$/;
/** A numeric-ish first token that may only be a pool (never a ticker like 1INCH). */
const POOL_LIKE_PATTERN = /^\$?[0-9][0-9,_]*(?:\.[0-9]*)?$/;

/**
 * Parse a leading pool seed token into integer micro-USDC.
 *
 * Accepts `$`, `_`/`,` thousands separators, and up to 6 fractional digits.
 * Rejects malformed, non-positive, and >6-decimal values as `INVALID_POOL`.
 * The $2–$10 range is enforced by the create pre-flight, not here.
 */
export function parsePoolToE6(text: string): bigint {
  const cleaned = text.trim().replace(/[_,]/g, "").replace(/^\$/, "");
  if (!POOL_TOKEN_PATTERN.test(cleaned)) {
    throw new PythCreateSpecError(
      "INVALID_POOL",
      `Invalid pool seed "${text.trim()}": use a positive USDC amount with at most 6 decimals.`,
    );
  }
  const [wholePart = "0", fractionPart = ""] = cleaned.split(".");
  const fractionPadded = fractionPart.padEnd(6, "0");
  const e6 = BigInt(wholePart) * MICRO + BigInt(fractionPadded);
  if (e6 < 1n) {
    throw new PythCreateSpecError(
      "INVALID_POOL",
      `Pool seed "${text.trim()}" must be a positive USDC amount.`,
    );
  }
  return e6;
}

/** Whether `rest` begins with a recognized legacy/natural/SOCIAL head. */
function startsWithRecognizedHead(rest: string): boolean {
  if (rest.length === 0) return false;
  const first = rest.charAt(0);
  if (first === '"' || first === "'" || first === "\u201c" || first === "\u2018") {
    return true;
  }
  if (/^PRICE_PYTH\b/i.test(rest)) return true;
  return /^\$?[A-Za-z0-9]{1,12}\s+(above|below)\b/i.test(rest);
}

/**
 * Split an optional leading numeric pool seed off the create argument.
 *
 * The prefix is only consumed when the remainder starts with a recognized
 * legacy/natural/SOCIAL head, so a ticker such as `1INCH` is never a pool.
 * Pool-less input is returned unchanged (`poolText: null`), preserving the
 * byte-identical legacy behavior.
 */
function splitPoolPrefix(trimmed: string): {
  poolText: string | null;
  rest: string;
} {
  const spaceIdx = trimmed.search(/\s/);
  if (spaceIdx < 0) return { poolText: null, rest: trimmed };
  const first = trimmed.slice(0, spaceIdx);
  const rest = trimmed.slice(spaceIdx + 1).replace(/^\s+/, "");
  if (!POOL_LIKE_PATTERN.test(first)) {
    return { poolText: null, rest: trimmed };
  }
  if (!startsWithRecognizedHead(rest)) {
    return { poolText: null, rest: trimmed };
  }
  return { poolText: first, rest };
}

/** Format an integer micro-USD value back to a compact decimal string. */
function formatE6(value: bigint): string {
  const whole = value / MICRO;
  const fraction = (value % MICRO).toString().padStart(6, "0").replace(/0+$/, "");
  return fraction.length > 0 ? `${whole}.${fraction}` : `${whole}`;
}

// ---------------------------------------------------------------------------
// Expiry helpers
// ---------------------------------------------------------------------------

function resolveNowSeconds(options: CreateSpecParseOptions): number {
  return options.nowSecs ?? Math.floor(Date.now() / 1000);
}

/** Apply the canonical expiry guard, mapping its message to a typed error. */
function applyExpiryGuard(expiryTs: bigint, nowSecs: number): void {
  try {
    assertExpirySanity(expiryTs, BigInt(nowSecs));
  } catch (error) {
    throw new PythCreateSpecError(
      "INVALID_EXPIRY",
      error instanceof Error ? error.message : "Invalid expiry.",
    );
  }
}

/** Format a Unix-seconds timestamp as `YYYY-MM-DD HH:MM` (UTC, minute precision). */
export function formatExpiryMinuteUtc(expiryTs: bigint): string {
  const date = new Date(Number(expiryTs) * 1000);
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  const hour = String(date.getUTCHours()).padStart(2, "0");
  const minute = String(date.getUTCMinutes()).padStart(2, "0");
  return `${year}-${month}-${day} ${hour}:${minute}`;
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

/** Validate `hour:minute` within the Unicode-safe 0-23 / 0-59 ranges. */
function parseClock(token: string): { hour: number; minute: number } | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(token);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return null;
  return { hour, minute };
}

const WEEKDAY_INDEX: Record<string, number> = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6,
};

/** Parse the `by ...` tail into a resolved Unix-seconds expiry. */
function parseByClause(tail: string, nowSecs: number): bigint {
  // 1) Explicit `YYYY-MM-DD HH:MM UTC` — past datetimes are rejected.
  const explicit = /^(\d{4})-(\d{2})-(\d{2})\s+(\d{1,2}):(\d{2})\s*UTC$/i.exec(
    tail,
  );
  if (explicit) {
    const [, year, month, day, hourRaw, minuteRaw] = explicit as unknown as [
      string,
      string,
      string,
      string,
      string,
      string,
    ];
    const clock = parseClock(`${hourRaw}:${minuteRaw}`);
    if (!clock) {
      throw new PythCreateSpecError(
        "INVALID_DATE",
        `Invalid expiry time "${tail}": use a valid HH:MM UTC time.`,
      );
    }
    const parsedMs = Date.parse(
      `${year}-${month}-${day}T${String(clock.hour).padStart(2, "0")}:${String(
        clock.minute,
      ).padStart(2, "0")}:00Z`,
    );
    if (!Number.isFinite(parsedMs)) {
      throw new PythCreateSpecError(
        "INVALID_DATE",
        `Invalid expiry date "${tail}": expected YYYY-MM-DD HH:MM UTC.`,
      );
    }
    const check = new Date(parsedMs);
    if (
      check.getUTCFullYear() !== Number(year) ||
      check.getUTCMonth() + 1 !== Number(month) ||
      check.getUTCDate() !== Number(day)
    ) {
      throw new PythCreateSpecError(
        "INVALID_DATE",
        `Invalid expiry date "${tail}": expected YYYY-MM-DD HH:MM UTC.`,
      );
    }
    const expiryTs = BigInt(Math.floor(parsedMs / 1000));
    if (expiryTs <= BigInt(nowSecs)) {
      throw new PythCreateSpecError(
        "INVALID_EXPIRY",
        `Expiry "${tail}" is in the past.`,
      );
    }
    return expiryTs;
  }

  // 2) `Day HH:MM UTC` — next upcoming matching UTC weekday/time.
  const weekday = /^([A-Za-z]{3,9})\s+(\d{1,2}):(\d{2})\s*UTC$/i.exec(tail);
  if (weekday) {
    const dayKey = weekday[1]!.slice(0, 3).toLowerCase();
    const targetDow = WEEKDAY_INDEX[dayKey];
    const clock = parseClock(`${weekday[2]!}:${weekday[3]!}`);
    if (targetDow === undefined || !clock) {
      throw new PythCreateSpecError(
        "INVALID_DATE",
        `Invalid expiry "${tail}": expected "<Day> HH:MM UTC", e.g. Mon 15:00 UTC.`,
      );
    }
    const nowMs = nowSecs * 1000;
    const nowDate = new Date(nowMs);
    const nowDow = nowDate.getUTCDay();
    const deltaDays = (targetDow - nowDow + 7) % 7;
    const baseMs = Date.UTC(
      nowDate.getUTCFullYear(),
      nowDate.getUTCMonth(),
      nowDate.getUTCDate(),
      clock.hour,
      clock.minute,
      0,
    );
    let expiryTs = Math.floor((baseMs + deltaDays * 86_400_000) / 1000);
    if (expiryTs <= nowSecs) expiryTs += 7 * 86_400;
    return BigInt(expiryTs);
  }

  // 3) `HH:MM UTC` — today if still in the future, otherwise tomorrow.
  const timeOnly = parseClock(tail.replace(/\s*UTC$/i, "").trim());
  if (timeOnly && /^\d{1,2}:\d{2}\s*UTC$/i.test(tail)) {
    const nowMs = nowSecs * 1000;
    const nowDate = new Date(nowMs);
    const baseMs = Date.UTC(
      nowDate.getUTCFullYear(),
      nowDate.getUTCMonth(),
      nowDate.getUTCDate(),
      timeOnly.hour,
      timeOnly.minute,
      0,
    );
    let expiryTs = Math.floor(baseMs / 1000);
    if (expiryTs <= nowSecs) expiryTs += 86_400;
    return BigInt(expiryTs);
  }

  throw new PythCreateSpecError(
    "INVALID_DATE",
    `Invalid expiry "${tail}": expected "HH:MM UTC", "<Day> HH:MM UTC", or "YYYY-MM-DD HH:MM UTC".`,
  );
}

// ---------------------------------------------------------------------------
// PRICE_PYTH parsing
// ---------------------------------------------------------------------------

const NATURAL_ASSET = "\\$?([A-Za-z0-9]{1,12})";
const NATURAL_STRIKE = "(\\$?[\\d,_]+(?:\\.\\d{1,6})?)";

function buildNaturalQuestion(
  asset: string,
  operator: PriceOperator,
  strikePriceE6: bigint,
  expiryTs: bigint,
): string {
  const relation = operator === "ABOVE" ? "above" : "below";
  return `Will ${asset}/USD be ${relation} $${formatE6(
    strikePriceE6,
  )} by ${formatExpiryMinuteUtc(expiryTs)} UTC?`;
}

function parseLegacyPythSpec(
  tokens: readonly string[],
  nowSecs: number,
  poolUsdcE6: bigint | null = null,
): PythCreateSpec {
  if (tokens.length !== 5) {
    throw new PythCreateSpecError("INVALID_SPEC", CREATE_USAGE_TEXT);
  }

  const [command, assetToken, operatorToken, strikeToken, date] = tokens as [
    string,
    string,
    string,
    string,
    string,
  ];

  if (command.toUpperCase() !== "PRICE_PYTH") {
    throw new PythCreateSpecError("INVALID_SPEC", CREATE_USAGE_TEXT);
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
  applyExpiryGuard(expiryTs, nowSecs);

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
    poolUsdcE6,
  };
}

function parseNaturalPythSpec(
  trimmed: string,
  nowSecs: number,
  poolUsdcE6: bigint | null = null,
): PythCreateSpec {
  const durationRe = new RegExp(
    `^${NATURAL_ASSET}\\s+(above|below)\\s+${NATURAL_STRIKE}\\s+in\\s+(\\d+)\\s*([mhd])\\s*$`,
    "i",
  );
  const durationMatch = durationRe.exec(trimmed);
  if (durationMatch) {
    const asset = normalizeTicker(durationMatch[1]!);
    const operator = durationMatch[2]!.toUpperCase() as PriceOperator;
    const strikePriceE6 = parseStrikeToE6(durationMatch[3]!);
    const amount = Number(durationMatch[4]);
    const unit = durationMatch[5]!.toLowerCase();
    const seconds = amount * DURATION_UNIT_SECONDS[unit]!;
    if (seconds < MIN_EXPIRY_SECS) {
      throw new PythCreateSpecError(
        "INVALID_DURATION",
        durationTooShortMessage(`${amount}${unit}`),
      );
    }
    const expiryTs = BigInt(nowSecs + seconds);
    applyExpiryGuard(expiryTs, nowSecs);
    return {
      asset,
      operator,
      strikePriceE6,
      expiryTs,
      question: buildNaturalQuestion(asset, operator, strikePriceE6, expiryTs),
      poolUsdcE6,
    };
  }

  const byRe = new RegExp(
    `^${NATURAL_ASSET}\\s+(above|below)\\s+${NATURAL_STRIKE}\\s+by\\s+(.+)$`,
    "i",
  );
  const byMatch = byRe.exec(trimmed);
  if (byMatch) {
    const asset = normalizeTicker(byMatch[1]!);
    const operator = byMatch[2]!.toUpperCase() as PriceOperator;
    const strikePriceE6 = parseStrikeToE6(byMatch[3]!);
    const expiryTs = parseByClause(byMatch[4]!.trim(), nowSecs);
    applyExpiryGuard(expiryTs, nowSecs);
    return {
      asset,
      operator,
      strikePriceE6,
      expiryTs,
      question: buildNaturalQuestion(asset, operator, strikePriceE6, expiryTs),
      poolUsdcE6,
    };
  }

  throw new PythCreateSpecError("INVALID_SPEC", CREATE_USAGE_TEXT);
}

/**
 * Parse a full PRICE_PYTH create command (legacy or natural).
 *
 * `nowSecs` is captured by the caller and injected so relative `in <duration>`
 * and partial `by <time>` forms resolve deterministically.
 */
export function parsePythCreateSpec(
  raw: string,
  options: CreateSpecParseOptions = {},
): PythCreateSpec {
  const nowSecs = resolveNowSeconds(options);
  const { poolText, rest } = splitPoolPrefix(raw.trim());
  const poolUsdcE6 = poolText == null ? null : parsePoolToE6(poolText);
  const tokens = rest.split(/\s+/).filter(Boolean);
  if (tokens[0]?.toUpperCase() === "PRICE_PYTH") {
    return parseLegacyPythSpec(tokens, nowSecs, poolUsdcE6);
  }
  return parseNaturalPythSpec(rest, nowSecs, poolUsdcE6);
}

// ---------------------------------------------------------------------------
// SOCIAL parsing
// ---------------------------------------------------------------------------

const CLOSE_QUOTE: Record<string, string> = {
  '"': '"',
  "'": "'",
  "\u201c": "\u201d", // “ → ”
  "\u2018": "\u2019", // ‘ → ’
};

/** Parse a SOCIAL create command (`"<question>" <duration>`). */
export function parseSocialCreateSpec(
  raw: string,
  options: CreateSpecParseOptions = {},
): SocialCreateSpec {
  const nowSecs = resolveNowSeconds(options);
  const { poolText, rest: trimmed } = splitPoolPrefix(raw.trim());
  const poolUsdcE6 = poolText == null ? null : parsePoolToE6(poolText);
  const first = trimmed.charAt(0);
  const closeQuote = CLOSE_QUOTE[first];
  if (!closeQuote) {
    throw new PythCreateSpecError(
      "SOCIAL_QUOTE_REQUIRED",
      SOCIAL_QUOTE_REQUIRED_HINT,
    );
  }

  const closeIndex = trimmed.indexOf(closeQuote, 1);
  if (closeIndex < 0) {
    throw new PythCreateSpecError(
      "INVALID_QUESTION",
      "Social question is missing its closing quote.",
    );
  }

  const question = trimmed.slice(1, closeIndex).trim();
  const rest = trimmed.slice(closeIndex + 1).trim();

  const codePointLength = [...question].length;
  if (codePointLength < 1 || codePointLength > 200) {
    throw new PythCreateSpecError(
      "INVALID_QUESTION",
      "Social question must be between 1 and 200 characters.",
    );
  }
  // Reject line breaks and other control characters (Cc), keeping emoji/accents.
  if (/[\u0000-\u001f\u007f]/u.test(question)) {
    throw new PythCreateSpecError(
      "INVALID_QUESTION",
      "Social question cannot contain line breaks or control characters.",
    );
  }

  const duration = /^(\d+)\s*([mhd])$/i.exec(rest);
  if (!duration) {
    throw new PythCreateSpecError(
      "INVALID_DURATION",
      `Invalid duration "${rest}": use a duration like 15m, 2h, or 30d.`,
    );
  }
  const amount = Number(duration[1]);
  const unit = duration[2]!.toLowerCase();
  const seconds = amount * DURATION_UNIT_SECONDS[unit]!;
  if (seconds < MIN_EXPIRY_SECS) {
    throw new PythCreateSpecError(
      "INVALID_DURATION",
      durationTooShortMessage(`${amount}${unit}`),
    );
  }

  const expiryTs = BigInt(nowSecs + seconds);
  applyExpiryGuard(expiryTs, nowSecs);

  return { question, expiryTs, poolUsdcE6 };
}

// ---------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------

export type CreateSpecKind =
  | "SOCIAL"
  | "PRICE_PYTH"
  | "INVALID_SOCIAL_LIKE"
  | "INVALID";

const QUOTE_OPENERS = new Set(['"', "'", "\u201c", "\u2018"]);

/**
 * Route a raw `/create` argument with zero ambiguity:
 *   - quote-led → SOCIAL
 *   - `PRICE_PYTH ...` or `<ticker> above|below ...` → PRICE_PYTH
 *   - unquoted social-like (`ends with <duration>`) → INVALID_SOCIAL_LIKE
 *   - otherwise → INVALID
 */
export function classifyCreateSpec(raw: string): CreateSpecKind {
  const stripped = raw.replace(/^[\s]+/, "");
  if (stripped.length === 0) return "INVALID";
  // Phase 13: an optional leading pool seed is classified by what follows it.
  const { rest } = splitPoolPrefix(stripped);
  const trimmed = rest;
  if (trimmed.length === 0) return "INVALID";
  if (QUOTE_OPENERS.has(trimmed.charAt(0))) return "SOCIAL";
  if (/^PRICE_PYTH\b/i.test(trimmed)) return "PRICE_PYTH";
  if (/^\$?[A-Za-z0-9]{1,12}\s+(above|below)\b/i.test(trimmed)) {
    return "PRICE_PYTH";
  }
  if (/\d+\s*[mhd]\s*$/i.test(trimmed)) return "INVALID_SOCIAL_LIKE";
  return "INVALID";
}

// ---------------------------------------------------------------------------
// On-chain name truncation
// ---------------------------------------------------------------------------

/**
 * Truncate a string to at most `maxBytes` UTF-8 bytes without splitting a
 * code point. The DB keeps the full question; only the on-chain name is capped.
 */
export function truncateUtf8(input: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(input, "utf8") <= maxBytes) return input;
  let result = "";
  let bytes = 0;
  for (const char of input) {
    const size = Buffer.byteLength(char, "utf8");
    if (bytes + size > maxBytes) break;
    result += char;
    bytes += size;
  }
  return result;
}
