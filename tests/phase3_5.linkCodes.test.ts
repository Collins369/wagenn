/**
 * Phase 3.5 — `LinkCodeStore` unit contract (`src/bots/linkCodes.ts`).
 *
 * Independently pins the single-use Telegram→Discord link-code store:
 *   - `WGN-XXXX-XXXX` format + unambiguous uppercase alphabet.
 *   - crypto-random uniqueness across many issues.
 *   - at most ONE active code per Telegram user (reissue revokes the old one).
 *   - 5-minute TTL evaluated against an injected clock (exact boundary).
 *   - atomic, synchronous single-use consume (replay returns null).
 *   - case-insensitive / whitespace-tolerant input.
 *   - release / peek / sweep semantics.
 *   - capacity-bounded oldest-first eviction.
 *   - the store never logs code material.
 *
 * Strictly `$0` / offline: no network, no DB, no `.env`.
 */
import { describe, expect, spyOn, test } from "bun:test";

import {
  DEFAULT_LINK_CODE_MAX_ENTRIES,
  DEFAULT_LINK_CODE_TTL_MS,
  LinkCodeStore,
  normalizeLinkCode,
} from "../src/bots/linkCodes";

const CODE_RE = /^WGN-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}$/;
const ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const TTL = 5 * 60_000;

function fixedClock(startMs = 1_900_000_000_000) {
  const clock = { value: startMs };
  return { clock, now: () => clock.value };
}

describe("LinkCodeStore — format + randomness", () => {
  test("issues WGN-XXXX-XXXX over the unambiguous 32-symbol alphabet", () => {
    const store = new LinkCodeStore();
    for (let i = 0; i < 50; i += 1) {
      const code = store.issue(BigInt(i + 1));
      expect(code).toMatch(CODE_RE);
      const [a, b] = code.slice(4).split("-");
      for (const ch of `${a}${b}`) expect(ALPHABET).toContain(ch);
    }
    // Excluded ambiguous characters never appear.
    expect(ALPHABET).not.toContain("I");
    expect(ALPHABET).not.toContain("O");
    expect(ALPHABET).not.toContain("0");
    expect(ALPHABET).not.toContain("1");
  });

  test("codes are unique across many issues (crypto randomness)", () => {
    const store = new LinkCodeStore();
    const codes = new Set<string>();
    for (let i = 0; i < 500; i += 1) {
      const code = store.issue(BigInt(i + 1));
      expect(codes.has(code)).toBe(false);
      codes.add(code);
    }
    expect(codes.size).toBe(500);
  });

  test("exports the documented defaults", () => {
    expect(DEFAULT_LINK_CODE_TTL_MS).toBe(5 * 60_000);
    expect(DEFAULT_LINK_CODE_MAX_ENTRIES).toBe(5_000);
    const store = new LinkCodeStore();
    expect(store.ttlMs).toBe(DEFAULT_LINK_CODE_TTL_MS);
    expect(store.maxEntries).toBe(DEFAULT_LINK_CODE_MAX_ENTRIES);
  });
});

describe("LinkCodeStore — one active code per Telegram user", () => {
  test("reissuing for the same tgId revokes the previous code", () => {
    const store = new LinkCodeStore();
    const first = store.issue(42n);
    expect(store.size).toBe(1);
    const second = store.issue(42n);
    expect(second).not.toBe(first);
    expect(store.size).toBe(1);
    // Old code is gone; new code is the live one.
    expect(store.peek(first)).toBeNull();
    expect(store.consume(first)).toBeNull();
    expect(store.peek(second)?.tgUserId).toBe(42n);
    expect(store.consume(second)).toEqual({ tgUserId: 42n });
  });
});

describe("LinkCodeStore — TTL against an injected clock", () => {
  test("valid until exactly TTL, expired at the boundary", () => {
    const { clock, now } = fixedClock();
    const store = new LinkCodeStore({ now, ttlMs: TTL });
    const code = store.issue(7n);

    clock.value += TTL - 1;
    expect(store.peek(code)?.tgUserId).toBe(7n);

    clock.value += 1; // now === issuedAt + TTL
    expect(store.peek(code)).toBeNull();
  });

  test("an expired code cannot be consumed and is removed", () => {
    const { clock, now } = fixedClock();
    const store = new LinkCodeStore({ now, ttlMs: TTL });
    const code = store.issue(9n);
    clock.value += TTL;
    expect(store.consume(code)).toBeNull();
    expect(store.size).toBe(0);
  });
});

describe("LinkCodeStore — atomic single-use consume", () => {
  test("first consume succeeds; replay returns null", () => {
    const store = new LinkCodeStore();
    const code = store.issue(123n);
    expect(store.consume(code)).toEqual({ tgUserId: 123n });
    expect(store.consume(code)).toBeNull();
    expect(store.size).toBe(0);
  });

  test("consume is case-insensitive and whitespace-tolerant", () => {
    const store = new LinkCodeStore();
    const code = store.issue(55n);
    expect(store.consume(`  ${code.toLowerCase()}  `)).toEqual({ tgUserId: 55n });
    expect(normalizeLinkCode(` ${code.toLowerCase()} `)).toBe(code);
  });

  test("release revokes without consuming; peek is non-destructive", () => {
    const store = new LinkCodeStore();
    const code = store.issue(88n);
    expect(store.peek(code)?.tgUserId).toBe(88n);
    // Peek did not consume.
    expect(store.peek(code)?.tgUserId).toBe(88n);
    expect(store.release(code)).toBe(true);
    expect(store.release(code)).toBe(false);
    expect(store.consume(code)).toBeNull();
  });

  test("sweep removes only expired entries and reports the count", () => {
    const { clock, now } = fixedClock();
    const store = new LinkCodeStore({ now, ttlMs: 1_000 });
    const a = store.issue(1n);
    clock.value += 500;
    const b = store.issue(2n); // expires later than a? same ttl window shifts
    clock.value += 500; // now a is expired (1000ms), b is not (500ms old)
    expect(store.sweep()).toBe(1);
    expect(store.size).toBe(1);
    expect(store.peek(a)).toBeNull();
    expect(store.peek(b)).not.toBeNull();
    expect(store.sweep()).toBe(0);
  });
});

describe("LinkCodeStore — capacity eviction", () => {
  test("evicts the oldest entry when at capacity", () => {
    const store = new LinkCodeStore({ maxEntries: 2 });
    const first = store.issue(1n);
    const second = store.issue(2n);
    expect(store.size).toBe(2);
    const third = store.issue(3n);
    expect(store.size).toBe(2);
    expect(store.peek(first)).toBeNull();
    expect(store.peek(second)).not.toBeNull();
    expect(store.peek(third)).not.toBeNull();
  });

  test("maxEntries is clamped to at least 1", () => {
    const store = new LinkCodeStore({ maxEntries: 0 });
    expect(store.maxEntries).toBe(1);
    store.issue(1n);
    const second = store.issue(2n); // evicts the only previous slot
    expect(store.size).toBe(1);
    expect(store.peek(second)).not.toBeNull();
  });
});

describe("LinkCodeStore — never logs code material", () => {
  test("issue/consume/peek/release/sweep emit no console output", () => {
    const methods = [
      "log",
      "info",
      "warn",
      "error",
      "debug",
      "trace",
    ] as const;
    const spies = methods.map((m) => spyOn(console, m as never));
    try {
      const store = new LinkCodeStore({ maxEntries: 3 });
      const a = store.issue(1n);
      const b = store.issue(2n);
      store.peek(a);
      store.consume(b);
      store.release(a);
      store.sweep();
      const total = spies.reduce(
        (sum, spy) => sum + (spy as unknown as { mock: { calls: unknown[][] } }).mock.calls.length,
        0,
      );
      expect(total).toBe(0);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});
