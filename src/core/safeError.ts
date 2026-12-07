/**
 * Shared secret-free error redaction for logs and user-facing reasons.
 *
 * One implementation for the whole trading path: `pmamm.ts`, `autoClaim.ts`,
 * the Telegram/Discord bots, `index.ts`, and `authorityOps.ts` all funnel error
 * text through here so a raw RPC/key material can never reach a log line, a
 * chat message, or a Railway stream.
 *
 * Redaction is deliberately conservative: it is better to over-redact a log
 * field than to leak a custody key, a Postgres credential, or a provider URL
 * with an embedded API key.
 */

/** Minimal structural logger accepted by the helpers below. */
export interface SafeLogger {
  readonly error?: (message: string, meta?: unknown) => void;
  readonly warn?: (message: string, meta?: unknown) => void;
}

/** Maximum length of a redacted message (bytes/UTF-16 units are bounded). */
const MAX_SAFE_LENGTH = 200;

const REDACTED = "[redacted]";

const PEM_BLOCK = /-----BEGIN [A-Z0-9 ]+-----[\s\S]*?-----END [A-Z0-9 ]+-----/g;
const POSTGRES_URL = /postgres(?:ql)?:\/\/[^\s"']+/gi;
const HTTP_URL = /\b(?:https?|wss?):\/\/[^\s"']+/gi;
const BEARER_TOKEN = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const SECRET_ASSIGNMENT =
  /\b([A-Za-z0-9_]*(?:key|token|secret)|authorization)\b\s*[:=]\s*(?:"[^"]*"|'[^']*'|\[[^\]]*\]|\{[^}]*\}|[^\s,;\[\{]+)/gi;
const LONG_INT_ARRAY = /\[(?:\s*-?\d+\s*,){7,}\s*-?\d+\s*\]/g;
const LONG_HEX = /\b[0-9a-fA-F]{64,}\b/g;
const LONG_BASE64 = /\b[A-Za-z0-9+/]{80,}={0,2}\b/g;
const LONG_BASE58 = /\b[1-9A-HJ-NP-Za-km-z]{43,90}\b/g;

/** Pull a human-readable message out of `Error`, `{ message }`, or a scalar. */
function extractRawMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (
    error &&
    typeof error === "object" &&
    typeof (error as { message?: unknown }).message === "string"
  ) {
    return (error as { message: string }).message;
  }
  return String(error);
}

/** Remove secrets/identifiers from untrusted text and cap it at 200 chars. */
export function redactErrorText(raw: string): string {
  return raw
    .replace(PEM_BLOCK, "[redacted-pem]")
    .replace(POSTGRES_URL, "[redacted-db]")
    .replace(HTTP_URL, "[redacted-url]")
    .replace(BEARER_TOKEN, "Bearer [redacted-bearer]")
    // Integer arrays must redact BEFORE the assignment pass: a labeled value
    // like `secretKey=[1,2,…]` would otherwise be consumed only up to the
    // first comma, leaking the remaining key bytes.
    .replace(LONG_INT_ARRAY, "[redacted-array]")
    .replace(SECRET_ASSIGNMENT, (_match, key: string) => `${key}=${REDACTED}`)
    .replace(LONG_HEX, "[redacted-hex]")
    .replace(LONG_BASE64, "[redacted-b64]")
    .replace(LONG_BASE58, "[redacted-b58]")
    .slice(0, MAX_SAFE_LENGTH);
}

/**
 * Redact long/untrusted error text before it can reach logs or a user reply.
 * Never throws: a malformed value degrades to a static string rather than
 * propagating into the caller's control flow.
 */
export function safeErrorMessage(error: unknown): string {
  try {
    return redactErrorText(extractRawMessage(error));
  } catch {
    return "[redacted-error]";
  }
}

function emitLog(
  level: "error" | "warn",
  logger: SafeLogger | undefined,
  message: string,
  error: unknown,
  meta?: Record<string, unknown>,
): void {
  // Logging must never throw out of a trading/settlement path.
  try {
    const payload = { ...(meta ?? {}), reason: safeErrorMessage(error) };
    const sink = logger?.[level];
    if (typeof sink === "function") {
      sink(message, payload);
      return;
    }
    const line = `[wagenn] ${message} ${JSON.stringify(payload)}`;
    if (level === "error") console.error(line);
    else console.warn(line);
  } catch {
    // Swallow everything: observability must never break the operation.
  }
}

/** Log a redacted error. Accepts an optional logger; never throws. */
export function logSafeError(
  logger: SafeLogger | undefined,
  message: string,
  error: unknown,
  meta?: Record<string, unknown>,
): void {
  emitLog("error", logger, message, error, meta);
}

/** Log a redacted warning. Accepts an optional logger; never throws. */
export function logSafeWarn(
  logger: SafeLogger | undefined,
  message: string,
  error: unknown,
  meta?: Record<string, unknown>,
): void {
  emitLog("warn", logger, message, error, meta);
}
