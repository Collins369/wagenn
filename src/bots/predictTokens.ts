/**
 * Short-lived prediction callback tokens (Phase 8).
 *
 * Telegram callback_data is limited to 64 UTF-8 bytes and Discord custom IDs to
 * 100 characters, so the wire format never carries raw market/position IDs or
 * amounts: it is always `j:` + 8 base64url characters (10 bytes total).
 *
 * Every token is bound to `(platform, userId, action)`, TTL-limited by action,
 * and single-use for mutations (buy/sell/claim/cancel). `consume` is
 * synchronous and atomic, so a double-tap or a cross-user hijack cannot execute
 * the same action twice.
 */
import { randomBytes } from "crypto";

export type PredictPlatform = "TELEGRAM" | "DISCORD";

export type PredictAction =
  | "event"
  | "market"
  | "ticket"
  | "buy"
  | "sell"
  | "claim"
  | "cancel"
  | "page";

/** Per-action TTLs in milliseconds. */
export const PREDICT_TOKEN_TTL_MS: Readonly<Record<PredictAction, number>> =
  Object.freeze({
    event: 300_000,
    market: 300_000,
    ticket: 120_000,
    buy: 60_000,
    sell: 300_000,
    claim: 300_000,
    cancel: 60_000,
    page: 300_000,
  });

/** Default in-memory capacity. */
export const PREDICT_TOKEN_MAX_ENTRIES = 10_000;

/** Cleanup metadata for ephemeral quote messages. */
export interface PredictTokenMeta {
  readonly ephemeralMessageId?: number;
  readonly receiverUserId?: number;
  readonly chatId?: string | number;
}

/** Full binding stored server-side (never encoded into the callback). */
export interface PredictTokenBinding {
  readonly platform: PredictPlatform;
  readonly userId: string;
  readonly action: PredictAction;
  /** Free-form server-side data (market id, side, amount, ...). */
  readonly payload: Record<string, unknown>;
}

/** What a caller must match to read/consume a token. */
export interface PredictTokenMatch {
  readonly platform: PredictPlatform;
  readonly userId: string;
  readonly action?: PredictAction;
}

export interface PredictTokenEntry {
  readonly token: string;
  readonly binding: PredictTokenBinding;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
  readonly meta: PredictTokenMeta;
}

export interface PredictTokenStoreOptions {
  readonly maxEntries?: number;
  readonly now?: () => number;
}

/** 8-character base64url token (6 random bytes → 8 chars, no padding). */
export function generatePredictToken(): string {
  return randomBytes(6).toString("base64url");
}

const PREDICT_TOKEN_PATTERN = /^[A-Za-z0-9_-]{8}$/;

/** Encode a token into its compact `j:<token>` wire form. */
export function encodePredictCallback(token: string): string {
  if (!PREDICT_TOKEN_PATTERN.test(token)) {
    throw new Error("predict token must be 8 base64url characters");
  }
  return `j:${token}`;
}

/** Strictly parse `j:<8-char token>`; returns `null` on any malformed input. */
export function parsePredictCallback(
  value: unknown,
): { readonly token: string } | null {
  if (typeof value !== "string") return null;
  const match = /^j:([A-Za-z0-9_-]{8})$/.exec(value);
  if (!match) return null;
  const token = match[1];
  if (!token) return null;
  return { token };
}

function bindingsMatch(
  binding: PredictTokenBinding,
  match: PredictTokenMatch,
): boolean {
  if (binding.platform !== match.platform) return false;
  if (binding.userId !== match.userId) return false;
  if (match.action !== undefined && binding.action !== match.action) return false;
  return true;
}

/** In-memory prediction token store with TTL, binding, and capacity bounds. */
export class PredictTokenStore {
  readonly maxEntries: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, PredictTokenEntry>();

  constructor(options: PredictTokenStoreOptions = {}) {
    this.maxEntries = Math.max(
      1,
      options.maxEntries ?? PREDICT_TOKEN_MAX_ENTRIES,
    );
    this.now = options.now ?? Date.now;
  }

  /** Number of live entries (expired entries are swept lazily). */
  get size(): number {
    return this.entries.size;
  }

  /** Issue a token bound to `binding` with the action's TTL. */
  issue(binding: PredictTokenBinding, meta: PredictTokenMeta = {}): string {
    const now = this.now();
    this.sweepAt(now);
    if (this.entries.size >= this.maxEntries) this.evictOldest();
    const token = generatePredictToken();
    this.entries.set(token, {
      token,
      binding: { ...binding, payload: { ...binding.payload } },
      createdAtMs: now,
      expiresAtMs: now + PREDICT_TOKEN_TTL_MS[binding.action],
      meta: { ...meta },
    });
    return token;
  }

  /** Read a token without consuming it, iff it matches and has not expired. */
  peek(token: string, match: PredictTokenMatch): PredictTokenEntry | null {
    const entry = this.entries.get(token);
    if (!entry) return null;
    if (this.now() >= entry.expiresAtMs) {
      this.entries.delete(token);
      return null;
    }
    if (!bindingsMatch(entry.binding, match)) return null;
    return entry;
  }

  /**
   * Atomically consume a token iff the match is exact and it has not expired.
   * Wrong bindings do NOT burn another user's token. Deletion is synchronous.
   */
  consume(token: string, match: PredictTokenMatch): PredictTokenEntry | null {
    const entry = this.peek(token, match);
    if (!entry) return null;
    this.entries.delete(token);
    return entry;
  }

  /** Drop a token outright (used when a flow is cancelled). */
  release(token: string): boolean {
    return this.entries.delete(token);
  }

  /** Attach ephemeral-message cleanup metadata. */
  attachMeta(token: string, meta: PredictTokenMeta): boolean {
    const entry = this.entries.get(token);
    if (!entry) return false;
    this.entries.set(token, {
      ...entry,
      meta: { ...entry.meta, ...meta },
    });
    return true;
  }

  /** Remove expired entries and return how many were removed. */
  sweep(): number {
    return this.sweepAt(this.now());
  }

  private sweepAt(now: number): number {
    let removed = 0;
    for (const [token, entry] of this.entries) {
      if (now >= entry.expiresAtMs) {
        this.entries.delete(token);
        removed += 1;
      }
    }
    return removed;
  }

  private evictOldest(): void {
    const oldest = this.entries.keys().next();
    if (!oldest.done) this.entries.delete(oldest.value);
  }
}
