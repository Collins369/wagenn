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
  WAGENN_BRAND_URL,
  buildCardButtons,
  decodeCallbackData,
  encodeCallbackData,
  formatCompactUsd,
  formatEndsCountdown,
  formatOddsBar,
  formatOddsBarLines,
  formatPortfolioText,
  isHotMarket,
  renderCard,
  renderCardForPlatform,
  renderDiscordMarketCard,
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
  cohostCount?: number;
  resolutionProofUrl?: string | null;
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
    cohostCount: 0,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Group Market Card layout (P2.5-B4)
// ---------------------------------------------------------------------------

describe("Group Market Card layout", () => {
  test("renders the exact new Telegram header/body layout (no Beta caution)", () => {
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
    const lines = text.split("\n");
    // Header: share code + compact status, then a blank line.
    expect(lines[0]).toBe("🎟️ <code>WGN-AB12</code> · LIVE");
    expect(lines[1]).toBe("");
    expect(lines[2]).toBe("├ Creator: <b>@alice</b>");
    expect(lines[3]).toBe("└ Co-hosts: <b>0</b>");
    expect(lines[4]).toBe("");
    // Question blockquote.
    expect(text).toContain("<blockquote><b>Will SOL close above $200 on Friday?</b>");
    expect(text).toContain("</blockquote>");
    expect(text).toContain("🟩 YES 62% : 38% NO 🟥");
    // Stats tree.
    expect(text).toContain("├ Pool: <b>$1.2K</b>");
    expect(text).toContain("├ VOL: <b>$2.20</b>");
    expect(text).toContain("├ Mirrors: <b>4</b>");
    expect(text).toContain("└ Traders: <b>12</b>");
    expect(text).toMatch(/Ends: \d+d \d+h \d+m/);
    expect(text).toContain(
      `Wager with <a href="${WAGENN_BRAND_URL}">wagenn</a>`,
    );
    // No retired copy survives.
    expect(text).not.toContain("Powered by Wagenn Markets");
    expect(text).not.toContain("Place your wagers");
    expect(text).not.toContain("Live Pool:");
    expect(text).not.toMatch(/unaudited|Beta caution|Beta/i);
  });

  test("renders the distinct Co-host count, not a single name", () => {
    const text = renderMarketCard(
      model({
        isCohosted: true,
        cohostName: "@bob",
        cohostCount: 3,
      }),
    );
    expect(text).toContain("└ Co-hosts: <b>3</b>");
    expect(text).not.toContain("@bob");
    expect(text).not.toContain("unclaimed");
  });

  test("HTML-escapes creator and question", () => {
    const text = renderMarketCard(
      model({
        creatorName: "<b>alice</b>",
        question: "Will <img src=x> resolve?",
      }),
    );
    expect(text).toContain("&lt;b&gt;alice&lt;/b&gt;");
    expect(text).toContain("Will &lt;img src=x&gt; resolve?");
    expect(text).not.toContain("<b>alice</b>");
    expect(text).not.toContain("<script>bob</script>");
  });

  test("🔥 marker appears only for hot ACTIVE markets (terminal suppressed)", () => {
    const hot = model({
      volumeUsdcE6: HOT_MARKET_THRESHOLDS.MIN_VOLUME_USDC_E6,
      uniqueTraders: HOT_MARKET_THRESHOLDS.MIN_TRADERS,
      chatCount: HOT_MARKET_THRESHOLDS.MIN_MIRRORS,
    });
    expect(isHotMarket(hot)).toBe(true);
    expect(renderMarketCard(hot)).toContain("· LIVE 🔥");
    const notHot = model({
      volumeUsdcE6: HOT_MARKET_THRESHOLDS.MIN_VOLUME_USDC_E6 - 1n,
      uniqueTraders: HOT_MARKET_THRESHOLDS.MIN_TRADERS,
      chatCount: HOT_MARKET_THRESHOLDS.MIN_MIRRORS,
    });
    expect(isHotMarket(notHot)).toBe(false);
    expect(renderMarketCard(notHot)).not.toContain("🔥");
    // A hot market that has terminated must NOT show the activity marker.
    for (const status of ["LOCKED", "RESOLVED", "REFUNDED"] as const) {
      const terminalHot = model({
        status,
        volumeUsdcE6: HOT_MARKET_THRESHOLDS.MIN_VOLUME_USDC_E6,
        uniqueTraders: HOT_MARKET_THRESHOLDS.MIN_TRADERS,
        chatCount: HOT_MARKET_THRESHOLDS.MIN_MIRRORS,
      });
      expect(isHotMarket(terminalHot)).toBe(true);
      expect(renderMarketCard(terminalHot)).not.toContain("🔥");
    }
  });

  test("single-line YES/NO percentages + 12-block bar", () => {
    const text = renderMarketCard(model({ yesPriceBps: 6_200 }));
    expect(text).toContain("🟩 YES 62% : 38% NO 🟥");
    expect(text).toContain("███████░░░░░");
    // The retired 2-line odds format is gone.
    expect(text).not.toContain("🟢 YES");
    expect(text).not.toContain("🔴 NO");
  });

  test("compact $K/$M Pool and uppercase VOL formatting", () => {
    expect(formatCompactUsd(2_200_000n)).toBe("$2.20");
    expect(formatCompactUsd(1_200_000_000n)).toBe("$1.2K");
    expect(formatCompactUsd(3_400_000_000_000n)).toBe("$3.4M");
    const text = renderMarketCard(
      model({
        volumeUsdcE6: 3_400_000_000_000n,
        poolUsdcE6: 1_200_000_000n,
      }),
    );
    expect(text).toContain("├ VOL: <b>$3.4M</b>");
    expect(text).toContain("├ Pool: <b>$1.2K</b>");
    expect(text).not.toContain("Volume:");
    expect(text).not.toContain("Live Pool:");
  });

  test("Dd Hh Mm Ends countdown formatting", () => {
    const now = 1_900_000_000n;
    expect(formatEndsCountdown(now + 1_165_320n, now)).toBe("13d 11h 42m");
    expect(formatEndsCountdown(now - 1n, now)).toBe("Ended");
  });
});

describe("platform-aware rendering", () => {
  test("TELEGRAM renders TG HTML while DISCORD renders Discord markdown", () => {
    const base = model();
    const tg = renderCardForPlatform("TELEGRAM", base);
    const dc = renderCardForPlatform("DISCORD", base);

    expect(typeof tg).toBe("string");
    expect(typeof dc).toBe("string");
    // Platforms now render distinct markup for the same model.
    expect(tg).not.toBe(dc);

    // Telegram: native HTML blockquote + <b>/<code>.
    expect(tg).toContain("🎟️ <code>WGN-AB12</code> · LIVE");
    expect(tg).toContain("<blockquote><b>Will SOL close above $200 on Friday?</b>");
    expect(tg).toContain("├ Creator: <b>Wagenn</b>");
    expect(tg).toContain(`Wager with <a href="${WAGENN_BRAND_URL}">wagenn</a>`);
    expect(tg).not.toContain("> **");

    // Discord: Markdown blockquote + **bold**, no HTML tags/entities.
    expect(dc).toContain("> **Will SOL close above $200 on Friday?**");
    expect(dc).toContain("├ Creator: **Wagenn**");
    expect(dc).toContain(`Wager with [wagenn](${WAGENN_BRAND_URL})`);
    expect(dc).not.toContain("<blockquote>");
    expect(dc).not.toContain("<b>");

    // Neither platform retains the retired copy.
    for (const text of [tg, dc]) {
      expect(text).not.toContain("Powered by Wagenn Markets");
      expect(text).not.toContain("Place your wagers");
      expect(text).not.toContain("Live Pool:");
    }
  });

  test("legacy (model, platform) argument order still selects the platform", () => {
    const base = model();
    expect(renderCardForPlatform(base, "DISCORD")).toBe(
      renderCardForPlatform("DISCORD", base),
    );
    expect(renderCardForPlatform(base, "TELEGRAM")).toBe(
      renderCardForPlatform("TELEGRAM", base),
    );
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
      ["💧 Co-Host"],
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

  test("keeps the Co-Host button when already co-hosted (persistent multi-user)", () => {
    const rows = buildCardButtons(model({ isCohosted: true, cohostCount: 2 }));
    expect(rows.length).toBe(3);
    expect(rows.flat().some((button) => /Co-Host/i.test(button.text))).toBe(
      true,
    );
    expect(rows[2]!.map((b) => b.text)).toEqual(["💧 Co-Host"]);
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
    expect(text).toContain("├ Creator: <b>@alice</b>");
    const fallback = resolveCreatorName({
      tgId: null,
      username: "canary-relayer-lp",
    });
    expect(renderMarketCard(model({ creatorName: fallback }))).toContain(
      "├ Creator: <b>Wagenn</b>",
    );
  });
});

// ---------------------------------------------------------------------------
// Redesign contract — explicit TG/Discord tree, blockquote, brand + proof
// ---------------------------------------------------------------------------

describe("Telegram/Discord redesign contract", () => {
  const BRANCH_MARKERS = [
    "├ Creator:",
    "└ Co-hosts:",
    "├ Pool:",
    "├ VOL:",
    "├ Mirrors:",
    "└ Traders:",
  ] as const;

  test("WAGENN_BRAND_URL is the exported X brand link", () => {
    expect(WAGENN_BRAND_URL).toBe("https://x.com/dili369_");
  });

  test("exact ├/└ branches on TG and Discord (Creator, Co-host, stats tree)", () => {
    const m = model({
      creatorName: "@alice",
      isCohosted: true,
      cohostName: "@bob",
      cohostCount: 2,
      poolUsdcE6: 1_200_000_000n,
      volumeUsdcE6: 2_200_000n,
      chatCount: 4,
      uniqueTraders: 12,
    });

    const tg = renderMarketCard(m);
    expect(tg).toContain("├ Creator: <b>@alice</b>");
    expect(tg).toContain("└ Co-hosts: <b>2</b>");
    expect(tg).toContain("├ Pool: <b>$1.2K</b>");
    expect(tg).toContain("├ VOL: <b>$2.20</b>");
    expect(tg).toContain("├ Mirrors: <b>4</b>");
    expect(tg).toContain("└ Traders: <b>12</b>");

    const dc = renderDiscordMarketCard(m).embed.description;
    expect(dc).toContain("├ Creator: **@alice**");
    expect(dc).toContain("└ Co-hosts: **2**");
    expect(dc).toContain("├ Pool: **$1.2K**");
    expect(dc).toContain("├ VOL: **$2.20**");
    expect(dc).toContain("├ Mirrors: **4**");
    expect(dc).toContain("└ Traders: **12**");

    // Every tree branch marker appears exactly once per platform.
    for (const text of [tg, dc]) {
      for (const marker of BRANCH_MARKERS) {
        const hits = text.split(marker).length - 1;
        expect(hits).toBe(1);
      }
    }
  });

  test("Telegram uses a native <blockquote>; Discord uses a Markdown > blockquote", () => {
    const m = model({ status: "RESOLVED", winningSide: "YES" });
    const tg = renderMarketCard(m);
    expect(tg).toContain("<blockquote><b>");
    expect(tg).toContain("🟩 YES 62% : 38% NO 🟥");
    expect(tg).toContain("</blockquote>");

    const dc = renderDiscordMarketCard(m).embed.description;
    expect(dc).toContain("> **Will SOL close above $200 on Friday?**");
    expect(dc).toContain("> 🏆 Winner: **YES**");
    expect(dc).toContain("> 🟩 YES 62% : 38% NO 🟥");
    // Each blockquote content line is prefixed with `> `.
    expect(dc).toContain("> ███████░░░░░");
    expect(dc).not.toContain("<blockquote>");
  });

  test("Discord blockquote uses an exact zero-width-space line and never a bare `>` line", () => {
    for (const status of ["LIVE", "RESOLVED"] as const) {
      const m = model({
        status,
        winningSide: status === "RESOLVED" ? "YES" : null,
      });
      const lines = renderDiscordMarketCard(m).embed.description.split("\n");
      // The blank separator inside the blockquote is a zero-width space, which
      // keeps the quote one continuous bar instead of a bare `>` terminator.
      expect(lines).toContain("> \u200b");
      expect(lines).not.toContain(">");
      // Continuous blockquote: every line from the first to the last `>` line
      // starts with `>`, with the ZWSP line immediately after the question.
      const quoteIndexes = lines
        .map((line, index) => ({ line, index }))
        .filter((entry) => entry.line.startsWith(">"))
        .map((entry) => entry.index);
      expect(quoteIndexes.length).toBeGreaterThanOrEqual(3);
      const first = Math.min(...quoteIndexes);
      const last = Math.max(...quoteIndexes);
      for (let i = first; i <= last; i += 1) {
        expect(lines[i]!.startsWith(">")).toBe(true);
        expect(lines[i]).not.toBe(">");
      }
      expect(lines[first + 1]).toBe("> \u200b");
    }
  });

  test("uppercase VOL:, no emojis before Ends:/Proof:, clickable wagenn brand link", () => {
    // Ends: is checked on an ACTIVE card (terminal cards omit it below).
    const active = renderMarketCard(model({ status: "LIVE" }));
    const activeLines = active.split("\n");
    expect(activeLines.some((line) => line.startsWith("├ VOL: <b>"))).toBe(true);
    expect(active).not.toContain("├ Vol:");
    expect(active).not.toContain("├ volume:");
    const endsLine = activeLines.find((line) => line.startsWith("Ends:"))!;
    expect(endsLine).toBeDefined();
    expect(endsLine!.startsWith("Ends:")).toBe(true);
    expect(endsLine!).not.toMatch(/^[\p{Extended_Pictographic}]/u);

    const resolved = renderMarketCard(
      model({
        status: "RESOLVED",
        winningSide: "YES",
        resolutionProofUrl: "https://solscan.io/tx/SIG123",
      }),
    );
    const lines = resolved.split("\n");
    expect(lines.some((line) => line.startsWith("├ VOL: <b>"))).toBe(true);
    expect(resolved).not.toContain("├ Vol:");
    expect(resolved).not.toContain("├ volume:");
    const proofLine = lines.find((line) => line.startsWith("Proof:"))!;
    expect(proofLine).toBeDefined();
    // Zero lead emojis: the Proof line starts with its literal label.
    expect(proofLine!.startsWith("Proof:")).toBe(true);
    expect(proofLine!).not.toMatch(/^[\p{Extended_Pictographic}]/u);
    // A terminal card has no Ends line at all.
    expect(lines.some((line) => line.startsWith("Ends:"))).toBe(false);

    // Brand link is clickable on both platforms.
    expect(resolved).toContain(
      `Wager with <a href="${WAGENN_BRAND_URL}">wagenn</a>`,
    );
    const dc = renderDiscordMarketCard(model()).embed.description;
    expect(dc).toContain(`Wager with [wagenn](${WAGENN_BRAND_URL})`);
  });

  test("terminal cards (LOCKED/RESOLVED/REFUNDED) omit Ends: on both platforms", () => {
    const terminalStatuses = ["LOCKED", "RESOLVED", "REFUNDED"] as const;
    for (const status of terminalStatuses) {
      const m = model({
        status,
        winningSide: status === "RESOLVED" ? "YES" : null,
        resolutionProofUrl: status === "RESOLVED" ? "https://solscan.io/tx/SIG" : null,
        // A past expiry would render `Ends: Ended` if the line were still emitted.
        expiryTs: NOW - 1n,
      });
      const tg = renderMarketCard(m);
      expect(tg).not.toContain("Ends:");
      expect(tg).not.toContain("Ends: Ended");
      const dc = renderDiscordMarketCard(m).embed.description;
      expect(dc).not.toContain("Ends:");
      expect(dc).not.toContain("Ends: Ended");
    }
  });

  test("active cards (FUNDING/THIN/LIVE) still render Ends: countdown on both platforms", () => {
    const activeStatuses = ["FUNDING", "THIN", "LIVE"] as const;
    for (const status of activeStatuses) {
      const m = model({ status, expiryTs: NOW + 1_165_320n });
      const tg = renderMarketCard(m);
      expect(tg).toContain("Ends: 13d 11h 42m");
      expect(tg).toMatch(/^Ends: \d+d \d+h \d+m$/m);
      const dc = renderDiscordMarketCard(m).embed.description;
      expect(dc).toContain("Ends: 13d 11h 42m");
      expect(dc).toMatch(/^Ends: \d+d \d+h \d+m$/m);
    }
  });

  test("RESOLVED: winner line + key-free labelled proof link; betting/Co-Host suppressed", () => {
    const m = model({
      status: "RESOLVED",
      winningSide: "NO",
      // A per-user claim proof + key suffix must never leak onto the public card.
      resolutionProofUrl:
        "https://solscan.io/tx/RESOLUTION | claim: https://x.test/?api_key=SUPERSECRET",
    });
    const tg = renderCardForPlatform("TELEGRAM", m);
    expect(tg).toContain("🏆 Winner: <b>NO</b>");
    expect(tg).toContain(
      'Proof: <a href="https://solscan.io/tx/RESOLUTION">Solscan</a>',
    );
    expect(tg).not.toContain("claim:");
    expect(tg).not.toContain("api_key");
    expect(tg).not.toContain("SUPERSECRET");

    const dcCard = renderDiscordMarketCard(m);
    expect(dcCard.embed.description).toContain("> 🏆 Winner: **NO**");
    expect(dcCard.embed.description).toContain(
      "Proof: [Solscan](https://solscan.io/tx/RESOLUTION)",
    );
    expect(dcCard.embed.description).not.toContain("claim:");
    expect(dcCard.embed.description).not.toContain("api_key");
    expect(dcCard.embed.description).not.toContain("SUPERSECRET");

    // Terminal cards hide YES/NO and Co-Host on both platforms.
    const tgCard = renderCard(m, "TELEGRAM");
    const tgLabels = tgCard.buttons.flat().map((b) => b.text);
    expect(tgLabels.some((l) => l.includes("🟢") || l.includes("🔴"))).toBe(false);
    expect(tgLabels.some((l) => /Co-Host/i.test(l))).toBe(false);
    expect(tgLabels).toContain("📊 Portfolio");
    expect(tgLabels).toContain("🔄 Refresh");

    const dcLabels = dcCard.rows.flat().map((b) => b.text);
    expect(
      dcLabels.some((l) => l.includes("Buy YES") || l.includes("Buy NO")),
    ).toBe(false);
    expect(dcLabels.some((l) => /Co-Host/i.test(l))).toBe(false);
    expect(dcLabels).toContain("📊 Portfolio");
    expect(dcLabels).toContain("🔄 Refresh\u2002\u2002");
  });

  test("proof label follows host: Pyth Hermes / Solscan / Verify; non-https omitted", () => {
    const pyth = renderMarketCard(
      model({
        status: "RESOLVED",
        resolutionProofUrl: "https://hermes.pyth.network/v2/updates/price/123?ids=0xabc",
      }),
    );
    expect(pyth).toContain(">Pyth Hermes</a>");
    const other = renderMarketCard(
      model({ status: "RESOLVED", resolutionProofUrl: "https://example.com/proof" }),
    );
    expect(other).toContain(">Verify</a>");
    const insecure = renderMarketCard(
      model({ status: "RESOLVED", resolutionProofUrl: "http://solscan.io/tx/INSECURE" }),
    );
    expect(insecure).not.toContain("Proof:");
    expect(insecure).not.toContain("INSECURE");
    // Proof line only shows for RESOLVED, never for a LIVE market.
    expect(
      renderMarketCard(
        model({ status: "LIVE", resolutionProofUrl: "https://solscan.io/tx/SIG" }),
      ),
    ).not.toContain("Proof:");
  });

  test("terminal cards: clean compact status, no hot marker, no wager prompt", () => {
    const expectations: Array<[CardStatus, string]> = [
      ["LOCKED", "🔒 LOCKED"],
      ["RESOLVED", "✅ RESOLVED"],
      ["REFUNDED", "↩️ REFUNDED"],
    ];
    for (const [status, compact] of expectations) {
      const hotTerminal = model({
        status,
        volumeUsdcE6: HOT_MARKET_THRESHOLDS.MIN_VOLUME_USDC_E6,
        uniqueTraders: HOT_MARKET_THRESHOLDS.MIN_TRADERS,
        chatCount: HOT_MARKET_THRESHOLDS.MIN_MIRRORS,
      });
      const tg = renderMarketCard(hotTerminal);
      expect(tg.split("\n")[0]).toBe(
        `🎟️ <code>WGN-AB12</code> · ${compact}`,
      );
      expect(tg).not.toContain("🔥");
      expect(tg).not.toContain("Place your wagers");

      const dc = renderDiscordMarketCard(hotTerminal);
      expect(dc.embed.title).toBe(`🎟️ WGN-AB12 · ${compact}`);
      expect(dc.embed.description).not.toContain("🔥");
      expect(dc.embed.description).not.toContain("Place your wagers");
    }
  });

  test("active compact statuses (FUNDING/THIN/LIVE) render plain, without pool parens", () => {
    for (const [status, label] of [
      ["FUNDING", "FUNDING"],
      ["THIN", "THIN"],
      ["LIVE", "LIVE"],
    ] as const) {
      const tg = renderMarketCard(model({ status, poolUsdcE6: 1_200_000_000n }));
      expect(tg.split("\n")[0]).toBe(`🎟️ <code>WGN-AB12</code> · ${label}`);
      expect(tg).not.toContain(`(${formatCompactUsd(1_200_000_000n)})`);
    }
  });
});
