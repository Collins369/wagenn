/**
 * Phase 14 — `Co-hosts: N` rendering, persistent `[ 💧 Co-Host ]`, and the
 * broadcaster's batched distinct-count aggregate.
 *
 * Strictly offline: pure render functions + a fake Drizzle-shaped DB that
 * returns controlled rows per selected projection. Proves:
 *   - Telegram/Discord render `Co-hosts: <N>` (default 0);
 *   - the Co-Host button is shown on FUNDING/THIN/LIVE even when count > 0;
 *   - terminal (LOCKED/RESOLVED/REFUNDED) cards never render it;
 *   - `listDirty` computes `cohostCount` in ONE batched query (no N+1).
 */
import { describe, expect, test } from "bun:test";

import {
  buildCardButtons,
  buildDiscordCardButtons,
  renderDiscordMarketCard,
  renderMarketCard,
  type MarketCardModel,
} from "../src/bots/cardRenderer";
import { createPostgresSyndicationRepository } from "../src/workers/cardBroadcaster";

function model(overrides: Partial<MarketCardModel> = {}): MarketCardModel {
  return {
    shortCode: "WGN-AB12",
    question: "Will SOL close above $200?",
    status: "LIVE",
    yesPriceBps: 6_200,
    poolUsdcE6: 6_000_000n,
    volumeUsdcE6: 0n,
    uniqueTraders: 2,
    chatCount: 1,
    expiryTs: 2_000_000_000n,
    resolver: { kind: "AUTO" },
    devSafetyCaps: true,
    presetAsset: "USDC",
    asset: "USDC",
    winningSide: null,
    cohostCount: 0,
    ...overrides,
  };
}

describe("Co-hosts: N rendering", () => {
  test("Telegram renders Co-hosts: 3, never a single name", () => {
    const text = renderMarketCard(
      model({ cohostCount: 3, cohostName: "@bob", isCohosted: true }),
    );
    expect(text).toContain("└ Co-hosts: <b>3</b>");
    expect(text).not.toContain("@bob");
    expect(text).not.toContain("unclaimed");
  });

  test("Discord renders Co-hosts: **3**", () => {
    const desc = renderDiscordMarketCard(model({ cohostCount: 3 })).embed
      .description;
    expect(desc).toContain("└ Co-hosts: **3**");
  });

  test("defaults to 0 when the count is absent", () => {
    const m = model();
    const withoutCount = { ...m, cohostCount: undefined } as MarketCardModel;
    expect(renderMarketCard(withoutCount)).toContain("└ Co-hosts: <b>0</b>");
    expect(renderDiscordMarketCard(withoutCount).embed.description).toContain(
      "└ Co-hosts: **0**",
    );
  });
});

describe("persistent [ 💧 Co-Host ] button", () => {
  const OPEN = ["FUNDING", "THIN", "LIVE"] as const;
  const TERMINAL = ["LOCKED", "RESOLVED", "REFUNDED"] as const;
  const hasCohost = (rows: Array<Array<{ text: string }>>) =>
    rows.flat().some((b) => /Co-Host/.test(b.text));

  for (const status of OPEN) {
    test(`${status}: shown on both platforms even with cohostCount>0`, () => {
      const m = model({ status, cohostCount: 2, isCohosted: true });
      expect(hasCohost(buildCardButtons(m))).toBe(true);
      expect(hasCohost(buildDiscordCardButtons(m))).toBe(true);
      const labels = buildCardButtons(m)
        .flat()
        .map((b) => b.text);
      expect(labels).toContain("💧 Co-Host");
    });
  }

  for (const status of TERMINAL) {
    test(`${status}: hidden on both platforms`, () => {
      const m = model({ status });
      expect(hasCohost(buildCardButtons(m))).toBe(false);
      expect(hasCohost(buildDiscordCardButtons(m))).toBe(false);
    });
  }
});

// ---------------------------------------------------------------------------
// Broadcaster batched aggregate
// ---------------------------------------------------------------------------

function mainRow(marketPda: string, platform: "TELEGRAM" | "DISCORD") {
  return {
    id: `syn-${platform}`,
    marketPda,
    platform,
    chatId: platform === "TELEGRAM" ? "-100" : "200",
    cardMessageId: "42",
    lastRenderedBps: 5_000,
    lastActivityAt: new Date(1_900_000_000_000),
    lastEditedAt: null,
    isDirty: true,
    cardCreatedAt: null,
    shortCode: "WGN-AB12",
    question: "Will SOL close above $200?",
    status: "LIVE",
    marketType: "SOCIAL",
    resolverHandle: "admin",
    poolUsdcE6: 6_000_000n,
    volumeUsdcE6: 0n,
    uniqueTraders: 2,
    expiryTs: 2_000_000_000n,
    yesPriceBps: 5_000,
    winningSide: null,
    creatorName: "alice",
    creatorTgId: "123",
    cohostName: null,
    isCohosted: false,
  };
}

function makeBroadcasterDb(rows: ReturnType<typeof mainRow>[]) {
  const state = { selects: 0 };
  const marketIds = [...new Set(rows.map((r) => r.marketPda))];
  const db = {
    select(projection?: unknown) {
      state.selects += 1;
      const keys =
        projection && typeof projection === "object"
          ? Object.keys(projection as Record<string, unknown>)
          : [];
      const builder: Record<string, unknown> = {};
      const chain = () => builder;
      builder.from = chain;
      builder.innerJoin = chain;
      builder.where = chain;
      builder.orderBy = chain;
      builder.groupBy = chain;
      builder.limit = chain;
      builder.then = (
        resolve?: (value: unknown) => unknown,
        reject?: (reason: unknown) => unknown,
      ) => {
        let result: unknown[] = [];
        if (keys.includes("chatId")) {
          result = rows;
        } else if (keys.includes("active")) {
          // LP aggregate: distinct count + active depth per market.
          result = marketIds.map((marketPda, index) => ({
            marketPda,
            count: 2,
            active: "6000000",
            cohostCount: index === 0 ? 3 : 1,
          }));
        } else if (keys.includes("count")) {
          // Syndicated chat count per market.
          result = marketIds.map((marketPda) => ({ marketPda, count: 2 }));
        }
        return Promise.resolve(result).then(resolve, reject);
      };
      return builder;
    },
  };
  return { db: db as never, state };
}

describe("broadcaster batched cohost count", () => {
  test("maps cohostCount from one aggregate query (no N+1)", async () => {
    const rows = [mainRow("MKT-A", "TELEGRAM"), mainRow("MKT-B", "DISCORD")];
    const { db, state } = makeBroadcasterDb(rows);
    const repo = createPostgresSyndicationRepository(db);
    const targets = await repo.listDirty();

    expect(targets).toHaveLength(2);
    // 3 batched selects total (main + chat count + LP aggregate), not per row.
    expect(state.selects).toBe(3);
    expect(targets[0]!.cohostCount).toBe(3);
    expect(targets[1]!.cohostCount).toBe(1);
    // Active depth still reflects the filtered sum.
    expect(targets[0]!.poolUsdcE6).toBe(6_000_000n);
  });
});
