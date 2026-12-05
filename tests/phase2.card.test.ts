/**
 * Phase 2 — Platform-agnostic market card renderer + callback codec + confirm nonce.
 *
 * Contract under test:
 *   `src/bots/cardRenderer.ts`
 *     - renderMarketCard / renderCardForPlatform (TELEGRAM + DISCORD parity)
 *     - all six honest status badges
 *     - resolver identity: `Auto: Pyth` vs `Admin: @handle`
 *     - pool-scaled quick-bet presets clamped under DEV_SAFETY_CAPS
 *     - formatOddsBar
 *     - <= 64-byte UTF-8 callback_data codec across every prefix
 *   `src/bots/confirmNonce.ts`
 *     - ConfirmNonceStore bound to (platform, userId, shortCode, side, asset,
 *       amountRaw, quoteTs), TTL, single-use atomic consume, hijack rejection,
 *       release(), sweep(), maxEntries eviction.
 *
 * Strictly $0 / offline.
 */
import { describe, expect, test } from "bun:test";

import {
  MAX_CALLBACK_DATA_BYTES,
  decodeCallbackData,
  encodeCallbackData,
  formatOddsBar,
  renderCardForPlatform,
  renderMarketCard,
} from "../src/bots/cardRenderer";
import { ConfirmNonceStore } from "../src/bots/confirmNonce";

// ---------------------------------------------------------------------------
// Card model
// ---------------------------------------------------------------------------

type CardStatus =
  | "FUNDING"
  | "THIN"
  | "LIVE"
  | "LOCKED"
  | "RESOLVED"
  | "REFUNDED";

type CardResolver = { kind: "AUTO" } | { kind: "ADMIN"; handle: string };

interface CardModel {
  shortCode: string;
  question: string;
  status: CardStatus;
  yesPriceBps: number;
  poolUsdcE6: bigint;
  volumeUsdcE6: bigint;
  uniqueTraders: number;
  chatCount: number;
  expiryTs: bigint;
  resolver: CardResolver;
  devSafetyCaps?: boolean;
  presetAsset?: "USDC" | "SOL";
  winningSide?: "YES" | "NO" | null;
  nowSecs?: bigint;
}

const NOW = 1_900_000_000n;

function model(overrides: Partial<CardModel> = {}): CardModel {
  return {
    shortCode: "WGN-AB12",
    question: "Will SOL close above $200 on Friday?",
    status: "LIVE",
    yesPriceBps: 6_200,
    poolUsdcE6: 50_000_000n,
    volumeUsdcE6: 0n,
    uniqueTraders: 12,
    chatCount: 3,
    expiryTs: NOW + 86_400n,
    resolver: { kind: "AUTO" },
    devSafetyCaps: true,
    presetAsset: "USDC",
    winningSide: null,
    nowSecs: NOW,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Status badges
// ---------------------------------------------------------------------------

describe("renderMarketCard — six honest status badges", () => {
  const statuses: CardStatus[] = [
    "FUNDING",
    "THIN",
    "LIVE",
    "LOCKED",
    "RESOLVED",
    "REFUNDED",
  ];

  for (const status of statuses) {
    test(`renders the ${status} badge`, () => {
      const text = renderMarketCard(
        model({
          status,
          winningSide: status === "RESOLVED" ? "YES" : null,
          poolUsdcE6:
            status === "FUNDING"
              ? 0n
              : status === "THIN"
                ? 1_000_000n
                : 50_000_000n,
        }),
      );
      expect(typeof text).toBe("string");
      expect(text).toContain(status);
    });
  }

  test("renders a distinct badge for each status", () => {
    const rendered = statuses.map((status) =>
      renderMarketCard(
        model({
          status,
          winningSide: status === "RESOLVED" ? "YES" : null,
        }),
      ),
    );
    // Every rendered card differs from every other one.
    for (let i = 0; i < rendered.length; i += 1) {
      for (let j = i + 1; j < rendered.length; j += 1) {
        expect(rendered[i]).not.toBe(rendered[j]);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Resolver identity + platform parity
// ---------------------------------------------------------------------------

describe("resolver identity", () => {
  test("Auto: Pyth for an auto-resolved market", () => {
    const text = renderMarketCard(model({ resolver: { kind: "AUTO" } }));
    expect(text).toContain("Auto: Pyth");
  });

  test("Admin: @handle for a social/admin-resolved market", () => {
    const text = renderMarketCard(
      model({ resolver: { kind: "ADMIN", handle: "alice" } }),
    );
    expect(text).toContain("Admin: @alice");
  });
});

describe("platform-agnostic rendering", () => {
  test("TELEGRAM and DISCORD render the same semantic content", () => {
    const base = model();
    const tg = renderCardForPlatform("TELEGRAM", base);
    const dc = renderCardForPlatform("DISCORD", base);

    expect(typeof tg).toBe("string");
    expect(typeof dc).toBe("string");
    for (const text of [tg, dc]) {
      expect(text).toContain(base.question);
      expect(text).toContain(base.status);
      expect(text).toContain(base.shortCode);
    }
  });

  test("rendering never mutates the input model", () => {
    const base = model();
    const snapshot = JSON.parse(JSON.stringify(base, (_k, v) =>
      typeof v === "bigint" ? v.toString() : v,
    )) as Record<string, unknown>;

    renderCardForPlatform("TELEGRAM", base);
    renderCardForPlatform("DISCORD", base);
    renderMarketCard(base);

    const after = JSON.parse(JSON.stringify(base, (_k, v) =>
      typeof v === "bigint" ? v.toString() : v,
    )) as Record<string, unknown>;
    expect(after).toEqual(snapshot);
  });

  test("card omits private/PII identifiers", () => {
    const text = renderMarketCard(model());
    for (const forbidden of [
      "tg_id",
      "discord_id",
      "enc_secret_key",
      "wallet_pubkey",
    ]) {
      expect(text).not.toContain(forbidden);
    }
  });
});

// ---------------------------------------------------------------------------
// Odds bar
// ---------------------------------------------------------------------------

describe("formatOddsBar", () => {
  test("produces a non-empty bar with a stable width", () => {
    const bar = formatOddsBar(6_200);
    expect(typeof bar).toBe("string");
    expect(bar.length).toBeGreaterThan(0);

    const a = formatOddsBar(0, 20);
    const b = formatOddsBar(5_000, 20);
    const c = formatOddsBar(10_000, 20);
    expect(a.length).toBe(b.length);
    expect(b.length).toBe(c.length);
  });

  test("yes-heavy and no-heavy bars differ", () => {
    expect(formatOddsBar(0)).not.toBe(formatOddsBar(10_000));
    expect(formatOddsBar(1_000)).not.toBe(formatOddsBar(9_000));
  });

  test("clamps out-of-range / non-finite input", () => {
    for (const bps of [-500, 10_000, 20_000, Number.NaN, Infinity]) {
      const bar = formatOddsBar(bps);
      expect(typeof bar).toBe("string");
      expect(bar).not.toContain("NaN");
      expect(bar).not.toContain("Infinity");
    }
  });

  test("bar reflects the yes percentage", () => {
    const filled = (value: string) =>
      Array.from(value).filter((char) => char === "█").length;
    expect(filled(formatOddsBar(0, 20))).toBe(0);
    expect(filled(formatOddsBar(10_000, 20))).toBe(20);
    expect(filled(formatOddsBar(6_200, 20))).toBeGreaterThan(
      filled(formatOddsBar(3_000, 20)),
    );
  });
});

// ---------------------------------------------------------------------------
// Quick-bet preset clamping under DEV_SAFETY_CAPS
// ---------------------------------------------------------------------------

describe("quick-bet preset clamping", () => {
  test("USDC presets never exceed $2.00 under dev caps", () => {
    const text = renderMarketCard(
      model({
        devSafetyCaps: true,
        presetAsset: "USDC",
        poolUsdcE6: 1_000_000_000n, // deep pool: only the cap can clamp
        volumeUsdcE6: 0n,
      }),
    );

    // $1 and $2 are allowed; $5/$10/$25/$50 are not.
    expect(text).toContain("$1");
    expect(text).toContain("$2");
    for (const forbidden of ["$5", "$10", "$25", "$50"]) {
      expect(text).not.toContain(forbidden);
    }
  });

  test("SOL presets never exceed 0.03 SOL under dev caps", () => {
    const text = renderMarketCard(
      model({
        devSafetyCaps: true,
        presetAsset: "SOL",
        poolUsdcE6: 1_000_000_000n,
        volumeUsdcE6: 0n,
      }),
    );
    expect(text).not.toMatch(/0\.0[4-9]\s*SOL/);
    expect(text).not.toMatch(/0\.[1-9]\d*\s*SOL/);
    expect(text).not.toMatch(/\b[1-9]\d*\s*SOL/);
  });

  test("thin pools hide presets larger than 25% of the book", () => {
    const text = renderMarketCard(
      model({
        devSafetyCaps: false,
        presetAsset: "USDC",
        poolUsdcE6: 4_000_000n, // 25% = $1.00
        volumeUsdcE6: 0n,
      }),
    );
    // Only the $1 floor survives.
    expect(text).toContain("$1");
    for (const forbidden of ["$2", "$5", "$10", "$25", "$50"]) {
      expect(text).not.toContain(forbidden);
    }
  });
});

// ---------------------------------------------------------------------------
// Callback codec (<= 64 bytes UTF-8)
// ---------------------------------------------------------------------------

type CallbackPayload =
  | { type: "bet"; shortCode: string; side: "YES" | "NO"; amountUsdcE6: bigint }
  | { type: "asset"; shortCode: string; asset: "USDC" | "SOL" }
  | { type: "position"; shortCode: string; action: "CASHOUT" | "CLAIM" }
  | { type: "confirm"; nonce: string }
  | { type: "refresh"; shortCode: string }
  | { type: "cancel"; nonce?: string }
  | { type: "claim"; shortCode: string; asset: "USDC" | "SOL" }
  | { type: "toggle"; shortCode: string }
  | {
      type: "wallet";
      action:
        | "GENERATE"
        | "DEPOSIT"
        | "WITHDRAW"
        | "EXPORT"
        | "IMPORT"
        | "CAP"
        | "PORTFOLIO";
    };

const WORST_CODE = "WGN-ZZZZ";
const WORST_NONCE = "N".repeat(32);

const CALLBACK_CASES: CallbackPayload[] = [
  { type: "bet", shortCode: WORST_CODE, side: "YES", amountUsdcE6: 25_000_000n },
  { type: "bet", shortCode: WORST_CODE, side: "NO", amountUsdcE6: 999_999_999_999n },
  { type: "asset", shortCode: WORST_CODE, asset: "USDC" },
  { type: "asset", shortCode: WORST_CODE, asset: "SOL" },
  { type: "position", shortCode: WORST_CODE, action: "CASHOUT" },
  { type: "position", shortCode: WORST_CODE, action: "CLAIM" },
  { type: "confirm", nonce: WORST_NONCE },
  { type: "refresh", shortCode: WORST_CODE },
  { type: "cancel", nonce: WORST_NONCE },
  { type: "cancel" },
  { type: "claim", shortCode: WORST_CODE, asset: "USDC" },
  { type: "claim", shortCode: WORST_CODE, asset: "SOL" },
  { type: "toggle", shortCode: WORST_CODE },
  { type: "wallet", action: "GENERATE" },
  { type: "wallet", action: "DEPOSIT" },
  { type: "wallet", action: "WITHDRAW" },
  { type: "wallet", action: "EXPORT" },
  { type: "wallet", action: "IMPORT" },
  { type: "wallet", action: "CAP" },
  { type: "wallet", action: "PORTFOLIO" },
];

describe("callback data codec", () => {
  test("MAX_CALLBACK_DATA_BYTES is at most Telegram's 64-byte limit", () => {
    expect(MAX_CALLBACK_DATA_BYTES).toBeLessThanOrEqual(64);
    expect(MAX_CALLBACK_DATA_BYTES).toBe(64);
  });

  test("encodes a distinct callback for every supported prefix", () => {
    const prefixes = new Set<string>();
    for (const payload of CALLBACK_CASES) {
      const encoded = encodeCallbackData(payload);
      expect(typeof encoded).toBe("string");
      prefixes.add(encoded.slice(0, 2));
    }
    for (const prefix of ["b:", "a:", "p:", "c:", "r:", "q:", "k:", "t:", "w:"]) {
      expect(prefixes.has(prefix)).toBe(true);
    }
  });

  test("every worst-case payload stays within 64 UTF-8 bytes and round-trips", () => {
    for (const payload of CALLBACK_CASES) {
      const encoded = encodeCallbackData(payload);
      const bytes = Buffer.byteLength(encoded, "utf8");
      expect(bytes).toBeLessThanOrEqual(MAX_CALLBACK_DATA_BYTES);
      expect(bytes).toBeLessThanOrEqual(64);

      const decoded = decodeCallbackData(encoded);
      expect(decoded).not.toBeNull();
      expect(decoded).toEqual(payload);
    }
  });

  test("returns null for malformed, oversized, and unknown payloads", () => {
    const bad = [
      "",
      "x",
      "z:WGN-ZZZZ",
      "b:",
      "b:WGN-AB12",
      "b:WGN-AB12:MAYBE:1000000",
      "b:WGN-AB12:YES:not-a-number",
      "b:WGN-AB12:YES:-1",
      "a:WGN-AB12:BTC",
      "p:WGN-AB12:SELL",
      "c:",
      "k:WGN-AB12:USDC:extra",
      "w:DELETE",
      "b:" + "A".repeat(80),
      "c:" + "N".repeat(200),
    ];
    for (const value of bad) {
      expect(decodeCallbackData(value)).toBeNull();
    }
  });

  test("decode rejects non-string input", () => {
    for (const value of [undefined, null, 42, {}, [], Buffer.from("b:x")]) {
      expect(decodeCallbackData(value as never)).toBeNull();
    }
  });
});

// ---------------------------------------------------------------------------
// ConfirmNonceStore
// ---------------------------------------------------------------------------

interface Binding {
  platform: "TELEGRAM" | "DISCORD";
  userId: bigint;
  shortCode: string;
  side: "YES" | "NO";
  asset: "USDC" | "SOL";
  amountRaw: bigint;
  quoteTs: number;
}

function binding(overrides: Partial<Binding> = {}): Binding {
  return {
    platform: "TELEGRAM",
    userId: 111n,
    shortCode: "WGN-AB12",
    side: "YES",
    asset: "USDC",
    amountRaw: 2_000_000n,
    quoteTs: 1_900_000_000_000,
    ...overrides,
  };
}

function clock(start = 1_000_000): { now: () => number; advance: (ms: number) => void } {
  let current = start;
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms;
    },
  };
}

describe("ConfirmNonceStore — binding and single use", () => {
  test("issued nonce consumes exactly once with the full binding", () => {
    const store = new ConfirmNonceStore();
    const b = binding();
    const nonce = store.issue(b);

    expect(typeof nonce).toBe("string");
    expect(nonce.length).toBeGreaterThan(0);

    const first = store.consume(nonce, b);
    expect(first).not.toBeNull();
    expect(first).toEqual(b);

    expect(store.consume(nonce, b)).toBeNull();
  });

  test("every bound field is checked (hijack rejection, victim nonce survives)", () => {
    const store = new ConfirmNonceStore();
    const b = binding();
    const nonce = store.issue(b);

    const mismatches: Array<Partial<Binding>> = [
      { platform: "DISCORD" },
      { userId: 222n },
      { shortCode: "WGN-ZZZZ" },
      { side: "NO" },
      { asset: "SOL" },
      { amountRaw: 1_000_000n },
      { quoteTs: b.quoteTs + 1 },
    ];

    for (const mismatch of mismatches) {
      expect(store.consume(nonce, { ...b, ...mismatch })).toBeNull();
    }

    // None of the failed attempts burned the victim's nonce.
    const ok = store.consume(nonce, b);
    expect(ok).not.toBeNull();
  });

  test("unknown nonce returns null", () => {
    const store = new ConfirmNonceStore();
    expect(store.consume("does-not-exist", binding())).toBeNull();
  });
});

describe("ConfirmNonceStore — TTL expiry", () => {
  test("nonce expires after the configured TTL", () => {
    const time = clock();
    const store = new ConfirmNonceStore({ ttlMs: 15_000, now: time.now });
    const b = binding();
    const nonce = store.issue(b);

    time.advance(14_999);
    expect(store.consume(nonce, b)).not.toBeNull();

    const nonce2 = store.issue(b);
    time.advance(15_001);
    expect(store.consume(nonce2, b)).toBeNull();
  });

  test("sweep() removes expired entries and keeps live ones", () => {
    const time = clock();
    const store = new ConfirmNonceStore({ ttlMs: 10_000, now: time.now });
    const b = binding();
    const old = store.issue(b);

    time.advance(9_000);
    const fresh = store.issue(b);

    time.advance(2_000); // old is now 11s old; fresh is 2s old
    const removed = store.sweep();
    expect(removed).toBeGreaterThanOrEqual(1);
    expect(store.consume(old, b)).toBeNull();
    expect(store.consume(fresh, b)).not.toBeNull();
  });
});

describe("ConfirmNonceStore — release and capacity", () => {
  test("release() cancels a nonce so confirm cannot fire", () => {
    const store = new ConfirmNonceStore();
    const b = binding();
    const nonce = store.issue(b);
    expect(store.release(nonce)).toBe(true);
    expect(store.consume(nonce, b)).toBeNull();
    // Releasing an unknown nonce is a no-op.
    expect(store.release(nonce)).toBe(false);
  });

  test("maxEntries evicts the oldest entry", () => {
    const time = clock();
    const store = new ConfirmNonceStore({ maxEntries: 3, now: time.now });
    const b = binding();

    const nonces: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      nonces.push(store.issue({ ...b, userId: BigInt(i + 1) }));
      time.advance(1);
    }
    expect(store.size).toBeLessThanOrEqual(3);

    const overflow = store.issue({ ...b, userId: 99n });
    expect(store.size).toBeLessThanOrEqual(3);

    // Oldest (first) is evicted; newest survive.
    expect(store.consume(nonces[0]!, { ...b, userId: 1n })).toBeNull();
    expect(store.consume(overflow, { ...b, userId: 99n })).not.toBeNull();
  });

  test("maxEntries rejects or evicts without unbounded growth under burst", () => {
    const store = new ConfirmNonceStore({ maxEntries: 5 });
    for (let i = 0; i < 50; i += 1) {
      store.issue(binding({ userId: BigInt(i + 1) }));
    }
    expect(store.size).toBeLessThanOrEqual(5);
  });
});
