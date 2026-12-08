/**
 * Phase 13 — DM LP-withdraw fail-safe button/callback (Telegram + Discord).
 *
 * Strictly offline: fake DB, injected withdraw service, no bots/network.
 * Proves:
 *   - DM `/portfolio` exposes `c:<CODE>:LP` (≤64 B Telegram / ≤100 chars
 *     Discord) only for resolved markets with non-withdrawn lp_positions;
 *   - claim + LP buttons coexist;
 *   - group/non-DM exposes no LP button and forged taps are refused;
 *   - the exact result copy + Solscan receipt.
 */
import { describe, expect, test } from "bun:test";

import { loadConfig } from "../src/config";
import { lpPositions, markets, trades, users } from "../src/db/schema";
import {
  createTelegramBot,
  type TelegramBotDeps,
} from "../src/bots/telegram";
import { createDiscordBot, type DiscordBotDeps } from "../src/bots/discord";
import {
  solscanTxUrl,
  type WithdrawLpResult,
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
const LP_SIG = "SigLp11111111111111111111111111111111111111111";
const SOLSCAN = solscanTxUrl(LP_SIG);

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

function makeBotsDb(options: {
  user?: Record<string, unknown> | null;
  tradeRows?: unknown[];
  marketRows?: unknown[];
  lpRows?: unknown[];
}) {
  const db: Record<string, unknown> = {};
  db.select = () => {
    let rows: unknown[] = [];
    const builder: Record<string, unknown> = {};
    builder.from = (table: unknown) => {
      if (table === users) rows = options.user ? [options.user] : [];
      else if (table === trades) rows = options.tradeRows ?? [];
      else if (table === markets) rows = options.marketRows ?? [];
      else if (table === lpPositions) rows = options.lpRows ?? [];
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
  db.selectDistinct = () => (db.select as () => unknown)();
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

function lpRow() {
  return { marketPda: MARKET_PDA, shortCode: SHORT_CODE, status: "RESOLVED" };
}

function withdrawnResult(): WithdrawLpResult {
  return {
    status: "WITHDRAWN",
    amountUsdcE6: 5_000_000n,
    signature: LP_SIG,
    solscanUrl: SOLSCAN,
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

function makeTelegram(options: {
  withdrawLiquidity?: TelegramBotDeps["withdrawLiquidity"];
  tradeRows?: unknown[];
  lpRows?: unknown[];
}): TelegramHarness {
  const calls: ApiCall[] = [];
  const deps: TelegramBotDeps = {
    mode: "polling",
    now: () => 1_900_000_000_000,
    db: makeBotsDb({
      user: USER_ROW,
      tradeRows: options.tradeRows ?? [],
      marketRows: [resolvedMarketRow()],
      lpRows: options.lpRows ?? [lpRow()],
    }),
    withdrawLiquidity: options.withdrawLiquidity,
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

function makeInteraction(
  overrides: Record<string, unknown> = {},
): FakeInteraction {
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
  return Object.assign(interaction, overrides);
}

function makeOptions() {
  return {
    getString: () => null,
    getBoolean: () => null,
    getInteger: () => null,
  };
}

function fakeDiscordClient() {
  return {
    on: () => {},
    login: async () => undefined,
    destroy: async () => undefined,
    channels: { cache: new Map() },
    isReady: () => true,
  };
}

function makeDiscord(options: {
  withdrawLiquidity?: DiscordBotDeps["withdrawLiquidity"];
  tradeRows?: unknown[];
  lpRows?: unknown[];
}) {
  const deps: DiscordBotDeps = {
    config: botConfig(),
    db: makeBotsDb({
      user: USER_ROW,
      tradeRows: options.tradeRows ?? [],
      marketRows: [resolvedMarketRow()],
      lpRows: options.lpRows ?? [lpRow()],
    }),
    client: fakeDiscordClient() as unknown as DiscordBotDeps["client"],
    now: () => 1_900_000_000_000,
    autoLogin: false,
    claimWinnings: async () => ({
      status: "NOTHING_TO_CLAIM" as const,
      reason: "NO_WINNING_BALANCE" as const,
    }),
    withdrawLiquidity: options.withdrawLiquidity,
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

// ---------------------------------------------------------------------------
// Telegram
// ---------------------------------------------------------------------------

describe("phase 13 — Telegram DM LP withdraw", () => {
  test("DM /portfolio exposes c:<code>:LP (≤64) and taps the service", async () => {
    const calls: Array<{ userId: string; shortCode?: string; source: string }> =
      [];
    const harness = makeTelegram({
      withdrawLiquidity: async (request) => {
        calls.push({
          userId: request.userId,
          shortCode: request.shortCode,
          source: request.source,
        });
        return withdrawnResult();
      },
    });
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
    expect(data).toContain(`c:${SHORT_CODE}:LP`);
    expect(Buffer.byteLength(`c:${SHORT_CODE}:LP`, "utf8")).toBeLessThanOrEqual(64);

    await harness.bot.handleUpdate(callbackUpdate(`c:${SHORT_CODE}:LP`));
    expect(calls).toEqual([
      { userId: USER_ROW.id, shortCode: SHORT_CODE, source: "manual" },
    ]);
    expect(lastTelegramText(harness.calls)).toContain(
      `💧 Withdrew LP from ${SHORT_CODE} — $5.00 USDC returned`,
    );
    expect(lastTelegramText(harness.calls)).toContain(SOLSCAN);
  });

  test("claim and LP buttons coexist for a resolved traded market", async () => {
    const harness = makeTelegram({
      withdrawLiquidity: async () => withdrawnResult(),
      tradeRows: [
        { marketPda: MARKET_PDA, action: "BUY_YES", shares: 1_000_000n },
      ],
    });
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
    expect(data).toContain(`c:${SHORT_CODE}:LP`);
    expect(data).toContain(`c:${SHORT_CODE}:USDC`);
  });

  test("group /portfolio never exposes the LP callback; forged group taps refused", async () => {
    let calls = 0;
    const harness = makeTelegram({
      withdrawLiquidity: async () => {
        calls += 1;
        return withdrawnResult();
      },
    });
    await harness.bot.init();
    await harness.bot.handleUpdate(groupMessageUpdate("/portfolio"));
    const data = telegramCallbackData(
      [...harness.calls].reverse().find((entry) => entry.method === "sendMessage"),
    );
    expect(data).not.toContain(`c:${SHORT_CODE}:LP`);

    await harness.bot.handleUpdate(
      callbackUpdate(`c:${SHORT_CODE}:LP`, 700, "group"),
    );
    expect(calls).toBe(0);
  });

  test("NOTHING_TO_WITHDRAW uses the exact copy", async () => {
    const harness = makeTelegram({
      withdrawLiquidity: async () => ({
        status: "NOTHING_TO_WITHDRAW",
        reason: "ALREADY_SETTLED",
      }),
    });
    await harness.bot.init();
    await harness.bot.handleUpdate(callbackUpdate(`c:${SHORT_CODE}:LP`));
    expect(lastTelegramText(harness.calls)).toBe(
      `No LP liquidity to withdraw for ${SHORT_CODE} — it was already withdrawn or never deposited.`,
    );
  });
});

// ---------------------------------------------------------------------------
// Discord
// ---------------------------------------------------------------------------

describe("phase 13 — Discord DM LP withdraw", () => {
  test("DM /portfolio exposes c:<code>:LP (≤100) and taps the service", async () => {
    const calls: Array<{ userId: string; shortCode?: string; source: string }> =
      [];
    const handlers = makeDiscord({
      withdrawLiquidity: async (request) => {
        calls.push({
          userId: request.userId,
          shortCode: request.shortCode,
          source: request.source,
        });
        return withdrawnResult();
      },
    });

    const portfolio = makeInteraction({
      commandName: "portfolio",
      channel: { id: "dm-1", type: 1 },
      options: makeOptions(),
    });
    await handlers.handleCommand(portfolio as never);
    const ids = extractCustomIds(lastDiscordComponents(portfolio));
    expect(ids).toContain(`c:${SHORT_CODE}:LP`);
    expect(`c:${SHORT_CODE}:LP`.length).toBeLessThanOrEqual(100);

    const tap = makeInteraction({
      customId: `c:${SHORT_CODE}:LP`,
      channel: { id: "dm-1", type: 1 },
    });
    await handlers.handleButton(tap as never);

    expect(calls).toEqual([
      { userId: USER_ROW.id, shortCode: SHORT_CODE, source: "manual" },
    ]);
    expect(lastDiscordText(tap)).toContain(
      `💧 Withdrew LP from ${SHORT_CODE} — $5.00 USDC returned`,
    );
    expect(lastDiscordText(tap)).toContain(SOLSCAN);
  });

  test("group /portfolio has no LP button; forged group taps are refused", async () => {
    let calls = 0;
    const handlers = makeDiscord({
      withdrawLiquidity: async () => {
        calls += 1;
        return withdrawnResult();
      },
    });

    const groupPortfolio = makeInteraction({
      commandName: "portfolio",
      channel: { id: "guild-1", type: 0 },
      options: makeOptions(),
    });
    await handlers.handleCommand(groupPortfolio as never);
    expect(extractCustomIds(lastDiscordComponents(groupPortfolio))).not.toContain(
      `c:${SHORT_CODE}:LP`,
    );

    const groupTap = makeInteraction({
      customId: `c:${SHORT_CODE}:LP`,
      channel: { id: "guild-1", type: 0 },
    });
    await handlers.handleButton(groupTap as never);
    expect(calls).toBe(0);
  });

  test("claim and LP buttons coexist for a resolved traded market", async () => {
    const handlers = makeDiscord({
      withdrawLiquidity: async () => withdrawnResult(),
      tradeRows: [
        { marketPda: MARKET_PDA, action: "BUY_YES", shares: 1_000_000n },
      ],
    });
    const portfolio = makeInteraction({
      commandName: "portfolio",
      channel: { id: "dm-1", type: 1 },
      options: makeOptions(),
    });
    await handlers.handleCommand(portfolio as never);
    const ids = extractCustomIds(lastDiscordComponents(portfolio));
    expect(ids).toContain(`c:${SHORT_CODE}:LP`);
    expect(ids).toContain(`c:${SHORT_CODE}:USDC`);
  });
});
