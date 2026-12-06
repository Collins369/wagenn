/**
 * Single-use Telegram→Discord account-linking code store.
 *
 * Mirrors `ConfirmNonceStore`: crypto-random codes, TTL, atomic single-use
 * `consume` (synchronous delete-before-return), capacity-bounded eviction.
 *
 * Exactly ONE active pending code per Telegram user: issuing a new code revokes
 * the previous one. Code values are never logged.
 */
import { randomBytes } from "crypto";

/** Unambiguous uppercase alphabet: digits 2–9 + A–Z minus I/O = 32 symbols. */
const CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const CODE_BODY_LEN = 8; // 32^8 = 2^40

/** Default link-code lifetime. */
export const DEFAULT_LINK_CODE_TTL_MS = 5 * 60_000;
/** Default in-memory capacity. */
export const DEFAULT_LINK_CODE_MAX_ENTRIES = 5_000;

export interface LinkCodeStoreOptions {
  readonly ttlMs?: number;
  readonly maxEntries?: number;
  readonly now?: () => number;
}

export interface LinkCodeEntry {
  readonly code: string;
  readonly tgUserId: bigint;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
}

export interface ConsumedLinkCode {
  readonly tgUserId: bigint;
}

/** Cryptographically-random, unambiguous 8-symbol body (uniform, no modulo bias). */
function generateBody(): string {
  // 32 divides 256, so `byte % 32` is unbiased.
  const bytes = randomBytes(CODE_BODY_LEN);
  let body = "";
  for (const byte of bytes) {
    body += CODE_ALPHABET.charAt(byte % CODE_ALPHABET.length);
  }
  return body;
}

/** `WGN-XXXX-XXXX`, already normalized (uppercase). */
function generateCode(): string {
  const body = generateBody();
  return `WGN-${body.slice(0, 4)}-${body.slice(4, 8)}`;
}

/** Normalize user input to the stored form (trim + uppercase). */
export function normalizeLinkCode(code: string): string {
  return code.trim().toUpperCase();
}

/**
 * In-memory, single-use link-code store with TTL + capacity bounds and at most
 * one active code per Telegram user.
 */
export class LinkCodeStore {
  readonly ttlMs: number;
  readonly maxEntries: number;
  private readonly now: () => number;
  private readonly byCode = new Map<string, LinkCodeEntry>();
  /** tgUserId (decimal string) → its single active code. */
  private readonly byTg = new Map<string, string>();

  constructor(options: LinkCodeStoreOptions = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_LINK_CODE_TTL_MS;
    this.maxEntries = Math.max(
      1,
      options.maxEntries ?? DEFAULT_LINK_CODE_MAX_ENTRIES,
    );
    this.now = options.now ?? Date.now;
  }

  get size(): number {
    return this.byCode.size;
  }

  /** Issue a new code for `tgId`, revoking any previous code for that user. */
  issue(tgId: bigint): string {
    const now = this.now();
    this.sweepAt(now);
    const tgKey = tgId.toString();
    const previous = this.byTg.get(tgKey);
    if (previous !== undefined) {
      this.byCode.delete(previous);
      this.byTg.delete(tgKey);
    }
    if (this.byCode.size >= this.maxEntries) {
      this.evictOldest();
    }
    const code = generateCode();
    const entry: LinkCodeEntry = {
      code,
      tgUserId: tgId,
      createdAtMs: now,
      expiresAtMs: now + this.ttlMs,
    };
    this.byCode.set(code, entry);
    this.byTg.set(tgKey, code);
    return code;
  }

  /**
   * Atomically consume a code. Deletion happens synchronously before the expiry
   * check (single-use); expired codes return `null`.
   */
  consume(code: string): ConsumedLinkCode | null {
    const key = normalizeLinkCode(code);
    const entry = this.byCode.get(key);
    if (!entry) return null;
    // Synchronous delete: no interleaving between validation and use.
    this.byCode.delete(key);
    this.byTg.delete(entry.tgUserId.toString());
    if (this.now() >= entry.expiresAtMs) return null;
    return { tgUserId: entry.tgUserId };
  }

  /** Read a code without consuming it (null when missing/expired). */
  peek(code: string): LinkCodeEntry | null {
    const key = normalizeLinkCode(code);
    const entry = this.byCode.get(key);
    if (!entry) return null;
    if (this.now() >= entry.expiresAtMs) {
      this.byCode.delete(key);
      this.byTg.delete(entry.tgUserId.toString());
      return null;
    }
    return entry;
  }

  /** Revoke a code outright. Returns true when one existed. */
  release(code: string): boolean {
    const key = normalizeLinkCode(code);
    const entry = this.byCode.get(key);
    if (!entry) return false;
    this.byCode.delete(key);
    this.byTg.delete(entry.tgUserId.toString());
    return true;
  }

  /** Remove expired entries; returns how many were removed. */
  sweep(): number {
    return this.sweepAt(this.now());
  }

  private sweepAt(now: number): number {
    let removed = 0;
    for (const [code, entry] of this.byCode) {
      if (now >= entry.expiresAtMs) {
        this.byCode.delete(code);
        this.byTg.delete(entry.tgUserId.toString());
        removed += 1;
      }
    }
    return removed;
  }

  private evictOldest(): void {
    const oldest = this.byCode.keys().next();
    if (!oldest.done) {
      const entry = this.byCode.get(oldest.value);
      this.byCode.delete(oldest.value);
      if (entry) this.byTg.delete(entry.tgUserId.toString());
    }
  }
}
