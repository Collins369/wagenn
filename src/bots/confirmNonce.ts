/**
 * Single-use ephemeral confirmation nonce store.
 *
 * A nonce is strictly bound to `(platform, userId, shortCode, side, asset,
 * amountRaw, quoteTs)`, single-use, TTL-limited, and capacity-bounded. `consume`
 * is synchronous and atomic (no awaits between validation and deletion), so a
 * double-tap or a wrong-user hijack can never execute a trade twice.
 *
 * The optional metadata (`ephemeralMessageId`, `receiverUserId`, `chatId`)
 * lets bot handlers guarantee `deleteEphemeralMessage` cleanup.
 */
import { createHash, randomBytes } from "crypto";

/** Chat platforms sharing the confirm nonce store. */
export type ConfirmPlatform = "TELEGRAM" | "DISCORD";

/** Full binding that must match for a nonce to be consumable. */
export interface ConfirmBinding {
  readonly platform: ConfirmPlatform;
  readonly userId: bigint;
  readonly shortCode: string;
  readonly side: "YES" | "NO";
  readonly asset: "USDC" | "SOL";
  readonly amountRaw: bigint;
  readonly quoteTs: number;
}

/** Cleanup metadata attached to an ephemeral confirm message. */
export interface ConfirmNonceMeta {
  readonly ephemeralMessageId?: number;
  readonly receiverUserId?: number;
  readonly chatId?: string | number;
}

/** Stored nonce entry. */
export interface ConfirmNonceEntry {
  readonly nonce: string;
  readonly binding: ConfirmBinding;
  readonly bindingHash: string;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
  readonly meta: ConfirmNonceMeta;
}

export interface ConfirmNonceStoreOptions {
  readonly ttlMs?: number;
  readonly maxEntries?: number;
  readonly now?: () => number;
}

/** Default nonce lifetime (Telegram's ephemeral callback window is 15s). */
export const DEFAULT_CONFIRM_TTL_MS = 60_000;
/** Default in-memory capacity. */
export const DEFAULT_CONFIRM_MAX_ENTRIES = 10_000;

/** Deterministic SHA-256 hash of the full binding (no raw key material). */
export function computeBindingHash(binding: ConfirmBinding): string {
  const canonical = [
    binding.platform,
    binding.userId.toString(),
    binding.shortCode,
    binding.side,
    binding.asset,
    binding.amountRaw.toString(),
    String(binding.quoteTs),
  ].join("|");
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

function bindingsEqual(a: ConfirmBinding, b: ConfirmBinding): boolean {
  return (
    a.platform === b.platform &&
    a.userId === b.userId &&
    a.shortCode === b.shortCode &&
    a.side === b.side &&
    a.asset === b.asset &&
    a.amountRaw === b.amountRaw &&
    a.quoteTs === b.quoteTs
  );
}

/** 22-char base64url nonce (16 random bytes). */
function generateNonce(): string {
  return randomBytes(16).toString("base64url").slice(0, 22);
}

/**
 * In-memory, single-use confirmation nonce store with TTL + capacity bounds.
 */
export class ConfirmNonceStore {
  readonly ttlMs: number;
  readonly maxEntries: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, ConfirmNonceEntry>();

  constructor(options: ConfirmNonceStoreOptions = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_CONFIRM_TTL_MS;
    this.maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_CONFIRM_MAX_ENTRIES);
    this.now = options.now ?? Date.now;
  }

  /** Number of live (not yet swept) entries. */
  get size(): number {
    return this.entries.size;
  }

  /** Issue a new single-use nonce bound to `binding`. */
  issue(binding: ConfirmBinding, meta: ConfirmNonceMeta = {}): string {
    const now = this.now();
    this.sweepAt(now);
    if (this.entries.size >= this.maxEntries) {
      this.evictOldest();
    }
    const nonce = generateNonce();
    const entry: ConfirmNonceEntry = {
      nonce,
      binding: { ...binding },
      bindingHash: computeBindingHash(binding),
      createdAtMs: now,
      expiresAtMs: now + this.ttlMs,
      meta: { ...meta },
    };
    this.entries.set(nonce, entry);
    return nonce;
  }

  /**
   * Atomically consume a nonce iff the supplied binding matches the stored one
   * exactly and it has not expired. Wrong bindings do NOT burn the victim's
   * nonce. Returns the stored binding on success.
   */
  consume(nonce: string, binding: ConfirmBinding): ConfirmBinding | null {
    const entry = this.entries.get(nonce);
    if (!entry) return null;
    if (this.now() >= entry.expiresAtMs) {
      this.entries.delete(nonce);
      return null;
    }
    if (!bindingsEqual(entry.binding, binding)) {
      return null;
    }
    // Deletion is synchronous within this call: no interleaving is possible.
    this.entries.delete(nonce);
    return entry.binding;
  }

  /** Cancel a nonce outright. Returns true when one existed. */
  release(nonce: string): boolean {
    return this.entries.delete(nonce);
  }

  /** Remove expired entries and return how many were removed. */
  sweep(): number {
    return this.sweepAt(this.now());
  }

  /** Read a nonce entry without consuming it (cleanup metadata lookups). */
  peek(nonce: string): ConfirmNonceEntry | null {
    const entry = this.entries.get(nonce);
    if (!entry) return null;
    if (this.now() >= entry.expiresAtMs) {
      this.entries.delete(nonce);
      return null;
    }
    return entry;
  }

  /** Attach ephemeral-message cleanup metadata to an issued nonce. */
  attachMeta(nonce: string, meta: ConfirmNonceMeta): boolean {
    const entry = this.entries.get(nonce);
    if (!entry) return false;
    this.entries.set(nonce, { ...entry, meta: { ...entry.meta, ...meta } });
    return true;
  }

  private sweepAt(now: number): number {
    let removed = 0;
    for (const [nonce, entry] of this.entries) {
      if (now >= entry.expiresAtMs) {
        this.entries.delete(nonce);
        removed += 1;
      }
    }
    return removed;
  }

  private evictOldest(): void {
    const oldest = this.entries.keys().next();
    if (!oldest.done) {
      this.entries.delete(oldest.value);
    }
  }
}
