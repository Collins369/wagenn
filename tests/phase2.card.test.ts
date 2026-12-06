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
  HOT_MARKET_THRESHOLDS,
  MAX_CALLBACK_DATA_BYTES,
  buildCardButtons,
  decodeCallbackData,
  encodeCallbackData,
  formatCompactUsd,
  formatEndsCountdown,
  formatOddsBar,
  formatOddsBarLines,
  formatPortfolioText,
  isHotMarket,
  renderCardForPlatform,
  renderMarketCard,
  resolveCreatorName,
  type ButtonStyle,
} from "../src/bots/cardRenderer";
import { ConfirmNonceStore } from "../src/bots/confirmNonce";
import { getQuickBetPresets } from "../src/core/canonical";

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
  asset?: "USDC" | "SOL";
  winningSide?: "YES" | "NO" | null;
  nowSecs?: bigint;
  creatorName?: string | null;
  cohostName?: string | null;
  isCohosted?: boolean;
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
// Group Market Card layout (P2.5-B4)
// ---------------------------------------------------------------------------

describe("Group Market Card layout", () => {
  test("renders the exact new header/body layout (no Beta caution)", () => {
    const text = renderMarketCard(
      model({
        creatorName: "@alice",
        cohostName: null,
        isCohosted: false,
        volumeUsdcE6: 2_200_000n,
        poolUsdcE6: 1_200_000_000n,
        chatCount: 4,
        uniqueTraders: 12,
        yesPriceBps: 6_200,
      }),
    );
    expect(text).toContain("Powered by Wagenn Markets");
    expect(text).toContain("Creator: @alice");
    expect(text).toContain("Co-host: unclaimed");
    expect(text).toContain("Volume: $2.20");
    expect(text).toContain("Live Pool: $1.2K");
    expect(text).toContain("Mirrors: 4");
    expect(text).toContain("Traders: 12");
    expect(text).toMatch(/Ends: \d+d \d+h \d+m/);
    expect(text).toContain("Place your wagers");
    expect(text).not.toMatch(/unaudited|Beta caution|Beta/i);
  });

  test("claimed Co-host renders its name", () => {
    const text = renderMarketCard(
      model({
        isCohosted: true,
        cohostName: "@bob",
      }),
    );
    expect(text).toContain("Co-host: @bob");
    expect(text).not.toContain("Co-host: unclaimed");
  });

  test("HTML-escapes creator, co-host and question", () => {
    const text = renderMarketCard(
      model({
        creatorName: "<b>alice</b>",
        cohostName: "<script>bob</script>",
        isCohosted: true,
        question: "Will <img src=x> resolve?",
      }),
    );
    expect(text).toContain("&lt;b&gt;alice&lt;/b&gt;");
    expect(text).toContain("&lt;script&gt;bob&lt;/script&gt;");
    expect(text).toContain("Will &lt;img src=x&gt; resolve?");
    expect(text).not.toContain("<b>alice</b>");
    expect(text).not.toContain("<script>bob</script>");
  });

  test("🔥 HOT appears only at/above HOT_MARKET_THRESHOLDS", () => {
    const hot = model({
      volumeUsdcE6: HOT_MARKET_THRESHOLDS.MIN_VOLUME_USDC_E6,
      uniqueTraders: HOT_MARKET_THRESHOLDS.MIN_TRADERS,
      chatCount: HOT_MARKET_THRESHOLDS.MIN_MIRRORS,
    });
    expect(isHotMarket(hot)).toBe(true);
    expect(renderMarketCard(hot)).toContain("🔥 HOT");
    const notHot = model({
      volumeUsdcE6: HOT_MARKET_THRESHOLDS.MIN_VOLUME_USDC_E6 - 1n,
      uniqueTraders: HOT_MARKET_THRESHOLDS.MIN_TRADERS,
      chatCount: HOT_MARKET_THRESHOLDS.MIN_MIRRORS,
    });
    expect(isHotMarket(notHot)).toBe(false);
    expect(renderMarketCard(notHot)).not.toContain("🔥 HOT");
  });

  test("2-line 12-block odds bar", () => {
    const text = renderMarketCard(model({ yesPriceBps: 6_200 }));
    expect(text).toContain("🟢 YES 62%");
    expect(text).toContain("🔴 NO 38%");
    expect(text).toContain("███████░░░░░");
  });

  test("compact $K/$M Volume and Live Pool formatting", () => {
    expect(formatCompactUsd(2_200_000n)).toBe("$2.20");
    expect(formatCompactUsd(1_200_000_000n)).toBe("$1.2K");
    expect(formatCompactUsd(3_400_000_000_000n)).toBe("$3.4M");
    const text = renderMarketCard(
      model({
        volumeUsdcE6: 3_400_000_000_000n,
        poolUsdcE6: 1_200_000_000n,
      }),
    );
    expect(text).toContain("Volume: $3.4M");
    expect(text).toContain("Live Pool: $1.2K");
  });

  test("Dd Hh Mm Ends countdown formatting", () => {
    const now = 1_900_000_000n;
    expect(formatEndsCountdown(now + 1_165_320n, now)).toBe("13d 11h 42m");
    expect(formatEndsCountdown(now - 1n, now)).toBe("Ended");
  });
});

describe("platform-agnostic rendering", () => {
  test("TELEGRAM and DISCORD render the same semantic content", () => {
    const base = model();
    const tg = renderCardForPlatform("TELEGRAM", base);
    const dc = renderCardForPlatform("DISCORD", base);

    expect(typeof tg).toBe("string");
    expect(typeof dc).toBe("string");
    expect(tg).toBe(dc);
    for (const text of [tg, dc]) {
      expect(text).toContain("Powered by Wagenn Markets");
      expect(text).toContain("Place your wagers");
      expect(text).toContain(base.question);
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
// Quick-bet preset clamping (buttons, not body text)
// ---------------------------------------------------------------------------

describe("quick-bet preset clamping", () => {
  test("public card YES/NO are uniform o: ticket triggers (no amounts)", () => {
    const rows = buildCardButtons(
      model({
        devSafetyCaps: true,
        presetAsset: "USDC",
        asset: "USDC",
        poolUsdcE6: 1_000_000_000n,
      }),
    );
    expect(rows[0]!.map((button) => button.text)).toEqual(["🟢 YES", "🔴 NO"]);
    expect(rows[0]!.map((button) => decodeCallbackData(button.callbackData))).toEqual([
      { type: "ticket", shortCode: "WGN-AB12", side: "YES" },
      { type: "ticket", shortCode: "WGN-AB12", side: "NO" },
    ]);
  });

  test("dev deep pool presets are $1/$2 (amounts live in the ticket)", () => {
    const presets = getQuickBetPresets(1_000_000_000n, true);
    expect(presets.map((preset) => preset.amountUsdcE6)).toEqual([
      1_000_000n,
      2_000_000n,
    ]);
    expect(presets.map((preset) => preset.label)).toEqual(["$1", "$2"]);
  });

  test("SOL dev deep pool: public card triggers are asset-agnostic o: tickets", () => {
    const rows = buildCardButtons(
      model({
        devSafetyCaps: true,
        presetAsset: "SOL",
        asset: "SOL",
        poolUsdcE6: 1_000_000_000n,
      }),
    );
    expect(rows[0]!.map((button) => button.text)).toEqual(["🟢 YES", "🔴 NO"]);
    for (const button of rows[0]!) {
      expect(button.callbackData!.startsWith("o:")).toBe(true);
    }
  });

  test("production thin pool hides presets >25% but retains the $10 floor", () => {
    // $200 pool => 25% cap = $50: $10/$25/$50 survive, $100 hidden.
    expect(
      getQuickBetPresets(200_000_000n, false).map((p) => p.amountUsdcE6),
    ).toEqual([10_000_000n, 25_000_000n, 50_000_000n]);
    // $4 pool => every production preset exceeds 25%; the $10 floor remains.
    expect(getQuickBetPresets(4_000_000n, false)).toEqual([
      { label: "$10", amountUsdcE6: 10_000_000n },
    ]);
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

// ---------------------------------------------------------------------------
// Phase 2.5 — mobile-safe odds lines + button row/label/style contract
// ---------------------------------------------------------------------------

describe("formatOddsBarLines", () => {
  test("renders exactly 2 lines: percentages then a compact 12-block bar", () => {
    const lines = formatOddsBarLines(6_200, 12).split("\n");
    expect(lines.length).toBe(2);
    expect(lines[0]).toContain("YES 62%");
    expect(lines[0]).toContain("NO 38%");
    expect(lines[1]!.length).toBe(12);
    expect(lines[1]).toMatch(/^[█░]{12}$/);
  });

  test("formatOddsBar remains backwards-compatible with the line-2 bar", () => {
    const bar = formatOddsBarLines(6_200, 12).split("\n")[1]!;
    expect(bar).toBe(formatOddsBar(6_200, 12));
  });
});

describe("formatPortfolioText", () => {
  test("Line 1 renders live USDC+SOL and USD total; positions follow", () => {
    const text = formatPortfolioText({
      balances: { usdcE6: 2_500_000n, lamports: 30_000_000n },
      solUsdE6: 200_000_000n,
      openPositions: [
        { shortCode: "WGN-AB12", side: "YES", shares: 1_500_000n, status: "LIVE" },
      ],
      closedPositions: [
        { shortCode: "WGN-OLD1", side: "NO", shares: 2_000_000n, status: "RESOLVED" },
      ],
    });
    const lines = text.split("\n");
    expect(lines[0]).toBe("💼 Assets: $2.50 USDC · 0.03 SOL (~$8.50 total)");
    expect(text).toContain("<b>Open (1):</b>");
    expect(text).toContain("• WGN-AB12 YES 1.5 · LIVE");
    expect(text).toContain("<b>Closed (1):</b>");
    expect(text).toContain("• WGN-OLD1 NO 2 · RESOLVED");
  });

  test("0-open / 0-closed formatting", () => {
    const text = formatPortfolioText({
      balances: { usdcE6: 0n, lamports: 0n },
      openPositions: [],
      closedPositions: [],
    });
    expect(text).toContain("💼 Assets: $0.00 USDC · 0 SOL");
    expect(text).toContain("<b>Open (0):</b> None");
    expect(text).toContain("<b>Closed (0):</b> None");
  });

  test("missing balances are honest, and short codes are HTML-escaped", () => {
    const noBalances = formatPortfolioText({ balances: null });
    expect(noBalances).toContain("💼 Assets: Balance unavailable");
    const escaped = formatPortfolioText({
      balances: { usdcE6: 0n, lamports: 0n },
      openPositions: [{ shortCode: "<img src=x>" }],
    });
    expect(escaped).toContain("&lt;img src=x&gt;");
    expect(escaped).not.toContain("<img src=x>");
  });
});

describe("buildCardButtons — exact refined rows/labels/styles", () => {
  const VALID_STYLES: ButtonStyle[] = ["primary", "success", "danger"];

  test("Row 1 YES/NO ticket triggers, Row 2 Portfolio/Refresh, Row 3 Co-Host; no Asset", () => {
    const rows = buildCardButtons(model({ asset: "USDC" }));
    expect(rows.map((row) => row.map((button) => button.text))).toEqual([
      ["🟢 YES", "🔴 NO"],
      ["📊 Portfolio", "🔄 Refresh"],
      ["🔗 Co-Host"],
    ]);
    expect(rows[0]!.map((button) => decodeCallbackData(button.callbackData))).toEqual([
      { type: "ticket", shortCode: "WGN-AB12", side: "YES" },
      { type: "ticket", shortCode: "WGN-AB12", side: "NO" },
    ]);
    expect(rows.flat().some((button) => /Asset/i.test(button.text))).toBe(false);
    for (const row of rows) {
      expect(row.length).toBeLessThanOrEqual(2);
      for (const button of row) {
        expect(Array.from(button.text).length).toBeLessThanOrEqual(14);
        if (button.style !== undefined) {
          expect(VALID_STYLES).toContain(button.style);
        }
      }
    }
    expect(rows.flat().some((button) => button.style === "success")).toBe(true);
    expect(rows.flat().some((button) => button.style === "danger")).toBe(true);
    expect(rows.flat().some((button) => button.style === "primary")).toBe(true);
  });

  test("hides the Co-Host button completely when isCohosted", () => {
    const rows = buildCardButtons(model({ isCohosted: true }));
    expect(rows.length).toBe(2);
    expect(rows.flat().some((button) => /Co-Host/i.test(button.text))).toBe(
      false,
    );
  });

  for (const asset of ["USDC", "SOL"] as const) {
    test(`${asset}: <=2/row, labels <=14, valid styles`, () => {
      const buttons = buildCardButtons(model({ asset }));
      for (const row of buttons) {
        expect(row.length).toBeLessThanOrEqual(2);
        for (const button of row) {
          expect(Array.from(button.text).length).toBeLessThanOrEqual(14);
          if (button.style !== undefined) {
            expect(VALID_STYLES).toContain(button.style);
          }
        }
      }
    });
  }
});

// ---------------------------------------------------------------------------
// P2.5-B5 — creator handle resolution (Telegram vs protocol/CLI)
// ---------------------------------------------------------------------------

describe("resolveCreatorName", () => {
  test("renders Telegram @username only when tg_id is present", () => {
    expect(resolveCreatorName({ tgId: 123n, username: "alice" })).toBe("@alice");
    expect(resolveCreatorName({ tgId: "123", username: "@alice" })).toBe(
      "@alice",
    );
  });

  test("defaults to Wagenn for protocol/CLI-created markets", () => {
    for (const tgId of [null, undefined, ""]) {
      expect(resolveCreatorName({ tgId, username: "alice" })).toBe("Wagenn");
    }
    for (const username of [
      "canary-relayer-lp",
      "canary",
      "DozPPyVJ9tsQhR5AfjDnuVtqfPGFsVifQfsNLpHhm3cw",
      "",
      "   ",
      null,
      undefined,
    ]) {
      expect(resolveCreatorName({ tgId: 123n, username })).toBe("Wagenn");
    }
  });

  test("renderMarketCard shows the resolved creator handle", () => {
    const creatorName = resolveCreatorName({ tgId: 123n, username: "alice" });
    const text = renderMarketCard(model({ creatorName }));
    expect(text).toContain("Creator: @alice");
    const fallback = resolveCreatorName({
      tgId: null,
      username: "canary-relayer-lp",
    });
    expect(renderMarketCard(model({ creatorName: fallback }))).toContain(
      "Creator: Wagenn",
    );
  });
});
