/**
 * Phase 11 — `/create` immediate live card posting + pin (Telegram + Discord)
 * and the card-only syndication upsert.
 *
 * Strictly offline: injected fake DB, fake grammY transformer, fake Discord
 * interactions, injected clock. No network, no signing, no live bots.
 */
import { describe, expect, test } from "bun:test";

import { loadConfig } from "../src/config";
import {
  createTelegramBot,
  type TelegramBotDeps,
} from "../src/bots/telegram";
import { createDiscordBot, type DiscordBotDeps } from "../src/bots/discord";
import { persistCardMessage } from "../src/bots/syndicationCard";
import { groupSyndications } from "../src/db/schema";

const MINIMAL_ENV = {
  DATABASE_URL: "postgresql://user:pass@localhost:5432/wagenn",
  HELIUS_RPC_URL: "https://mainnet.helius-rpc.com/?api_key=test-key",
  HELIUS_WS_URL: "wss://mainnet.helius-rpc.com/?api_key=test-key",
  TG_BOT_TOKEN: "123456:TEST-TOKEN-NOT-REAL",
  TG_WEBHOOK_SECRET: "test-webhook-secret",
  PUBLIC_BASE_URL: "https://example.test",
} as const;

const AUTHORITY_ENV = {
  AUTHORITY_OPS_ENABLED: "true",
  FEE_ROUTER_PRIVATE_KEY: "test-fee-router-secret",
  FEE_ROUTER_PUBKEY: "test-fee-router-pubkey",
} as const;

const MARKET_PDA = "DozPPyVJ9tsQhR5AfjDnuVtqfPGFsVifQfsNLpHhm3cw";
const SHORT_CODE = "WGN-AB12";
const CHAT_ID = -1_000;
const DISCORD_CHANNEL = "chan-9";

function pricePythResult(overrides: Record<string, unknown> = {}) {
  return {
    ok: true,
    existing: false,
    marketPda: MARKET_PDA,
    shortCode: SHORT_CODE,
    signature: "Sig111",
    feedId: "0xfeed",
    asset: "SOL",
    operator: "ABOVE",
    strikePriceE6: 200_000_000n,
    expiryTs: BigInt(1_900_000_000),
    question: "Will SOL be above $200?",
    ...overrides,
  };
}

function socialResult(overrides: Record<string, unknown> = {}) {
  return {
    ok: true,
    existing: false,
    marketType: "SOCIAL",
    marketPda: MARKET_PDA,
    shortCode: SHORT_CODE,
    signature: "Sig222",
    question: "Will Wagenn ship Phase 11?",
    expiryTs: BigInt(Date.UTC(2026, 11, 7, 15, 0, 0) / 1000),
    resolverHandle: "alice",
    ...overrides,
  };
}

function marketLookup() {
  return {
    marketPda: MARKET_PDA,
    shortCode: SHORT_CODE,
    question: "Will SOL be above $200?",
    poolUsdcE6: 10_000_000n,
    status: "FUNDING",
    volumeUsdcE6: 0n,
    uniqueTraders: 0,
    expiryTs: BigInt(1_900_000_000),
    winningSide: null,
    resolver: { kind: "AUTO" as const },
    chatCount: 1,
  };
}

// A Drizzle-like fake that records writes and serves a select queue.
function makeDb(selectSequence: unknown[][] = []) {
  const selects = [...selectSequence];
  const inserts: Array<Record<string, unknown>> = [];
  const conflicts: Array<Record<string, unknown>> = [];
  const db: Record<string, unknown> = {
    select: () => {
      const rows = selects.length > 0 ? selects.shift()! : [];
      const builder: Record<string, unknown> = {};
      const chain = () => builder;
      builder.from = chain;
      builder.where = chain;
      builder.limit = chain;
      builder.orderBy = chain;
      builder.innerJoin = chain;
      builder.leftJoin = chain;
      builder.then = (
        resolve?: (value: unknown) => unknown,
        reject?: (reason: unknown) => unknown,
      ) => Promise.resolve(rows).then(resolve, reject);
      return builder;
    },
    insert: () => {
      const builder: Record<string, unknown> = {};
      builder.values = (values: Record<string, unknown>) => {
        inserts.push(values);
        return builder;
      };
      builder.onConflictDoUpdate = (config: Record<string, unknown>) => {
        conflicts.push(config);
        return builder;
      };
      builder.returning = () => Promise.resolve([]);
      builder.then = (
        resolve?: (value: unknown) => unknown,
        reject?: (reason: unknown) => unknown,
      ) => Promise.resolve([]).then(resolve, reject);
      return builder;
    },
    update: () => {
      const builder: Record<string, unknown> = {};
      builder.set = () => builder;
      builder.where = () => builder;
      builder.then = (
        resolve?: (value: unknown) => unknown,
        reject?: (reason: unknown) => unknown,
      ) => Promise.resolve([]).then(resolve, reject);
      return builder;
    },
  };
  return { db: db as never, inserts, conflicts };
}

/** Select queue for card build: [cardLookup, creator, count, synRows]. */
function cardBuildSelects(cardLookup: unknown[] = []): unknown[][] {
  return [cardLookup, [{ username: "alice", tgId: 700n }], [{ count: 1 }], []];
}

// ---------------------------------------------------------------------------
// Telegram harness
// ---------------------------------------------------------------------------

interface ApiCall {
  method: string;
  payload: Record<string, unknown>;
}

interface TgHarness {
  bot: { init: () => Promise<unknown>; handleUpdate: (u: unknown) => Promise<unknown> };
  calls: ApiCall[];
  inserts: Array<Record<string, unknown>>;
  conflicts: Array<Record<string, unknown>>;
  refreshed: string[];
  hydrated: string[];
}

function tgCannedResult(method: string, payload: Record<string, unknown>): unknown {
  if (method === "getMe") {
    return {
      id: 1,
      is_bot: true,
      first_name: "Wagenn",
      username: "wagenn_bot",
      can_join_groups: true,
      can_read_all_group_messages: false,
      supports_inline_queries: false,
    };
  }
  if (method === "sendMessage") {
    const ephemeral = Boolean(payload.ephemeral_message_parameters);
    return {
      message_id: ephemeral ? 0 : 1_000,
      date: 1_900_000_000,
      chat: { id: payload.chat_id, type: "supergroup" },
      text: payload.text,
      ...(ephemeral ? { ephemeral_message_id: 55_555 } : {}),
    };
  }
  if (method === "getUpdates") return [];
  return true;
}

function makeTgHarness(options: {
  result: Record<string, unknown>;
  selectSequence: unknown[][];
  loadMarketByCode?: () => Promise<ReturnType<typeof marketLookup> | null>;
  failCardSend?: boolean;
  failPin?: boolean;
}): TgHarness {
  const calls: ApiCall[] = [];
  const refreshed: string[] = [];
  const hydrated: string[] = [];
  const { db, inserts, conflicts } = makeDb(options.selectSequence);
  const deps: TelegramBotDeps = {
    mode: "polling",
    now: () => 1_900_000_000_000,
    db,
    operatorUserIds: [700],
    loadMarketByCode:
      options.loadMarketByCode ?? (async () => marketLookup()),
    authorityOps: { createMarket: async () => options.result },
    refreshMarketState: async (pda: string) => {
      refreshed.push(pda);
      return null;
    },
    hydrateMarket: async (pda: string) => {
      hydrated.push(pda);
      return null;
    },
  };
  const created = createTelegramBot(loadConfig(MINIMAL_ENV), deps);
  const bot = created.bot as unknown as TgHarness["bot"];
  (
    bot as unknown as { api: { config: { use: (fn: unknown) => void } } }
  ).api.config.use(
    async (
      _prev: unknown,
      method: string,
      payload: Record<string, unknown>,
    ) => {
      calls.push({ method, payload });
      if (method === "pinChatMessage" && options.failPin) {
        throw { error_code: 400, description: "Bad Request: not enough rights" };
      }
      if (method === "sendMessage") {
        const ephemeral = Boolean(payload.ephemeral_message_parameters);
        // Simulate a card-send failure while still allowing text/ephemeral fallback.
        if (options.failCardSend && !ephemeral && payload.reply_markup) {
          throw { error_code: 500, description: "send failed" };
        }
      }
      return { ok: true, result: tgCannedResult(method, payload) };
    },
  );
  return { bot, calls, inserts, conflicts, refreshed, hydrated };
}

function groupCreateUpdate(text = "/create PRICE_PYTH SOL ABOVE 200 2026-12-20") {
  return {
    update_id: 2,
    message: {
      message_id: 11,
      date: 1_900_000_000,
      chat: { id: CHAT_ID, type: "supergroup", title: "Traders" },
      from: { id: 700, is_bot: false, first_name: "Operator" },
      text,
    },
  };
}

function cardSends(harness: TgHarness): ApiCall[] {
  return harness.calls.filter(
    (c) =>
      c.method === "sendMessage" &&
      c.payload.chat_id === CHAT_ID &&
      !c.payload.ephemeral_message_parameters &&
      c.payload.reply_markup != null,
  );
}

function ephemeralSends(harness: TgHarness): ApiCall[] {
  return harness.calls.filter(
    (c) => c.method === "sendMessage" && c.payload.ephemeral_message_parameters,
  );
}

function allGroupText(harness: TgHarness): string {
  return harness.calls
    .filter((c) => c.method === "sendMessage")
    .map((c) => String(c.payload.text ?? ""))
    .join("\n");
}

function callbackIds(call: ApiCall): string[] {
  const markup = call.payload.reply_markup as
    | { inline_keyboard?: Array<Array<{ callback_data?: string }>> }
    | undefined;
  return (markup?.inline_keyboard ?? [])
    .flat()
    .map((b) => b.callback_data)
    .filter((v): v is string => typeof v === "string");
}

// ---------------------------------------------------------------------------
// Telegram /create card posting
// ---------------------------------------------------------------------------

describe("Phase 11 — Telegram /create posts the live card", () => {
  test("PRICE_PYTH success posts a pinned WGN card and persists its id", async () => {
    const harness = makeTgHarness({
      result: pricePythResult(),
      selectSequence: cardBuildSelects(),
    });
    await harness.bot.init();
    await harness.bot.handleUpdate(groupCreateUpdate());

    const cards = cardSends(harness);
    expect(cards.length).toBe(1);
    expect(String(cards[0]!.payload.text ?? "")).toContain("🎟️");
    expect(String(cards[0]!.payload.text ?? "")).toContain("WGN-AB12");
    const ids = callbackIds(cards[0]!);
    expect(ids.some((id) => id.startsWith("o:WGN-AB12:"))).toBe(true);

    // Best-effort pin attempted.
    expect(
      harness.calls.some((c) => c.method === "pinChatMessage"),
    ).toBe(true);

    // Card-only syndication upsert recorded with the real message id.
    const inserted = harness.inserts.find((v) => v.cardMessageId != null);
    expect(inserted).toBeDefined();
    expect(inserted!.cardMessageId).toBe("1000");
    expect(inserted!.isDirty).toBe(false);
    const conflict = harness.conflicts.find((c) => {
      const set = c.set as Record<string, unknown> | undefined;
      return set?.cardMessageId === "1000";
    });
    expect(conflict).toBeDefined();
    const set = conflict!.set as Record<string, unknown>;
    expect(set.isDirty).toBe(false);

    // Hydration + refresh attempted for the new PDA.
    expect(harness.refreshed).toContain(MARKET_PDA);
    expect(harness.hydrated).toContain(MARKET_PDA);

    // Confirmation is ephemeral and never just the bare stub.
    const emp = ephemeralSends(harness);
    expect(emp.length).toBe(1);
    expect(String(emp[0]!.payload.text ?? "")).toContain("WGN-AB12");
    expect(allGroupText(harness)).not.toBe("Market creation submitted.");
    expect(
      harness.calls.some(
        (c) =>
          c.method === "sendMessage" &&
          String(c.payload.text ?? "") === "Market creation submitted.",
      ),
    ).toBe(false);
  });

  test("SOCIAL success posts the same live card", async () => {
    const harness = makeTgHarness({
      result: socialResult(),
      selectSequence: cardBuildSelects(),
    });
    await harness.bot.init();
    await harness.bot.handleUpdate(
      groupCreateUpdate('/create "Will Wagenn ship Phase 11?" 15m'),
    );

    const cards = cardSends(harness);
    expect(cards.length).toBe(1);
    expect(String(cards[0]!.payload.text ?? "")).toContain("🎟️");
    expect(String(cards[0]!.payload.text ?? "")).toContain("WGN-AB12");
    expect(harness.inserts.some((v) => v.cardMessageId === "1000")).toBe(true);
    const emp = ephemeralSends(harness);
    expect(String(emp[0]!.payload.text ?? "")).toContain("SOCIAL market");
  });

  test("pin permission error is swallowed; card + persistence still succeed", async () => {
    const harness = makeTgHarness({
      result: pricePythResult(),
      selectSequence: cardBuildSelects(),
      failPin: true,
    });
    await harness.bot.init();
    await harness.bot.handleUpdate(groupCreateUpdate());

    expect(cardSends(harness).length).toBe(1);
    expect(harness.inserts.some((v) => v.cardMessageId === "1000")).toBe(true);
    expect(ephemeralSends(harness).length).toBe(1);
  });

  test("dedup-existing links the existing WGN card without double-posting", async () => {
    const harness = makeTgHarness({
      result: pricePythResult({ existing: true }),
      // First select = existing card lookup hit; no further selects needed.
      selectSequence: [[{ cardMessageId: "777" }]],
    });
    await harness.bot.init();
    await harness.bot.handleUpdate(groupCreateUpdate());

    expect(cardSends(harness)).toEqual([]);
    const emp = ephemeralSends(harness);
    expect(emp.length).toBe(1);
    const text = String(emp[0]!.payload.text ?? "");
    expect(text).toContain("WGN-AB12");
    expect(text).toMatch(/already exists/i);
    expect(harness.inserts).toEqual([]);
  });

  test("simulated result is a text-only no-op (no card, pin, or write)", async () => {
    const harness = makeTgHarness({
      result: {
        ok: false,
        code: "SIMULATED",
        message: "Market creation simulated; no market was persisted.",
      },
      selectSequence: [],
    });
    await harness.bot.init();
    await harness.bot.handleUpdate(groupCreateUpdate());

    expect(cardSends(harness)).toEqual([]);
    expect(harness.calls.some((c) => c.method === "pinChatMessage")).toBe(false);
    expect(harness.inserts).toEqual([]);
    expect(allGroupText(harness)).toContain("simulated");
  });

  test("loadMarket null falls back to a safe text confirmation", async () => {
    const harness = makeTgHarness({
      result: pricePythResult(),
      selectSequence: [], // card lookup returns []
      loadMarketByCode: async () => null,
    });
    await harness.bot.init();
    await harness.bot.handleUpdate(groupCreateUpdate());

    expect(cardSends(harness)).toEqual([]);
    expect(harness.inserts).toEqual([]);
    expect(allGroupText(harness)).toContain("WGN-AB12");
  });

  test("card send failure falls back to text without crashing", async () => {
    const harness = makeTgHarness({
      result: pricePythResult(),
      selectSequence: cardBuildSelects(),
      failCardSend: true,
    });
    await harness.bot.init();
    await harness.bot.handleUpdate(groupCreateUpdate());

    // The card attempt failed → nothing persisted, and a plain text fallback
    // (no reply_markup) naming the market was sent without crashing.
    expect(harness.inserts).toEqual([]);
    expect(
      harness.calls.some(
        (c) =>
          c.method === "sendMessage" &&
          c.payload.chat_id === CHAT_ID &&
          c.payload.reply_markup == null &&
          String(c.payload.text ?? "").includes("WGN-AB12"),
      ),
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Discord harness
// ---------------------------------------------------------------------------

interface DiscordSend {
  payload: Record<string, unknown>;
}

interface FakeInteraction {
  user: { id: string; username?: string };
  channelId: string;
  channel: {
    id: string;
    type: number;
    send?: (payload: Record<string, unknown>) => Promise<{
      id?: string;
      pin?(): Promise<unknown>;
    }>;
  };
  deferred?: boolean;
  replied?: boolean;
  commandName: string;
  options: {
    getString(name: string, required?: boolean): string | null;
    getBoolean(name: string): boolean | null;
    getInteger(name: string): number | null;
  };
  editReplyCalls: Array<Record<string, unknown> | undefined>;
  replyCalls: Array<Record<string, unknown> | undefined>;
  deferReply(opts?: Record<string, unknown>): Promise<unknown>;
  editReply(opts?: Record<string, unknown>): Promise<unknown>;
  reply(opts?: Record<string, unknown>): Promise<unknown>;
  followUp(opts?: Record<string, unknown>): Promise<unknown>;
  deleteReply(): Promise<unknown>;
  showModal(modal: unknown): Promise<unknown>;
  update(opts?: Record<string, unknown>): Promise<unknown>;
}

function makeDiscordInteraction(options: {
  channel?: FakeInteraction["channel"];
  raw?: string;
} = {}): FakeInteraction {
  const interaction: FakeInteraction = {
    user: { id: "111", username: "alice" },
    channelId: DISCORD_CHANNEL,
    channel: options.channel ?? { id: DISCORD_CHANNEL, type: 0 },
    commandName: "create",
    options: {
      getString: (name: string) => (name === "raw" ? (options.raw ?? "x") : null),
      getBoolean: () => null,
      getInteger: () => null,
    },
    editReplyCalls: [],
    replyCalls: [],
    async deferReply() {
      this.deferred = true;
      return {};
    },
    async editReply(opts?: Record<string, unknown>) {
      this.editReplyCalls.push(opts);
      this.deferred = true;
      this.replied = true;
      return {};
    },
    async reply(opts?: Record<string, unknown>) {
      this.replyCalls.push(opts);
      this.replied = true;
      return {};
    },
    async followUp(opts?: Record<string, unknown>) {
      this.replyCalls.push(opts);
      this.replied = true;
      return {};
    },
    async deleteReply() {
      return {};
    },
    async showModal() {
      return {};
    },
    async update() {
      return {};
    },
  };
  return interaction;
}

function makeDiscordHarness(options: {
  result: Record<string, unknown>;
  selectSequence: unknown[][];
  sendImpl?: (payload: Record<string, unknown>) => Promise<{
    id?: string;
    pin?(): Promise<unknown>;
  }>;
  loadMarketByCode?: () => Promise<ReturnType<typeof marketLookup> | null>;
}) {
  const { db, inserts, conflicts } = makeDb(options.selectSequence);
  const sends: DiscordSend[] = [];
  const pins: number[] = [];
  let pinHook: (() => Promise<unknown>) | null = null;
  const channel = {
    id: DISCORD_CHANNEL,
    type: 0,
    send: async (payload: Record<string, unknown>) => {
      sends.push({ payload });
      if (options.sendImpl) return options.sendImpl(payload);
      return {
        id: "pub-msg-1",
        pin: async () => {
          pins.push(1);
          if (pinHook) await pinHook();
          return {};
        },
      };
    },
  };
  const deps: DiscordBotDeps = {
    config: loadConfig({ ...MINIMAL_ENV, ...AUTHORITY_ENV }),
    db,
    client: {
      on: () => {},
      login: async () => undefined,
      destroy: async () => undefined,
      channels: { cache: new Map() },
      isReady: () => true,
    } as unknown as DiscordBotDeps["client"],
    now: () => 1_900_000_000_000,
    autoLogin: false,
    operatorUserIds: ["111"],
    createMarket: async () => options.result,
    loadMarketByCode: options.loadMarketByCode ?? (async () => marketLookup()),
    refreshMarketState: async () => null,
    hydrateMarket: async () => null,
  };
  const { handlers } = createDiscordBot(deps);
  return {
    handlers,
    channel,
    sends,
    pins,
    inserts,
    conflicts,
    setPinHook: (hook: () => Promise<unknown>) => {
      pinHook = hook;
    },
  };
}

function customIdsOf(payload: Record<string, unknown>): string[] {
  const components = (payload.components ?? []) as Array<{
    components?: Array<{ data?: { custom_id?: unknown } }>;
  }>;
  const ids: string[] = [];
  for (const row of components) {
    for (const component of row.components ?? []) {
      const id = component.data?.custom_id;
      if (typeof id === "string") ids.push(id);
    }
  }
  return ids;
}

function lastDiscordText(interaction: FakeInteraction): string {
  const call = [...interaction.editReplyCalls, ...interaction.replyCalls].at(-1);
  return String(call?.content ?? "");
}

// ---------------------------------------------------------------------------
// Discord /create card posting
// ---------------------------------------------------------------------------

describe("Phase 11 — Discord /create posts the live card", () => {
  test("PRICE_PYTH success posts a pinned embed with WGN code + persists id", async () => {
    const harness = makeDiscordHarness({
      result: pricePythResult(),
      selectSequence: cardBuildSelects(),
    });
    const interaction = makeDiscordInteraction({ channel: harness.channel });
    await harness.handlers.handleCommand(interaction as never);

    expect(harness.sends.length).toBe(1);
    const payload = harness.sends[0]!.payload;
    expect(payload.embeds).toBeDefined();
    expect(JSON.stringify(payload.embeds)).toContain("WGN-AB12");
    expect(customIdsOf(payload).some((id) => id.startsWith("o:WGN-AB12"))).toBe(true);

    expect(harness.pins.length).toBe(1);
    const inserted = harness.inserts.find((v) => v.cardMessageId != null);
    expect(inserted).toBeDefined();
    expect(inserted!.cardMessageId).toBe("pub-msg-1");
    expect(inserted!.isDirty).toBe(false);

    const last = interaction.editReplyCalls.at(-1)!;
    expect(last.flags).toBe(64);
    expect(String(last.content ?? "")).toContain("WGN-AB12");
    expect(String(last.content ?? "")).not.toBe("Market creation submitted.");
  });

  test("SOCIAL success posts the same live card", async () => {
    const harness = makeDiscordHarness({
      result: socialResult(),
      selectSequence: cardBuildSelects(),
    });
    const interaction = makeDiscordInteraction({ channel: harness.channel });
    await harness.handlers.handleCommand(interaction as never);

    expect(harness.sends.length).toBe(1);
    expect(harness.inserts.some((v) => v.cardMessageId === "pub-msg-1")).toBe(true);
    expect(lastDiscordText(interaction)).toContain("SOCIAL market");
    expect(interaction.editReplyCalls.at(-1)!.flags).toBe(64);
  });

  test("pin error is swallowed; card + persistence still succeed", async () => {
    const harness = makeDiscordHarness({
      result: pricePythResult(),
      selectSequence: cardBuildSelects(),
    });
    harness.setPinHook(async () => {
      throw new Error("Missing Permissions");
    });
    const interaction = makeDiscordInteraction({ channel: harness.channel });
    await harness.handlers.handleCommand(interaction as never);

    expect(harness.sends.length).toBe(1);
    expect(harness.inserts.some((v) => v.cardMessageId === "pub-msg-1")).toBe(true);
    expect(interaction.editReplyCalls.at(-1)!.flags).toBe(64);
  });

  test("dedup-existing links the existing card without double-posting", async () => {
    const harness = makeDiscordHarness({
      result: pricePythResult({ existing: true }),
      selectSequence: [[{ cardMessageId: "existing-card" }]],
    });
    const interaction = makeDiscordInteraction({ channel: harness.channel });
    await harness.handlers.handleCommand(interaction as never);

    expect(harness.sends).toEqual([]);
    expect(harness.inserts).toEqual([]);
    const text = lastDiscordText(interaction);
    expect(text).toContain("WGN-AB12");
    expect(text).toMatch(/already exists/i);
  });

  test("channel.send failure keeps an ephemeral confirmation (no card id)", async () => {
    const harness = makeDiscordHarness({
      result: pricePythResult(),
      selectSequence: cardBuildSelects(),
      sendImpl: async () => {
        throw new Error("Missing Access");
      },
    });
    const interaction = makeDiscordInteraction({ channel: harness.channel });
    await harness.handlers.handleCommand(interaction as never);

    expect(harness.inserts).toEqual([]);
    const last = interaction.editReplyCalls.at(-1)!;
    expect(last.flags).toBe(64);
    expect(String(last.content ?? "")).toContain("WGN-AB12");
  });
});

// ---------------------------------------------------------------------------
// Card-only syndication upsert preserves Co-Host accounting
// ---------------------------------------------------------------------------

describe("Phase 11 — card-only syndication upsert", () => {
  test("conflict update touches only card fields, never Co-Host/LP/admin-fee", async () => {
    const { db, inserts, conflicts } = makeDb();
    await persistCardMessage({
      db,
      platform: "TELEGRAM",
      marketPda: MARKET_PDA,
      chatId: String(CHAT_ID),
      messageId: "1000",
      renderedBps: 5_000,
      chatTitle: "Traders",
      nowMs: 1_900_000_000_000,
    });

    expect(inserts.length).toBe(1);
    expect(inserts[0]!.cardMessageId).toBe("1000");
    // Insert relies on schema defaults for Co-Host accounting fields.
    expect("joinTier" in inserts[0]!).toBe(false);
    expect("adminFeeUnlocked" in inserts[0]!).toBe(false);
    expect("lpDepositedUsdcE6" in inserts[0]!).toBe(false);

    expect(conflicts.length).toBe(1);
    const conflict = conflicts[0]!;
    const set = conflict.set as Record<string, unknown>;
    expect(set.cardMessageId).toBe("1000");
    expect(set.isDirty).toBe(false);
    expect(set.lastRenderedBps).toBe(5_000);
    // The regression guard: never reset Co-Host state on the conflict update.
    expect("joinTier" in set).toBe(false);
    expect("adminFeeUnlocked" in set).toBe(false);
    expect("lpDepositedUsdcE6" in set).toBe(false);

    // Unique target is (marketPda, platform, chatId).
    const target = conflict.target as unknown[];
    expect(target).toEqual([
      groupSyndications.marketPda,
      groupSyndications.platform,
      groupSyndications.chatId,
    ]);
  });

  test("missing db is a silent no-op", async () => {
    await expect(
      persistCardMessage({
        db: undefined,
        platform: "DISCORD",
        marketPda: MARKET_PDA,
        chatId: DISCORD_CHANNEL,
        messageId: "x",
      }),
    ).resolves.toBeUndefined();
  });
});
