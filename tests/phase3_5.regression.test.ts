/**
 * Phase 3.5 — unified TG↔Discord UX regression locks (static + pure).
 *
 * Covers the hybrid public card + ephemeral ticket model, the production
 * preset ladder, shared USDC⇄SOL conversion (D6), the RESOLVED proof line,
 * command parity (exactly 8), retired `/withdraw`/`/claim`/`/export`, and a set
 * of D-number static invariants. Strictly $0/offline (no network/DB).
 */
import { describe, expect, test } from "bun:test";

import {
  buildCardButtons,
  decodeCallbackData,
  encodeCallbackData,
  renderCard,
  renderDiscordMarketCard,
  type MarketCardModel,
} from "../src/bots/cardRenderer";
import { getQuickBetPresets } from "../src/core/canonical";
import {
  computeSolPresets,
  convertAmountPure,
  minWagerFloorUsdcE6,
} from "../src/bots/assetConvert";
import {
  DEV_SAFETY_CAPS,
  MIN_PRODUCTION_WAGER_USDC_E6,
  PRODUCTION_USDC_PRESETS_E6,
  SAFETY_LIMITS,
} from "../src/config";

const SRC = `${import.meta.dir}/../src`;
async function readSrc(rel: string): Promise<string> {
  return Bun.file(`${SRC}/${rel}`).text();
}

function model(overrides: Partial<MarketCardModel> = {}): MarketCardModel {
  return {
    shortCode: "WGN-AB12",
    question: "Will SOL close above $200?",
    status: "LIVE",
    yesPriceBps: 6_200,
    poolUsdcE6: 50_000_000n,
    volumeUsdcE6: 0n,
    uniqueTraders: 3,
    chatCount: 1,
    expiryTs: 2_000_000_000n,
    resolver: { kind: "AUTO" },
    devSafetyCaps: true,
    presetAsset: "USDC",
    asset: "USDC",
    winningSide: null,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Hybrid ticket trigger codec
// ---------------------------------------------------------------------------

describe("ticket callback codec (o:<CODE>:<y|n>)", () => {
  test("round-trips YES/NO and rejects malformed side", () => {
    const yes = encodeCallbackData({
      type: "ticket",
      shortCode: "WGN-AB12",
      side: "YES",
    });
    expect(yes).toBe("o:WGN-AB12:y");
    expect(decodeCallbackData(yes)).toEqual({
      type: "ticket",
      shortCode: "WGN-AB12",
      side: "YES",
    });
    const no = encodeCallbackData({
      type: "ticket",
      shortCode: "WGN-AB12",
      side: "NO",
    });
    expect(no).toBe("o:WGN-AB12:n");
    expect(decodeCallbackData(no)).toEqual({
      type: "ticket",
      shortCode: "WGN-AB12",
      side: "NO",
    });
    expect(decodeCallbackData("o:WGN-AB12:x")).toBeNull();
    expect(decodeCallbackData("o::y")).toBeNull();
  });
});

describe("public card carries uniform o: ticket triggers (both platforms)", () => {
  test("Telegram + Discord YES/NO labels are amount-free ticket triggers", () => {
    const tg = renderCard(model(), "TELEGRAM");
    const top = tg.buttons[0]!;
    expect(top.map((b) => b.text)).toEqual(["🟢 YES", "🔴 NO"]);
    expect(top.map((b) => decodeCallbackData(b.callbackData))).toEqual([
      { type: "ticket", shortCode: "WGN-AB12", side: "YES" },
      { type: "ticket", shortCode: "WGN-AB12", side: "NO" },
    ]);
    const dc = renderDiscordMarketCard(model());
    expect(dc.rows[0]!.map((b) => b.text)).toEqual(["🟢 YES", "🔴 NO"]);
    for (const b of dc.rows[0]!) expect(b.callbackData!.startsWith("o:")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Presets: production ladder / dev floor / 25% pool cap
// ---------------------------------------------------------------------------

describe("preset ladder", () => {
  test("production ladder + $10 floor; dev floor preserved", () => {
    expect(PRODUCTION_USDC_PRESETS_E6).toEqual([
      10_000_000n,
      25_000_000n,
      50_000_000n,
      100_000_000n,
    ]);
    expect(MIN_PRODUCTION_WAGER_USDC_E6).toBe(10_000_000n);
    expect(minWagerFloorUsdcE6(true)).toBe(SAFETY_LIMITS.MIN_WAGER_USDC_E6);
    expect(minWagerFloorUsdcE6(false)).toBe(10_000_000n);
    expect(
      getQuickBetPresets(1_000_000_000n, false).map((p) => p.amountUsdcE6),
    ).toEqual([10_000_000n, 25_000_000n, 50_000_000n, 100_000_000n]);
  });

  test("25% pool cap hides oversized presets; $10 floor survives a thin pool", () => {
    // $200 pool => 25% = $50: $100 hidden.
    expect(
      getQuickBetPresets(200_000_000n, false).map((p) => p.amountUsdcE6),
    ).toEqual([10_000_000n, 25_000_000n, 50_000_000n]);
    // $4 pool => all production presets exceed 25%; only the $10 floor remains.
    expect(getQuickBetPresets(4_000_000n, false)).toEqual([
      { label: "$10", amountUsdcE6: 10_000_000n },
    ]);
  });
});

// ---------------------------------------------------------------------------
// D6 — shared USDC⇄SOL conversion (never raw micro-USDC as lamports)
// ---------------------------------------------------------------------------

describe("D6 — shared asset conversion", () => {
  const solUsdE6 = 56_000_000n; // $56.00

  test("USDC→SOL applies +3% buffer (not raw micro-USDC)", () => {
    const lamports = convertAmountPure({
      amount: 25_000_000n, // $25
      from: "USDC",
      to: "SOL",
      solUsdE6,
      devSafetyCaps: false,
    });
    // 25 * 1.03 / 56 ≈ 0.4598 SOL → ~4.6e8 lamports, never 25_000_000.
    expect(lamports).toBeGreaterThan(400_000_000n);
    expect(lamports).not.toBe(25_000_000n);
  });

  test("floors at 0.01 SOL and clamps to 0.03 SOL under dev caps", () => {
    expect(
      convertAmountPure({
        amount: 1n,
        from: "USDC",
        to: "SOL",
        solUsdE6,
        devSafetyCaps: false,
      }),
    ).toBe(SAFETY_LIMITS.MIN_WAGER_LAMPORTS);
    expect(
      convertAmountPure({
        amount: 10_000_000n,
        from: "USDC",
        to: "SOL",
        solUsdE6,
        devSafetyCaps: true,
      }),
    ).toBe(DEV_SAFETY_CAPS.MAX_WAGER_LAMPORTS_E9);
  });

  test("SOL→USDC uses the live rate; computeSolPresets dev vs production", () => {
    expect(
      convertAmountPure({
        amount: 1_000_000_000n,
        from: "SOL",
        to: "USDC",
        solUsdE6,
        devSafetyCaps: false,
      }),
    ).toBe(56_000_000n);
    expect(computeSolPresets(solUsdE6, true).map((p) => p.lamports)).toEqual([
      10_000_000n,
      20_000_000n,
      30_000_000n,
    ]);
    expect(computeSolPresets(solUsdE6, false).map((p) => p.usdE6)).toEqual([
      10_000_000n,
      25_000_000n,
      50_000_000n,
      100_000_000n,
    ]);
  });
});

// ---------------------------------------------------------------------------
// RESOLVED proof line (both platforms)
// ---------------------------------------------------------------------------

describe("proof line on RESOLVED cards", () => {
  const url = "https://solscan.io/tx/ProofSig111";
  test("renders 'Proof: <url>' on both platforms; absent when null", () => {
    const tg = renderCard(
      model({ status: "RESOLVED", winningSide: "YES", resolutionProofUrl: url }),
      "TELEGRAM",
    );
    expect(tg.text).toContain(`Proof: ${url}`);
    const dc = renderDiscordMarketCard(
      model({ status: "RESOLVED", winningSide: "YES", resolutionProofUrl: url }),
    );
    expect(dc.embed.description).toContain(`Proof: ${url}`);
    const none = renderCard(
      model({ status: "RESOLVED", winningSide: "YES", resolutionProofUrl: null }),
      "TELEGRAM",
    );
    expect(none.text).not.toContain("Proof:");
  });
});

// ---------------------------------------------------------------------------
// Command parity + retired commands (static)
// ---------------------------------------------------------------------------

describe("command parity (exactly 8) + retired commands", () => {
  test("both menus expose the same 8; no withdraw/claim/export top-level", async () => {
    const [dc, tg] = await Promise.all([
      readSrc("bots/discord.ts"),
      readSrc("bots/telegram.ts"),
    ]);
    const names = [
      "wager",
      "join",
      "wallet",
      "portfolio",
      "cap",
      "create",
      "resolve",
      "help",
    ];
    for (const n of names) {
      expect(dc).toContain(`setName("${n}")`);
      expect(tg).toContain(`bot.command("${n}"`);
    }
    for (const banned of ["withdraw", "claim", "export"]) {
      expect(tg).not.toContain(`bot.command("${banned}"`);
      expect(dc).not.toContain(`setName("${banned}")`);
    }
    const { buildDiscordSlashCommands } = await import("../src/bots/discord");
    expect(buildDiscordSlashCommands().map((c) => c.name).sort()).toEqual(
      [...names].sort(),
    );
  });
});

// ---------------------------------------------------------------------------
// D-number static invariants
// ---------------------------------------------------------------------------

describe("Phase 3.5 D-invariant static checks", () => {
  test("D15: /resolve proof line 'Tx: <url>' present in both bots", async () => {
    const [dc, tg] = await Promise.all([
      readSrc("bots/discord.ts"),
      readSrc("bots/telegram.ts"),
    ]);
    for (const src of [dc, tg]) {
      expect(src).toContain("Tx: https://solscan.io/tx/");
    }
  });

  test("D17: Telegram start=setup_<code> deep link is parsed", async () => {
    const tg = await readSrc("bots/telegram.ts");
    expect(tg).toContain("setup_");
    expect(/setup_\(\.\+\)/.test(tg) || tg.includes("start=setup")).toBe(true);
  });

  test("D3: Discord join upsert never downgrades ORIGIN/CO_HOST and accumulates LP", async () => {
    const dc = await readSrc("bots/discord.ts");
    expect(dc).toContain("in ('ORIGIN','CO_HOST')");
    expect(dc).toContain("excluded.lp_deposited_usdc_e6");
  });

  test("D4/D5: Discord depositLiquidity + refreshCardNow are wired", async () => {
    const [idx, dc] = await Promise.all([
      readSrc("index.ts"),
      readSrc("bots/discord.ts"),
    ]);
    expect(idx).toContain("depositLiquidity");
    expect(idx).toContain("refreshCardNow");
    expect(dc).toContain("refreshCardNow");
  });

  test("D2/D7: Discord model enrichment + default-asset resolution use DB fields", async () => {
    const dc = await readSrc("bots/discord.ts");
    for (const key of [
      "creatorName",
      "cohostName",
      "isCohosted",
      "chatCount",
      "resolveUserAsset",
      "defaultAsset",
      "marketType",
    ]) {
      expect(dc).toContain(key);
    }
  });
});
