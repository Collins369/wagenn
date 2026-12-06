/**
 * Phase 3 Stage B — third remediation regression locks.
 *
 * Locks the three fixes verified live in the Gate 3 canary:
 *  1. Activity → HOT tier: `markSyndicationsDirty` (store + inline fallback) and
 *     `persistTradeWithFees` / `finalizePendingSolWager` refresh `lastActivityAt`,
 *     so a trade promotes chats to HOT (≤5s) and a 468-bps move flushes (HOT ≥100).
 *  2. Terminal card rendering: RESOLVED/LOCKED/REFUNDED render a status badge
 *     (RESOLVED shows the winner), omit "Place your wagers", and hide YES/NO bets;
 *     LIVE is unchanged.
 *  3. Market-creation spend cap: `MARKET_CREATION_MAX_SOL_LAMPORTS = 40_000_000n`
 *     is the create default (with opt-in authority ceiling); resolve keeps the dev cap.
 *
 * Strictly offline/$0: injected fake DB + source-level assertions (no network/DB).
 */
import { describe, expect, test } from "bun:test";

import { groupSyndications } from "../src/db/schema";
import { createPostgresMarketStateStore } from "../src/workers/heliusListener";
import { tierFor, shouldFlush } from "../src/workers/cardBroadcaster";
import {
  renderCard,
  renderDiscordMarketCard,
  type MarketCardModel,
} from "../src/bots/cardRenderer";
import { MARKET_CREATION_MAX_SOL_LAMPORTS } from "../src/config";

const SRC = `${import.meta.dir}/../src`;

async function readSrc(rel: string): Promise<string> {
  return Bun.file(`${SRC}/${rel}`).text();
}

function baseModel(overrides: Partial<MarketCardModel> = {}): MarketCardModel {
  return {
    shortCode: "WGN-TEST",
    question: "Will it happen?",
    status: "LIVE",
    yesPriceBps: 5_000,
    poolUsdcE6: 6_000_000n,
    volumeUsdcE6: 1_000_000n,
    uniqueTraders: 2,
    chatCount: 1,
    expiryTs: 2_000_000_000n,
    resolver: { kind: "AUTO" },
    devSafetyCaps: true,
    presetAsset: "USDC",
    asset: "USDC",
    creatorName: null,
    cohostName: null,
    isCohosted: false,
    ...overrides,
  };
}

// Minimal Drizzle-like fake capturing every `update(table).set(values)`.
function makeFakeDb() {
  const updates: Array<{ table: unknown; values: Record<string, unknown> }> = [];
  const db: Record<string, unknown> = {
    update: (table: unknown) => {
      const builder: Record<string, unknown> = {};
      builder.set = (values: Record<string, unknown>) => {
        updates.push({ table, values });
        return builder;
      };
      builder.where = () => builder;
      builder.returning = () => Promise.resolve([]);
      builder.then = (
        onFulfilled?: (value: unknown) => unknown,
        onRejected?: (reason: unknown) => unknown,
      ) => Promise.resolve([]).then(onFulfilled, onRejected);
      return builder;
    },
  };
  return { db: db as never, updates };
}

// ---------------------------------------------------------------------------
// 1. Activity → HOT tier
// ---------------------------------------------------------------------------

describe("heliusListener.markSyndicationsDirty — refreshes activity (HOT tier)", () => {
  test("sets isDirty AND lastActivityAt, and refreshes unconditionally on repeat", async () => {
    const { db, updates } = makeFakeDb();
    const store = createPostgresMarketStateStore(db, {} as never);

    await store.markSyndicationsDirty("MarketPda1111");
    expect(updates.length).toBe(1);
    expect(updates[0]!.table).toBe(groupSyndications);
    expect(updates[0]!.values.isDirty).toBe(true);
    expect(updates[0]!.values.lastActivityAt).toBeInstanceOf(Date);

    // A row that is already dirty must still refresh lastActivityAt (not gated on is_dirty).
    await new Promise((r) => setTimeout(r, 2));
    await store.markSyndicationsDirty("MarketPda1111");
    expect(updates.length).toBe(2);
    expect(updates[1]!.values.isDirty).toBe(true);
    expect(updates[1]!.values.lastActivityAt).toBeInstanceOf(Date);
    expect(
      (updates[1]!.values.lastActivityAt as Date).getTime(),
    ).toBeGreaterThanOrEqual((updates[0]!.values.lastActivityAt as Date).getTime());
  });

  test("source: store method + inline persist fallback both set isDirty + lastActivityAt", async () => {
    const src = await readSrc("workers/heliusListener.ts");
    const hits =
      src.match(/isDirty:\s*true,\s*lastActivityAt:\s*new Date\(\)/g) ?? [];
    expect(hits.length).toBeGreaterThanOrEqual(2);
  });
});

describe("pmamm trade persistence — refreshes syndication activity", () => {
  test("persistTradeWithFees and finalizePendingSolWager update lastActivityAt for all syndications", async () => {
    const src = await readSrc("core/pmamm.ts");
    const persistIdx = src.indexOf("function persistTradeWithFees");
    const finalizeIdx = src.indexOf("function finalizePendingSolWager");
    expect(persistIdx).toBeGreaterThan(-1);
    expect(finalizeIdx).toBeGreaterThan(persistIdx);

    const persistBody = src.slice(persistIdx, finalizeIdx);
    const finalizeBody = src.slice(finalizeIdx, finalizeIdx + 6000);
    for (const body of [persistBody, finalizeBody]) {
      expect(body).toContain("lastActivityAt: new Date()");
      expect(body).toContain("update(groupSyndications)");
      expect(body).toContain("eq(groupSyndications.marketPda");
    }
    const total = (src.match(/lastActivityAt:\s*new Date\(\)/g) ?? []).length;
    expect(total).toBeGreaterThanOrEqual(2);
  });
});

describe("tierFor / shouldFlush — activity fix enables the ≤5s HOT flush", () => {
  test("lastActivityAt=now is HOT; stale is WARM/IDLE (number and Date forms)", () => {
    const now = Date.now();
    expect(tierFor(now)).toBe("HOT");
    expect(tierFor(new Date(now))).toBe("HOT");
    expect(tierFor(now - 10 * 60_000)).toBe("WARM");
    expect(tierFor(now - 61 * 60_000)).toBe("IDLE");
  });

  test("a 468-bps move flushes under HOT (>100bps) but NOT under IDLE (<500bps)", () => {
    const now = Date.now();
    expect(
      shouldFlush({
        tier: "HOT",
        lastRenderedBps: 6663,
        liveBps: 7131, // +468 bps (the live canary wager move)
        lastEditedAtMs: now - 60_000,
        nowMs: now,
      }),
    ).toBe(true);
    expect(
      shouldFlush({
        tier: "IDLE",
        lastRenderedBps: 6663,
        liveBps: 7131,
        lastEditedAtMs: now - 120_000,
        nowMs: now,
      }),
    ).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 2. Terminal card rendering
// ---------------------------------------------------------------------------

describe("RESOLVED card renders a winner badge and hides betting (both platforms)", () => {
  for (const side of ["YES", "NO"] as const) {
    test(`Telegram renderCard RESOLVED winner ${side}`, () => {
      const card = renderCard(
        baseModel({ status: "RESOLVED", winningSide: side }),
        "TELEGRAM",
      );
      expect(card.text).toContain("✅ RESOLVED");
      expect(card.text).toContain(`🏆 Winner: <b>${side}</b>`);
      expect(card.text).not.toContain("Place your wagers");
      const labels = card.buttons.flat().map((b) => b.text);
      expect(labels.some((l) => l.includes("🟢") || l.includes("🔴"))).toBe(false);
      expect(labels).toContain("📊 Portfolio");
      expect(labels).toContain("🔄 Refresh");
    });

    test(`Discord renderDiscordMarketCard RESOLVED winner ${side}`, () => {
      const card = renderDiscordMarketCard(
        baseModel({ status: "RESOLVED", winningSide: side }),
      );
      // RESOLVED status is carried by the embed title (not the body).
      expect(card.embed.title).toContain("✅ RESOLVED");
      expect(card.embed.description).toContain(`🏆 Winner: **${side}**`);
      expect(card.embed.description).not.toContain("Place your wagers");
      const labels = card.rows.flat().map((b) => b.text);
      expect(labels.some((l) => l.includes("🟢") || l.includes("🔴"))).toBe(false);
      expect(labels).toContain("📊 Portfolio");
      expect(labels).toContain("🔄 Refresh\u2002\u2002");
    });
  }
});

describe("LOCKED / REFUNDED hide betting; LIVE is unchanged", () => {
  for (const status of ["LOCKED", "REFUNDED"] as const) {
    test(`${status}: no wager prompt and no YES/NO bets on either platform`, () => {
      const tg = renderCard(baseModel({ status }), "TELEGRAM");
      expect(tg.text).toContain(status);
      expect(tg.text).not.toContain("Place your wagers");
      expect(
        tg.buttons.flat().some((b) => b.text.includes("🟢") || b.text.includes("🔴")),
      ).toBe(false);

      const dc = renderDiscordMarketCard(baseModel({ status }));
      // The body no longer echoes the status; the embed title carries it.
      expect(dc.embed.title).toContain(status);
      expect(dc.embed.description).not.toContain("Place your wagers");
      expect(
        dc.rows.flat().some((b) => b.text.includes("🟢") || b.text.includes("🔴")),
      ).toBe(false);
      expect(dc.rows.flat().map((b) => b.text)).toContain("📊 Portfolio");
    });
  }

  test("LIVE keeps the badge, the wager CTA, and YES/NO quick-bet buttons", () => {
    const tg = renderCard(baseModel({ status: "LIVE" }), "TELEGRAM");
    expect(tg.text).toContain("· LIVE");
    expect(tg.text).toContain("Wager with");
    const tgLabels = tg.buttons.flat().map((b) => b.text);
    expect(tgLabels.some((l) => l.includes("🟢") && l.includes("YES"))).toBe(true);
    expect(tgLabels.some((l) => l.includes("🔴") && l.includes("NO"))).toBe(true);

    const dc = renderDiscordMarketCard(baseModel({ status: "LIVE" }));
    expect(dc.embed.title).toContain("· LIVE");
    expect(dc.embed.description).toContain("Wager with");
    expect(dc.rows.flat().some((b) => b.text.includes("🟢"))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 3. Market-creation spend cap
// ---------------------------------------------------------------------------

describe("market-creation spend cap", () => {
  test("MARKET_CREATION_MAX_SOL_LAMPORTS === 40_000_000n", () => {
    expect(MARKET_CREATION_MAX_SOL_LAMPORTS).toBe(40_000_000n);
  });

  test("createMarketWithAuthority uses it as the default + opt-in ceiling; resolve keeps the dev cap", async () => {
    const src = await readSrc("bots/authorityOps.ts");
    const createIdx = src.indexOf("export async function createMarketWithAuthority");
    const resolveIdx = src.indexOf("export async function resolveMarketWithAuthority");
    expect(createIdx).toBeGreaterThan(-1);
    expect(resolveIdx).toBeGreaterThan(createIdx);

    const createBody = src.slice(createIdx, resolveIdx);
    expect(createBody).toContain(
      "params.maxSolSpendLamports ?? MARKET_CREATION_MAX_SOL_LAMPORTS",
    );
    expect(createBody).toContain(
      "maxAuthoritySolLamports: MARKET_CREATION_MAX_SOL_LAMPORTS",
    );

    const resolveBody = src.slice(resolveIdx);
    expect(resolveBody).toContain("DEV_SAFETY_CAPS.MAX_WAGER_LAMPORTS_E9");
    expect(resolveBody).not.toContain("MARKET_CREATION_MAX_SOL_LAMPORTS");

    // authoritySigner: opt-in ceiling defaults to the dev wager cap (other callers unchanged).
    const signer = await readSrc("wallet/authoritySigner.ts");
    expect(signer).toContain(
      "params.maxAuthoritySolLamports ?? DEV_SAFETY_CAPS.MAX_WAGER_LAMPORTS_E9",
    );
  });
});
