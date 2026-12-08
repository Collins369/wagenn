/**
 * Phase 9 — DM `/portfolio` fail-safe claim on Telegram and Discord.
 *
 * Re-asserts:
 *   - DM-only claim button for RESOLVED markets using `c:<code>:USDC`
 *     (≤64 bytes Telegram / ≤100 chars Discord); group/non-DM exposes none.
 *   - Ownership is server-derived from the caller's platform id.
 *   - NOTHING_TO_CLAIM exact copy with zero service transactions.
 *   - CLAIMED receipt with Solscan link.
 *   - Fail-safe recovery after an earlier auto-claim failure (RPC_ERROR → retry).
 *
 * Strictly offline: fake DB, injected `claimWinnings`, no bots/network.
 */
import { describe, expect, test } from "bun:test";

import { loadConfig } from "../src/config";
import { markets, trades, users } from "../src/db/schema";
import {
  createTelegramBot,
  type TelegramBotDeps,
} from "../src/bots/telegram";
import {
  createDiscordBot,
  type DiscordBotDeps,
} from "../src/bots/discord";
import type {
  ClaimWinningsFn,
  ClaimWinningsResult,
} from "../src/core/autoClaim";

const MINIMAL_ENV = {
  DATABASE_URL: "postgresql://user:pass@localhost:5432/wagenn",
  HELIUS_RPC_URL: "https://mainnet.helius-rpc.com/?api_key=test-key",
  HELIUS_WS_URL: "wss://mainnet.helius-rpc.com/?api_key=test-key",
  TG_BOT_TOKEN: "123456:TEST-TOKEN-NOT-REAL",
  TG_WEBHOOK_SECRET: "test-webhook-secret",
  PUBLIC_BASE_URL: "https://example.test",
} as const;

function botConfig() {
  return loadConfig({ ...MINIMAL_ENV });
}

const MARKET_PDA = "So11111111111111111111111111111111111111112";
const SHORT_CODE = "WGN-AB12";
const SOLSCAN = "https://solscan.io/tx/SigClaim1111111111111111111111111111111111111111";

const USER_ROW = {
  id: "user-1",
  tgId: 700n,
  discordId: 700n,
  walletPubkey: "WalletPubkey11111111111111111111111111111111",
  encSecretKeyB64: "x",
  encIvB64: "y",
  encAuthTagB64: "z",
  maxTxUsdcE6: 25_000_000n,
  defaultAsset: "USDC" as const,
};

// ---------------------------------------------------------------------------
// Table-aware fake DB (users / trades / markets)
// ---------------------------------------------------------------------------

function makeBotsDb(options: {
  user?: Record<string, unknown> | null;
  tradeRows?: unknown[];
  marketRows?: unknown[];
}) {
  const db: Record<string, unknown> = {};
  db.select = () => {
    let rows: unknown[] = [];
    const builder: Record<string, unknown> = {};
    builder.from = (table: unknown) => {
      if (table === users) rows = options.user ? [options.user] : [];
      else if (table === trades) rows = options.tradeRows ?? [];
      else if (table === markets) rows = options.marketRows ?? [];
      else rows = [];
      return builder;
    };
    builder.where = () => builder;
    builder.orderBy = () => builder;
    builder.limit = () => builder;
    builder.innerJoin = () => builder;
    builder.then = (
      onFulfilled?: (value: unknown) => unknown,
      onRejected?: (reason: unknown) => unknown,
    ) => Promise.resolve(rows).then(onFulfilled, onRejected);
    return builder;
  };
  db.update = () => {
    const builder: Record<string, unknown> = {};
    builder.set = () => builder;
    builder.where = () => builder;
    builder.returning = () => Promise.resolve([]);
    builder.then = (
      onFulfilled?: (value: unknown) => unknown,
      onRejected?: (reason: unknown) => unknown,
    ) => Promise.resolve([]).then(onFulfilled, onRejected);
    return builder;
  };
  db.transaction = async (fn: (tx: unknown) => unknown) => fn(db);
  db.execute = async () => [];
  return db as never;
}

function resolvedMarketRow() {
  return {
    marketPda: MARKET_PDA,
    shortCode: SHORT_CODE,
    status: "RESOLVED",
    winningSide: "YES",
  };
}

// ---------------------------------------------------------------------------
// Telegram harness
// ---------------------------------------------------------------------------

interface ApiCall {
  method: string;
  payload: Record<string, unknown>;
}

function cannedResult(method: string, payload: Record<string, unknown>): unknown {
  switch (method) {
    case "getMe":
      return {
        id: 1,
        is_bot: true,
        first_name: "Wagenn",
        username: "wagenn_bot",
        can_join_groups: true,
        can_read_all_group_messages: false,
        supports_inline_queries: false,
      };
    case "sendMessage":
      return {
        message_id: 1_000,
        date: 1_900_000_000,
        chat: { id: payload.chat_id, type: "private" },
        text: payload.text,
      };
    case "getUpdates":
      return [];
    default:
      return true;
  }
}

interface TelegramHarness {
  bot: {
    init: () => Promise<unknown>;
    handleUpdate: (update: unknown) => Promise<unknown>;
  };
  calls: ApiCall[];
}

function makeTelegram(claimWinnings: ClaimWinningsFn): TelegramHarness {
  const calls: ApiCall[] = [];
  const deps: TelegramBotDeps = {
    mode: "polling",
    now: () => 1_900_000_000_000,
    db: makeBotsDb({
      user: USER_ROW,
      tradeRows: [
        { marketPda: MARKET_PDA, action: "BUY_YES", shares: 1_000_000n },
      ],
      marketRows: [resolvedMarketRow()],
    }),
    claimWinnings,
  };
  const created = createTelegramBot(botConfig(), deps);
  const bot = created.bot as unknown as TelegramHarness["bot"];
  (
    bot as unknown as { api: { config: { use: (fn: unknown) => void } } }
  ).api.config.use(
    async (
      _prev: unknown,
      method: string,
      payload: Record<string, unknown>,
    ) => {
      calls.push({ method, payload });
      return { ok: true, result: cannedResult(method, payload) };
    },
  );
  return { bot, calls };
}

function privateMessageUpdate(text: string, fromId = 700) {
  return {
    update_id: 1,
    message: {
      message_id: 10,
      date: 1_900_000_000,
      chat: { id: fromId, type: "private" },
      from: { id: fromId, is_bot: false, first_name: "User" },
      text,
    },
  };
}

function groupMessageUpdate(text: string, fromId = 700) {
  return {
    update_id: 1,
    message: {
      message_id: 10,
      date: 1_900_000_000,
      chat: { id: -1_000, type: "group" },
      from: { id: fromId, is_bot: false, first_name: "User" },
      text,
    },
  };
}

function callbackUpdate(data: string, fromId = 700, chatType = "private") {
  return {
    update_id: 3,
    callback_query: {
      id: "cb-1",
      from: { id: fromId, is_bot: false, first_name: "User" },
      chat_instance: "ci",
      data,
      message: {
        message_id: 12,
        date: 1_900_000_000,
        chat: {
          id: chatType === "private" ? fromId : -1_000,
          type: chatType,
        },
      },
    },
  };
}

function telegramCallbackData(call: ApiCall | undefined): string[] {
  const markup = call?.payload.reply_markup as
    | { inline_keyboard?: Array<Array<{ callback_data?: string }>> }
    | undefined;
  if (!markup?.inline_keyboard) return [];
  const out: string[] = [];
  for (const row of markup.inline_keyboard) {
    for (const button of row) {
      if (typeof button.callback_data === "string") out.push(button.callback_data);
    }
  }
  return out;
}

function lastTelegramText(calls: ApiCall[], method = "sendMessage"): string {
  const call = [...calls].reverse().find((entry) => entry.method === method);
  return String(call?.payload.text ?? "");
}

// ---------------------------------------------------------------------------
// Discord harness
// ---------------------------------------------------------------------------

interface FakeInteraction {
  user: { id: string; username?: string };
  channelId?: string;
  channel?: { id: string; type?: number };
  deferred?: boolean;
  replied?: boolean;
  commandName?: string;
  options?: {
    getString(name: string): string | null;
    getBoolean(name: string): boolean | null;
    getInteger(name: string): number | null;
  };
  customId?: string;
  replyCalls: Array<Record<string, unknown> | undefined>;
  editReplyCalls: Array<Record<string, unknown> | undefined>;
  deferReply(opts?: Record<string, unknown>): Promise<unknown>;
  editReply(opts?: Record<string, unknown>): Promise<unknown>;
  reply(opts?: Record<string, unknown>): Promise<unknown>;
  followUp?(opts?: Record<string, unknown>): Promise<unknown>;
  deleteReply?(): Promise<unknown>;
  showModal(modal: unknown): Promise<unknown>;
  update(opts?: Record<string, unknown>): Promise<unknown>;
}

let interactionSeq = 0;

function makeInteraction(
  overrides: Record<string, unknown> = {},
): FakeInteraction {
  interactionSeq += 1;
  const interaction: FakeInteraction = {
    user: { id: "700", username: "alice" },
    channelId: "chan-1",
    channel: { id: "chan-1", type: 0 },
    replyCalls: [],
    editReplyCalls: [],
    async deferReply() {
      this.deferred = true;
      return {};
    },
    async editReply(opts?: Record<string, unknown>) {
      this.editReplyCalls.push(opts);
      this.replied = true;
      return {};
    },
    async reply(opts?: Record<string, unknown>) {
      this.replyCalls.push(opts);
      this.replied = true;
      return {};
    },
    async showModal() {
      return {};
    },
    async update() {
      return {};
    },
  };
  void interactionSeq;
  return Object.assign(interaction, overrides);
}

function makeOptions() {
  return {
    getString: () => null,
    getBoolean: () => null,
    getInteger: () => null,
  };
}

function fakeClient() {
  return {
    on: () => {},
    login: async () => undefined,
    destroy: async () => undefined,
    channels: { cache: new Map() },
    isReady: () => true,
  };
}

function makeDiscord(claimWinnings: ClaimWinningsFn) {
  const deps: DiscordBotDeps = {
    config: botConfig(),
    db: makeBotsDb({
      user: USER_ROW,
      tradeRows: [
        { marketPda: MARKET_PDA, action: "BUY_YES", shares: 1_000_000n },
      ],
      marketRows: [resolvedMarketRow()],
    }),
    client: fakeClient() as unknown as DiscordBotDeps["client"],
    now: () => 1_900_000_000_000,
    autoLogin: false,
    claimWinnings,
  };
  return createDiscordBot(deps).handlers;
}

function extractCustomIds(components: unknown[] | undefined): string[] {
  if (!components) return [];
  const ids: string[] = [];
  for (const row of components) {
    const rowComponents = (row as { components?: unknown[] }).components ?? [];
    for (const component of rowComponents) {
      const id = (component as { data?: { custom_id?: unknown } }).data
        ?.custom_id;
      if (typeof id === "string") ids.push(id);
    }
  }
  return ids;
}

function lastDiscordText(interaction: FakeInteraction): string {
  const call = [...interaction.editReplyCalls, ...interaction.replyCalls].at(-1);
  return String(call?.content ?? "");
}

function lastDiscordComponents(
  interaction: FakeInteraction,
): unknown[] | undefined {
  const call = [...interaction.editReplyCalls, ...interaction.replyCalls].at(-1);
  return call?.components as unknown[] | undefined;
}

function claimedResult(): ClaimWinningsResult {
  return {
    status: "CLAIMED",
    amountUsdcE6: 5_000_000n,
    signature: "SigClaim1111111111111111111111111111111111111111",
    solscanUrl: SOLSCAN,
  };
}

// ---------------------------------------------------------------------------
// Telegram
// ---------------------------------------------------------------------------

describe("phase 9 — Telegram DM claim button", () => {
  test("DM /portfolio exposes c:<code>:USDC (≤64 bytes) and taps the service", async () => {
    const calls: Array<{ userId: string; shortCode?: string; source: string }> =
      [];
    const claimWinnings: ClaimWinningsFn = async (request) => {
      calls.push({
        userId: request.userId,
        shortCode: request.shortCode,
        source: request.source,
      });
      return claimedResult();
    };
    const harness = makeTelegram(claimWinnings);
    await harness.bot.init();
    await harness.bot.handleUpdate(privateMessageUpdate("/portfolio"));

    const portfolio = [...harness.calls]
      .reverse()
      .find(
        (entry) =>
          entry.method === "sendMessage" &&
          String(entry.payload.text ?? "").includes("Positions"),
      );
    const data = telegramCallbackData(portfolio);
    expect(data).toContain(`c:${SHORT_CODE}:USDC`);
    expect(Buffer.byteLength(`c:${SHORT_CODE}:USDC`, "utf8")).toBeLessThanOrEqual(
      64,
    );
    // The resolved market shows a single clean claim action.
    const markup = portfolio?.payload.reply_markup as
      | { inline_keyboard?: Array<Array<{ text?: string }>> }
      | undefined;
    const labels = (markup?.inline_keyboard ?? []).flat().map((b) => b.text);
    expect(labels).toContain(`🏆 Claim ${SHORT_CODE}`);

    await harness.bot.handleUpdate(callbackUpdate(`c:${SHORT_CODE}:USDC`));
    // Server-derived identity (USER_ROW.id), never the callback payload.
    expect(calls).toEqual([
      { userId: USER_ROW.id, shortCode: SHORT_CODE, source: "manual" },
    ]);
    expect(lastTelegramText(harness.calls)).toContain(
      "🏆 Claimed $5.00 USDC from WGN-AB12",
    );
    expect(lastTelegramText(harness.calls)).toContain(SOLSCAN);
  });

  test("NOTHING_TO_CLAIM uses the exact copy and makes no transaction", async () => {
    let calls = 0;
    const claimWinnings: ClaimWinningsFn = async () => {
      calls += 1;
      return { status: "NOTHING_TO_CLAIM", reason: "NO_WINNING_BALANCE" };
    };
    const harness = makeTelegram(claimWinnings);
    await harness.bot.init();
    await harness.bot.handleUpdate(callbackUpdate(`c:${SHORT_CODE}:USDC`));

    expect(calls).toBe(1);
    expect(lastTelegramText(harness.calls)).toBe(
      `No winnings to claim for ${SHORT_CODE} — either your payout was already auto-credited to your wallet or you hold no winning shares.`,
    );
  });

  test("group /portfolio exposes no claim callback and group taps are refused", async () => {
    let calls = 0;
    const claimWinnings: ClaimWinningsFn = async () => {
      calls += 1;
      return claimedResult();
    };
    const harness = makeTelegram(claimWinnings);
    await harness.bot.init();
    await harness.bot.handleUpdate(groupMessageUpdate("/portfolio"));
    const data = telegramCallbackData(
      [...harness.calls]
        .reverse()
        .find((entry) => entry.method === "sendMessage"),
    );
    expect(data).not.toContain(`c:${SHORT_CODE}:USDC`);

    await harness.bot.handleUpdate(
      callbackUpdate(`c:${SHORT_CODE}:USDC`, 700, "group"),
    );
    expect(calls).toBe(0);
  });

  test("fail-safe recovery: RPC_ERROR then a successful retry", async () => {
    let calls = 0;
    const claimWinnings: ClaimWinningsFn = async () => {
      calls += 1;
      if (calls === 1) return { status: "RPC_ERROR" };
      return claimedResult();
    };
    const harness = makeTelegram(claimWinnings);
    await harness.bot.init();

    await harness.bot.handleUpdate(callbackUpdate(`c:${SHORT_CODE}:USDC`));
    expect(lastTelegramText(harness.calls)).toContain("Please try again");

    await harness.bot.handleUpdate(callbackUpdate(`c:${SHORT_CODE}:USDC`));
    expect(calls).toBe(2);
    expect(lastTelegramText(harness.calls)).toContain(
      "🏆 Claimed $5.00 USDC from WGN-AB12",
    );
  });
});

// ---------------------------------------------------------------------------
// Discord
// ---------------------------------------------------------------------------

describe("phase 9 — Discord DM claim button", () => {
  test("DM /portfolio exposes c:<code>:USDC (≤100 chars) and taps the service", async () => {
    const calls: Array<{ userId: string; shortCode?: string; source: string }> =
      [];
    const claimWinnings: ClaimWinningsFn = async (request) => {
      calls.push({
        userId: request.userId,
        shortCode: request.shortCode,
        source: request.source,
      });
      return claimedResult();
    };
    const handlers = makeDiscord(claimWinnings);

    const portfolio = makeInteraction({
      commandName: "portfolio",
      channel: { id: "dm-1", type: 1 },
      options: makeOptions(),
    });
    await handlers.handleCommand(portfolio as never);
    const ids = extractCustomIds(lastDiscordComponents(portfolio));
    expect(ids).toContain(`c:${SHORT_CODE}:USDC`);
    expect(`c:${SHORT_CODE}:USDC`.length).toBeLessThanOrEqual(100);

    const tap = makeInteraction({
      customId: `c:${SHORT_CODE}:USDC`,
      channel: { id: "dm-1", type: 1 },
    });
    await handlers.handleButton(tap as never);

    expect(calls).toEqual([
      { userId: USER_ROW.id, shortCode: SHORT_CODE, source: "manual" },
    ]);
    expect(lastDiscordText(tap)).toContain(
      "🏆 Claimed $5.00 USDC from WGN-AB12",
    );
    expect(lastDiscordText(tap)).toContain(SOLSCAN);
  });

  test("NOTHING_TO_CLAIM exact copy; group has no button and taps are refused", async () => {
    let calls = 0;
    const claimWinnings: ClaimWinningsFn = async () => {
      calls += 1;
      return { status: "NOTHING_TO_CLAIM", reason: "NO_WINNING_BALANCE" };
    };
    const handlers = makeDiscord(claimWinnings);

    const groupPortfolio = makeInteraction({
      commandName: "portfolio",
      channel: { id: "guild-1", type: 0 },
      options: makeOptions(),
    });
    await handlers.handleCommand(groupPortfolio as never);
    expect(
      extractCustomIds(lastDiscordComponents(groupPortfolio)),
    ).not.toContain(`c:${SHORT_CODE}:USDC`);

    const groupTap = makeInteraction({
      customId: `c:${SHORT_CODE}:USDC`,
      channel: { id: "guild-1", type: 0 },
    });
    await handlers.handleButton(groupTap as never);
    expect(calls).toBe(0);

    const dmTap = makeInteraction({
      customId: `c:${SHORT_CODE}:USDC`,
      channel: { id: "dm-1", type: 1 },
    });
    await handlers.handleButton(dmTap as never);
    expect(calls).toBe(1);
    expect(lastDiscordText(dmTap)).toBe(
      `No winnings to claim for ${SHORT_CODE} — either your payout was already auto-credited to your wallet or you hold no winning shares.`,
    );
  });

  test("fail-safe recovery: RPC_ERROR then a successful retry", async () => {
    let calls = 0;
    const claimWinnings: ClaimWinningsFn = async () => {
      calls += 1;
      if (calls === 1) return { status: "RPC_ERROR" };
      return claimedResult();
    };
    const handlers = makeDiscord(claimWinnings);

    const first = makeInteraction({
      customId: `c:${SHORT_CODE}:USDC`,
      channel: { id: "dm-1", type: 1 },
    });
    await handlers.handleButton(first as never);
    expect(lastDiscordText(first)).toContain("Please try again");

    const second = makeInteraction({
      customId: `c:${SHORT_CODE}:USDC`,
      channel: { id: "dm-1", type: 1 },
    });
    await handlers.handleButton(second as never);
    expect(calls).toBe(2);
    expect(lastDiscordText(second)).toContain(
      "🏆 Claimed $5.00 USDC from WGN-AB12",
    );
  });
});
