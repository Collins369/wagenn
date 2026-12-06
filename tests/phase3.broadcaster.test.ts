/**
 * Phase 3 — cross-platform card broadcaster (`src/workers/cardBroadcaster.ts`).
 *
 * Independently re-asserts:
 *   - Simultaneous Telegram + Discord fan-out for one `market_pda`.
 *   - Discord `30046` guard: `card_created_at > 1h` forces Idle (60s / 500bps)
 *     while `terminal` and `manualRefresh` still bypass.
 *   - Discord `20022` guard requiring BOTH `ChannelType.GuildAnnouncement` AND
 *     `MessageFlags.Crossposted` before refusing an auto-edit.
 *   - `10008`/`10003`/`50001`/`50013` pruning without blocking siblings.
 *   - `429 retry_after` per-chat backoff; `30046` markRendered without pruning.
 *   - Terminal `RESOLVED` forces an immediate flush on both platforms.
 *
 * Strictly `$0` / offline: fake APIs + fake edits. No RPC, no DB, no `.env`.
 */
import { describe, expect, test } from "bun:test";
import { ChannelType, MessageFlags } from "discord-api-types/v10";

import {
  CardBroadcaster,
  DiscordEditSkippedError,
  classifyDiscordEditError,
  createDiscordCardAdapter,
  isCrosspostedFlag,
  type BroadcastTarget,
  type DiscordCardApi,
} from "../src/workers/cardBroadcaster";
import { createDiscordCardApiFromClient } from "../src/bots/discord";
import { renderDiscordMarketCard } from "../src/bots/cardRenderer";

const MARKET_PDA = "DozPPyVJ9tsQhR5AfjDnuVtqfPGFsVifQfsNLpHhm3cw";
const NOW = 10_000_000_000;

function target(
  chatId: string,
  platform: "TELEGRAM" | "DISCORD",
  overrides: Partial<BroadcastTarget> = {},
): BroadcastTarget {
  return {
    marketPda: MARKET_PDA,
    platform,
    chatId,
    cardMessageId: `msg-${chatId}`,
    lastRenderedBps: null,
    lastActivityAt: NOW,
    lastEditedAtMs: null,
    isDirty: true,
    // Recent creation so the >1h Discord throttle does not apply by default.
    cardCreatedAtMs: NOW,
    status: "LIVE",
    liveBps: 5_000,
    ...overrides,
  };
}

interface Harness {
  broadcaster: CardBroadcaster;
  run: (nowMs?: number) => Promise<{
    edited: number;
    skipped: number;
    gone: number;
    failed: number;
  }>;
  edits: string[];
  rendered: string[];
  gone: string[];
  dirty: string[];
}

function makeBroadcaster(options: {
  targets: BroadcastTarget[];
  edit: (t: BroadcastTarget) => Promise<unknown>;
}): Harness {
  let now = NOW;
  const edits: string[] = [];
  const rendered: string[] = [];
  const gone: string[] = [];
  const dirty: string[] = [];

  const broadcaster = new CardBroadcaster({
    now: () => now,
    loadTargets: async () => options.targets,
    renderCard: (t) => {
      rendered.push(`${t.platform}:${t.chatId}`);
      return `card:${t.chatId}`;
    },
    editCard: async (t) => {
      edits.push(`${t.platform}:${t.chatId}`);
      return options.edit(t);
    },
    markRendered: async (t) => {
      rendered.push(`rendered:${t.platform}:${t.chatId}`);
    },
    markGone: async (t) => {
      gone.push(`${t.platform}:${t.chatId}`);
    },
    markDirty: async (t) => {
      dirty.push(`${t.platform}:${t.chatId}`);
    },
    logger: {},
  });

  return {
    broadcaster,
    run: async (nowMs?: number) => {
      if (nowMs !== undefined) now = nowMs;
      return broadcaster.flushOnce();
    },
    edits,
    rendered,
    gone,
    dirty,
  };
}

// ---------------------------------------------------------------------------
// Simultaneous fan-out
// ---------------------------------------------------------------------------

describe("CardBroadcaster — simultaneous TG + Discord fan-out", () => {
  test("one market_pda edits both platform targets in a single pass", async () => {
    const harness = makeBroadcaster({
      targets: [target("tg-1", "TELEGRAM"), target("dc-1", "DISCORD")],
      edit: async () => ({ ok: true }),
    });
    const result = await harness.run();
    expect(result.edited).toBe(2);
    expect(result.failed).toBe(0);
    expect(harness.edits).toContain("TELEGRAM:tg-1");
    expect(harness.edits).toContain("DISCORD:dc-1");
  });
});

// ---------------------------------------------------------------------------
// Discord 30046 — >1h old card is forced to Idle
// ---------------------------------------------------------------------------

describe("CardBroadcaster — Discord 30046 (>1h) forces Idle 60s tier", () => {
  test("recent HOT activity cannot upgrade an >1h-old Discord card", async () => {
    const oldCard = target("dc-old", "DISCORD", {
      lastActivityAt: NOW, // recent → HOT if not for the 30046 guard
      cardCreatedAtMs: NOW - 3_600_001,
      lastRenderedBps: 5_000,
      lastEditedAtMs: NOW - 61_000,
      liveBps: 5_400, // 400 bps: passes HOT (>=100) but fails IDLE (>=500)
    });
    const harness = makeBroadcaster({
      targets: [oldCard],
      edit: async () => ({ ok: true }),
    });
    const result = await harness.run();
    expect(result.edited).toBe(0);
    expect(result.skipped).toBe(1);
    expect(harness.edits).toEqual([]);
  });

  test("a >=500bps move still flushes the forced-Idle Discord card", async () => {
    const oldCard = target("dc-old", "DISCORD", {
      lastActivityAt: NOW,
      cardCreatedAtMs: NOW - 3_600_001,
      lastRenderedBps: 5_000,
      lastEditedAtMs: NOW - 61_000,
      liveBps: 5_600,
    });
    const harness = makeBroadcaster({
      targets: [oldCard],
      edit: async () => ({ ok: true }),
    });
    const result = await harness.run();
    expect(result.edited).toBe(1);
  });

  test("the 30046 guard is Discord-only (same-age Telegram card flushes as HOT)", async () => {
    const tgCard = target("tg-old", "TELEGRAM", {
      lastActivityAt: NOW,
      cardCreatedAtMs: NOW - 3_600_001,
      lastRenderedBps: 5_000,
      lastEditedAtMs: NOW - 61_000,
      liveBps: 5_400,
    });
    const harness = makeBroadcaster({
      targets: [tgCard],
      edit: async () => ({ ok: true }),
    });
    const result = await harness.run();
    expect(result.edited).toBe(1);
  });

  test("terminal and manualRefresh still bypass the forced-Idle tier", async () => {
    const terminal = target("dc-term", "DISCORD", {
      lastActivityAt: NOW,
      cardCreatedAtMs: NOW - 3_600_001,
      lastRenderedBps: 5_000,
      lastEditedAtMs: NOW - 61_000,
      liveBps: 5_400,
      status: "RESOLVED",
    });
    const manual = target("dc-manual", "DISCORD", {
      lastActivityAt: NOW,
      cardCreatedAtMs: NOW - 3_600_001,
      lastRenderedBps: 5_000,
      lastEditedAtMs: NOW - 61_000,
      liveBps: 5_400,
      manualRefresh: true,
    });
    const harness = makeBroadcaster({
      targets: [terminal, manual],
      edit: async () => ({ ok: true }),
    });
    const result = await harness.run();
    expect(result.edited).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// Discord 20022 — Announcement + Crossposted guard
// ---------------------------------------------------------------------------

function makeDiscordApi(options: {
  channelType: number;
  crossposted: boolean;
}): { api: DiscordCardApi; edits: Array<Record<string, unknown>> } {
  const edits: Array<Record<string, unknown>> = [];
  const api: DiscordCardApi = {
    async editMessage(params) {
      edits.push(params as unknown as Record<string, unknown>);
      return { ok: true };
    },
    async getChannelType() {
      return options.channelType;
    },
    async isCrossposted() {
      return options.crossposted;
    },
  };
  return { api, edits };
}

describe("createDiscordCardAdapter — 20022 requires BOTH checks to be safe", () => {
  test("Announcement channel alone is skipped (never edited)", async () => {
    const { api, edits } = makeDiscordApi({
      channelType: ChannelType.GuildAnnouncement,
      crossposted: false,
    });
    const adapter = createDiscordCardAdapter(api);
    expect(adapter.platform).toBe("DISCORD");
    await expect(
      adapter.editCard(target("dc", "DISCORD"), "text"),
    ).rejects.toBeInstanceOf(DiscordEditSkippedError);
    expect(edits).toEqual([]);
  });

  test("Crossposted message alone is skipped (never edited)", async () => {
    const { api, edits } = makeDiscordApi({
      channelType: ChannelType.GuildText,
      crossposted: true,
    });
    const adapter = createDiscordCardAdapter(api);
    const error = await adapter
      .editCard(target("dc", "DISCORD"), "text")
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DiscordEditSkippedError);
    expect((error as DiscordEditSkippedError).reason).toBe("CROSSPOSTED");
    expect(edits).toEqual([]);
  });

  test("BOTH Announcement AND Crossposted is skipped", async () => {
    const { api, edits } = makeDiscordApi({
      channelType: ChannelType.GuildAnnouncement,
      crossposted: true,
    });
    const adapter = createDiscordCardAdapter(api);
    await expect(
      adapter.editCard(target("dc", "DISCORD"), "text"),
    ).rejects.toBeInstanceOf(DiscordEditSkippedError);
    expect(edits).toEqual([]);
  });

  test("a plain text channel that is NOT crossposted is edited", async () => {
    const { api, edits } = makeDiscordApi({
      channelType: ChannelType.GuildText,
      crossposted: false,
    });
    const adapter = createDiscordCardAdapter(api);
    await adapter.editCard(target("dc", "DISCORD"), "fresh", [
      [{ text: "YES", callbackData: "b:WGN-AAAA:yu1" }],
    ]);
    expect(edits.length).toBe(1);
    expect(edits[0]!.channelId).toBe("dc");
    expect(edits[0]!.text).toBe("fresh");
  });

  test("forwards the full freshly rendered embed to api.editMessage", async () => {
    const { api, edits } = makeDiscordApi({
      channelType: ChannelType.GuildText,
      crossposted: false,
    });
    const adapter = createDiscordCardAdapter(api);
    const card = renderDiscordMarketCard({
      shortCode: "WGN-TEST",
      question: "Will SOL close above $190?",
      status: "LIVE",
      yesPriceBps: 6_200,
      poolUsdcE6: 6_000_000n,
      volumeUsdcE6: 1_000_000n,
      uniqueTraders: 2,
      chatCount: 1,
      expiryTs: 2_000_000_000n,
      resolver: { kind: "AUTO" },
    });
    await adapter.editCard(
      target("dc", "DISCORD", { shortCode: "WGN-TEST" }),
      card.embed.description,
      card.rows,
      card.embed,
    );
    expect(edits.length).toBe(1);
    // The full embed (title/description/colour) is forwarded verbatim.
    expect(edits[0]!.embed).toEqual(card.embed);
    expect((edits[0]!.embed as { title: string }).title).toBe(
      "🎟️ WGN-TEST · LIVE",
    );
    expect(edits[0]!.shortCode).toBe("WGN-TEST");
  });

  test("omits the embed override when the render payload has none (legacy)", async () => {
    const { api, edits } = makeDiscordApi({
      channelType: ChannelType.GuildText,
      crossposted: false,
    });
    const adapter = createDiscordCardAdapter(api);
    await adapter.editCard(target("dc", "DISCORD"), "legacy body");
    expect(edits.length).toBe(1);
    expect(edits[0]!.embed).toBeUndefined();
  });
});

describe("createDiscordCardApiFromClient — live client enforces both guards", () => {
  function makeClient(options: { channelType: number; flagsValue: number }) {
    const edits: Array<Record<string, unknown>> = [];
    const message = {
      flags: { has: (flag: number) => (options.flagsValue & flag) === flag },
      edit: async (payload: Record<string, unknown>) => {
        edits.push(payload);
        return {};
      },
    };
    const channel = {
      type: options.channelType,
      messages: { fetch: async () => message },
    };
    const client = {
      channels: { cache: new Map([["chan", channel]]) },
    };
    return { client, edits };
  }

  test("Announcement channel throws before touching the message", async () => {
    const { client, edits } = makeClient({
      channelType: ChannelType.GuildAnnouncement,
      flagsValue: 0,
    });
    const api = createDiscordCardApiFromClient(client as never);
    await expect(
      api.editMessage({ channelId: "chan", messageId: "m1", text: "x" }),
    ).rejects.toBeInstanceOf(DiscordEditSkippedError);
    expect(edits).toEqual([]);
  });

  test("Crossposted message throws before editing", async () => {
    const { client, edits } = makeClient({
      channelType: ChannelType.GuildText,
      flagsValue: MessageFlags.Crossposted,
    });
    const api = createDiscordCardApiFromClient(client as never);
    await expect(
      api.editMessage({ channelId: "chan", messageId: "m1", text: "x" }),
    ).rejects.toBeInstanceOf(DiscordEditSkippedError);
    expect(edits).toEqual([]);
  });

  test("plain channel edit without an embed override falls back to a derived title", async () => {
    // Contract (L4): the embed is the single source of truth. When a caller
    // supplies no `embed` override, the adapter derives one from `text` +
    // `shortCode`. Production broadcast edits now always forward the freshly
    // rendered embed (see the adapter/broadcaster seam tests), so this exercises
    // only the low-level fallback.
    const { client, edits } = makeClient({
      channelType: ChannelType.GuildText,
      flagsValue: 0,
    });
    const api = createDiscordCardApiFromClient(client as never);
    await api.editMessage({
      channelId: "chan",
      messageId: "m1",
      text: "fresh",
      buttons: [[{ text: "YES", callbackData: "b:WGN-AAAA:yu1" }]],
    });
    expect(edits.length).toBe(1);
    const payload = edits[0]!;
    expect(payload.content).toBe("");
    expect(payload.components).toBeDefined();
    const embeds = payload.embeds as Array<{
      title?: string;
      description?: string;
    }>;
    expect(Array.isArray(embeds)).toBe(true);
    expect(embeds.length).toBe(1);
    // The embed carries the card body (single source of truth), not the content.
    expect(embeds[0]!.description).toBe("fresh");
    // Fallback only: without an override the title is derived from the code.
    expect(embeds[0]!.title).toBe("⚡ WGN-AAAA");
  });

  test("an explicit embed override wins over the derived fallback", async () => {
    const { client, edits } = makeClient({
      channelType: ChannelType.GuildText,
      flagsValue: 0,
    });
    const api = createDiscordCardApiFromClient(client as never);
    const embed = {
      title: "🎟️ WGN-AAAA · LIVE",
      description: "rendered body",
      color: 0x5865f2,
    };
    await api.editMessage({
      channelId: "chan",
      messageId: "m1",
      text: embed.description,
      buttons: [[{ text: "YES", callbackData: "b:WGN-AAAA:yu1" }]],
      embed,
    });
    expect(edits.length).toBe(1);
    expect(edits[0]!.embeds).toEqual([embed]);
  });

  test("isCrosspostedFlag reads the Crossposted bitflag", () => {
    expect(isCrosspostedFlag(MessageFlags.Crossposted)).toBe(true);
    expect(isCrosspostedFlag(0)).toBe(false);
    expect(isCrosspostedFlag(undefined)).toBe(false);
  });

  test("DEFECT (live seam): 10003 Unknown Channel must classify CHAT_GONE (prune)", async () => {
    // `resolveChannel` swallows the coded `channels.fetch` rejection and returns
    // null; `editMessage` then throws a generic `channel_unavailable` Error that
    // `classifyDiscordEditError` maps to TRANSIENT → the card is never pruned and
    // the broadcaster retries every tick (dirty loop). This test FAILS on the
    // current implementation and documents the seam Neon must route to build-worker.
    const client = {
      channels: {
        cache: new Map<string, unknown>(),
        fetch: async () => {
          throw { code: 10003, message: "Unknown Channel" };
        },
      },
    };
    const api = createDiscordCardApiFromClient(client as never);
    const error = await api
      .editMessage({ channelId: "gone", messageId: "m1", text: "x" })
      .catch((e: unknown) => e);
    expect(classifyDiscordEditError(error).kind).toBe("CHAT_GONE");
  });


  test("Check A: card edits carry the full rendered embed (not just content)", async () => {
    // `/join` posts `{ content: "", embeds: [card.embed], components }`. The
    // broadcast edit path now forwards the freshly rendered
    // `renderDiscordMarketCard().embed` (title `🎟️ <CODE> · <STATUS>`, body,
    // colour) so the in-place edit deep-equals the posted card instead of
    // rebuilding a legacy `⚡ <CODE>` title.
    const { client, edits } = makeClient({
      channelType: ChannelType.GuildText,
      flagsValue: 0,
    });
    const api = createDiscordCardApiFromClient(client as never);
    const card = renderDiscordMarketCard({
      shortCode: "WGN-TEST",
      question: "Will SOL close above $190?",
      status: "LIVE",
      yesPriceBps: 6_200,
      poolUsdcE6: 6_000_000n,
      volumeUsdcE6: 1_000_000n,
      uniqueTraders: 2,
      chatCount: 1,
      expiryTs: 2_000_000_000n,
      resolver: { kind: "AUTO" },
    });
    await api.editMessage({
      channelId: "chan",
      messageId: "m1",
      text: card.embed.description,
      buttons: card.rows,
      // The adapter/broadcaster now forwards the full freshly rendered embed.
      embed: card.embed,
    });
    expect(edits.length).toBe(1);
    expect(Array.isArray(edits[0]!.embeds)).toBe(true);
    expect(edits[0]!.embeds).toEqual([card.embed]);
    // The embed title carries the redesign contract, not the legacy `⚡` title.
    expect((edits[0]!.embeds as Array<{ title: string }>)[0]!.title).toBe(
      "🎟️ WGN-TEST · LIVE",
    );
  });
});

// ---------------------------------------------------------------------------
// Discord error classification + broadcaster handling
// ---------------------------------------------------------------------------

describe("classifyDiscordEditError — full mapping", () => {
  test("20022 and DiscordEditSkippedError map to PUBLISHED", () => {
    expect(classifyDiscordEditError({ code: 20022 }).kind).toBe("PUBLISHED");
    expect(
      classifyDiscordEditError(new DiscordEditSkippedError("CROSSPOSTED")).kind,
    ).toBe("PUBLISHED");
  });

  test("30046 maps to OLD_THROTTLED", () => {
    expect(classifyDiscordEditError({ code: 30046 }).kind).toBe("OLD_THROTTLED");
  });

  test("10008/10003/50001/50013 map to CHAT_GONE", () => {
    for (const code of [10008, 10003, 50001, 50013]) {
      expect(classifyDiscordEditError({ code }).kind).toBe("CHAT_GONE");
    }
  });

  test("429 / retry_after maps to RETRY_AFTER with seconds", () => {
    const r = classifyDiscordEditError({ status: 429, retry_after: 7 });
    expect(r.kind).toBe("RETRY_AFTER");
    expect(r.retryAfterSec).toBe(7);
  });

  test("anything else is TRANSIENT", () => {
    expect(classifyDiscordEditError(new Error("boom")).kind).toBe("TRANSIENT");
  });
});

describe("CardBroadcaster — Discord error pruning never blocks siblings", () => {
  test("REST 20022 marks the card rendered (not gone) and keeps siblings", async () => {
    const harness = makeBroadcaster({
      targets: [target("dc-bad", "DISCORD"), target("dc-good", "DISCORD")],
      edit: async (t) => {
        if (t.chatId === "dc-bad") throw { code: 20022 };
        return { ok: true };
      },
    });
    const result = await harness.run();
    expect(result.edited).toBe(1);
    expect(result.skipped).toBe(1);
    expect(result.gone).toBe(0);
    expect(harness.gone).toEqual([]);
    expect(harness.rendered).toContain("rendered:DISCORD:dc-bad");
  });

  test("10008/10003/50001/50013 prune the dead chat, siblings still edit", async () => {
    for (const code of [10008, 10003, 50001, 50013]) {
      const harness = makeBroadcaster({
        targets: [target("dc-dead", "DISCORD"), target("dc-live", "DISCORD")],
        edit: async (t) => {
          if (t.chatId === "dc-dead") throw { code };
          return { ok: true };
        },
      });
      const result = await harness.run();
      expect(result.gone).toBe(1);
      expect(result.edited).toBe(1);
      expect(harness.gone).toEqual(["DISCORD:dc-dead"]);
      expect(harness.edits).toContain("DISCORD:dc-live");
    }
  });

  test("30046 marks rendered without pruning or dirty-looping", async () => {
    const harness = makeBroadcaster({
      targets: [target("dc-old", "DISCORD")],
      edit: async () => {
        throw { code: 30046 };
      },
    });
    const result = await harness.run();
    expect(result.skipped).toBe(1);
    expect(result.gone).toBe(0);
    expect(harness.gone).toEqual([]);
    expect(harness.dirty).toEqual([]);
    expect(harness.rendered).toContain("rendered:DISCORD:dc-old");
  });

  test("429 retry_after backs off only the rate-limited Discord chat", async () => {
    let fail = true;
    const harness = makeBroadcaster({
      targets: [target("dc-a", "DISCORD"), target("dc-b", "DISCORD")],
      edit: async (t) => {
        if (t.chatId === "dc-a" && fail) {
          fail = false;
          throw { status: 429, retry_after: 5 };
        }
        return { ok: true };
      },
    });
    const first = await harness.run(NOW);
    expect(first.edited).toBe(1); // dc-b
    harness.edits.length = 0;
    await harness.run(NOW + 1_000);
    expect(harness.edits).not.toContain("DISCORD:dc-a");
    expect(harness.edits).toContain("DISCORD:dc-b");
    harness.edits.length = 0;
    await harness.run(NOW + 6_000);
    expect(harness.edits).toContain("DISCORD:dc-a");
  });
});

// ---------------------------------------------------------------------------
// Terminal flush on both platforms
// ---------------------------------------------------------------------------

describe("CardBroadcaster — RESOLVED forces an immediate dual-platform flush", () => {
  test("identical bps still flushes both Telegram and Discord on terminal", async () => {
    const base = {
      lastRenderedBps: 5_000,
      liveBps: 5_000,
      lastEditedAtMs: NOW, // interval would normally suppress
      status: "RESOLVED" as const,
    };
    const harness = makeBroadcaster({
      targets: [
        target("tg", "TELEGRAM", base),
        target("dc", "DISCORD", base),
      ],
      edit: async () => ({ ok: true }),
    });
    const result = await harness.run();
    expect(result.edited).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// Embed forwarding through the broadcaster edit seam
// ---------------------------------------------------------------------------

describe("CardBroadcaster — forwards renderCard's embed to editCard", () => {
  const EMBED = {
    title: "🎟️ WGN-TEST · LIVE",
    description: "rendered discord body",
    color: 0x5865f2,
  } as const;

  function makeEmbedBroadcaster(rendered: unknown) {
    const calls: Array<{
      text: string;
      buttons?: unknown;
      embed?: unknown;
    }> = [];
    const broadcaster = new CardBroadcaster({
      now: () => NOW,
      loadTargets: async () => [target("dc-1", "DISCORD")],
      renderCard: () => rendered as never,
      editCard: async (_t, text, buttons, embed) => {
        calls.push({ text, buttons, embed });
      },
      markRendered: async () => {},
      markGone: async () => {},
      markDirty: async () => {},
      logger: {},
    });
    return { broadcaster, calls };
  }

  test("process() passes the rendered embed (title/description/colour) through", async () => {
    const { broadcaster, calls } = makeEmbedBroadcaster({
      text: EMBED.description,
      buttons: [[{ text: "YES", callbackData: "b:WGN-AAAA:yu1" }]],
      embed: EMBED,
    });
    const result = await broadcaster.flushOnce();
    expect(result.edited).toBe(1);
    expect(calls.length).toBe(1);
    expect(calls[0]!.text).toBe(EMBED.description);
    expect(calls[0]!.embed).toEqual(EMBED);
    expect((calls[0]!.embed as { title: string }).title).toBe(
      "🎟️ WGN-TEST · LIVE",
    );
  });

  test("legacy string render forwards no embed (undefined)", async () => {
    const { broadcaster, calls } = makeEmbedBroadcaster("legacy card text");
    const result = await broadcaster.flushOnce();
    expect(result.edited).toBe(1);
    expect(calls.length).toBe(1);
    expect(calls[0]!.text).toBe("legacy card text");
    expect(calls[0]!.embed).toBeUndefined();
  });
});
