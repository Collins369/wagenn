/**
 * Phase 13 — create card shows the seeded pool and surfaces seed failures.
 *
 * Strictly offline: fake DB, fake grammY/Discord transports, injected clock.
 * Proves:
 *   - a seeded create posts/pins the card with the funded pool after hydrate;
 *   - the confirmation carries `💧 Pool seeded with $X.XX USDC.`;
 *   - a seed failure still posts the card and adds the `/join ... cohost` hint.
 */
import { describe, expect, test } from "bun:test";

import { loadConfig } from "../src/config";
import {
  createTelegramBot,
  type TelegramBotDeps,
} from "../src/bots/telegram";
import { createDiscordBot, type DiscordBotDeps } from "../src/bots/discord";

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

function priceResult(seed: Record<string, unknown> | undefined) {
  return {
    ok: true,
    existing: false,
    marketPda: MARKET_PDA,
    shortCode: SHORT_CODE,
    signature: "Sig111",
    feedId: "0xfeed",
    asset: "XRP",
    operator: "ABOVE",
    strikePriceE6: 500_000n,
    expiryTs: BigInt(1_900_000_000),
    question: "Will XRP be above $0.5?",
    ...(seed ? { seed } : {}),
  };
}

function marketLookup(poolUsdcE6: bigint) {
  return {
    marketPda: MARKET_PDA,
    shortCode: SHORT_CODE,
    question: "Will XRP be above $0.5?",
    poolUsdcE6,
    status: "FUNDING",
    volumeUsdcE6: 0n,
    uniqueTraders: 0,
    expiryTs: BigInt(1_900_000_000),
    winningSide: null,
    resolver: { kind: "AUTO" as const },
    chatCount: 1,
  };
}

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

function cardBuildSelects(): unknown[][] {
  return [[], [{ username: "alice", tgId: 700n }], [{ count: 1 }], []];
}

interface ApiCall {
  method: string;
  payload: Record<string, unknown>;
}

function makeTgHarness(options: {
  result: Record<string, unknown>;
  poolUsdcE6: bigint;
}): {
  bot: { init: () => Promise<unknown>; handleUpdate: (u: unknown) => Promise<unknown> };
  calls: ApiCall[];
} {
  const calls: ApiCall[] = [];
  const { db } = makeDb(cardBuildSelects());
  const deps: TelegramBotDeps = {
    mode: "polling",
    now: () => 1_900_000_000_000,
    db,
    operatorUserIds: [700],
    loadMarketByCode: async () => marketLookup(options.poolUsdcE6),
    authorityOps: { createMarket: async () => options.result },
    refreshMarketState: async () => null,
    hydrateMarket: async () => null,
  };
  const created = createTelegramBot(loadConfig(MINIMAL_ENV), deps);
  const bot = created.bot as unknown as {
    init: () => Promise<unknown>;
    handleUpdate: (u: unknown) => Promise<unknown>;
  };
  (
    bot as unknown as { api: { config: { use: (fn: unknown) => void } } }
  ).api.config.use(
    async (
      _prev: unknown,
      method: string,
      payload: Record<string, unknown>,
    ) => {
      calls.push({ method, payload });
      if (method === "getMe") {
        return {
          ok: true,
          result: {
            id: 1,
            is_bot: true,
            first_name: "Wagenn",
            username: "wagenn_bot",
            can_join_groups: true,
            can_read_all_group_messages: false,
            supports_inline_queries: false,
          },
        };
      }
      if (method === "sendMessage") {
        return {
          ok: true,
          result: {
            message_id: 1_000,
            date: 1_900_000_000,
            chat: { id: payload.chat_id, type: "supergroup" },
            text: payload.text,
          },
        };
      }
      return { ok: true, result: true };
    },
  );
  return { bot, calls };
}

function groupCreateUpdate() {
  return {
    update_id: 2,
    message: {
      message_id: 11,
      date: 1_900_000_000,
      chat: { id: CHAT_ID, type: "supergroup", title: "Traders" },
      from: { id: 700, is_bot: false, first_name: "Operator" },
      text: "/create $5 XRP above 0.5 in 15m",
    },
  };
}

function cardSends(calls: ApiCall[]): ApiCall[] {
  return calls.filter(
    (c) =>
      c.method === "sendMessage" &&
      c.payload.chat_id === CHAT_ID &&
      !c.payload.ephemeral_message_parameters &&
      c.payload.reply_markup != null,
  );
}

function ephemeralText(calls: ApiCall[]): string {
  return calls
    .filter(
      (c) => c.method === "sendMessage" && c.payload.ephemeral_message_parameters,
    )
    .map((c) => String(c.payload.text ?? ""))
    .join("\n");
}

describe("phase 13 — Telegram seeded create card", () => {
  test("funded pool renders on the card; confirmation says pool seeded", async () => {
    const harness = makeTgHarness({
      result: priceResult({
        executed: true,
        amountUsdcE6: 5_000_000n,
        signature: "sig-seed",
      }),
      poolUsdcE6: 5_000_000n,
    });
    await harness.bot.init();
    await harness.bot.handleUpdate(groupCreateUpdate());

    const cards = cardSends(harness.calls);
    expect(cards).toHaveLength(1);
    expect(String(cards[0]!.payload.text ?? "")).toContain("$5.00");
    expect(harness.calls.some((c) => c.method === "pinChatMessage")).toBe(true);
    expect(ephemeralText(harness.calls)).toContain(
      "💧 Pool seeded with $5.00 USDC.",
    );
  });

  test("seed failure still posts the card with the /join cohost hint", async () => {
    const harness = makeTgHarness({
      result: priceResult({ executed: false, reason: "rpc down" }),
      poolUsdcE6: 0n,
    });
    await harness.bot.init();
    await harness.bot.handleUpdate(groupCreateUpdate());

    expect(cardSends(harness.calls)).toHaveLength(1);
    expect(harness.calls.some((c) => c.method === "pinChatMessage")).toBe(true);
    expect(ephemeralText(harness.calls)).toContain(
      `⚠️ Pool seed was not deposited (rpc down). Market is live but unfunded — retry with /join ${SHORT_CODE} cohost <amount>.`,
    );
  });
});

// ---------------------------------------------------------------------------
// Discord
// ---------------------------------------------------------------------------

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
  commandName: string;
  options: {
    getString(name: string, required?: boolean): string | null;
    getBoolean(name: string): boolean | null;
    getInteger(name: string): number | null;
  };
  deferred?: boolean;
  replied?: boolean;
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

function makeInteraction(channel: FakeInteraction["channel"]): FakeInteraction {
  return {
    user: { id: "111", username: "alice" },
    channelId: DISCORD_CHANNEL,
    channel,
    commandName: "create",
    options: {
      getString: (name) => (name === "raw" ? "x" : null),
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
      this.replied = true;
      return {};
    },
    async reply(opts?: Record<string, unknown>) {
      this.replyCalls.push(opts);
      return {};
    },
    async followUp(opts?: Record<string, unknown>) {
      this.replyCalls.push(opts);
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
}

function makeDiscordHarness(options: {
  result: Record<string, unknown>;
  poolUsdcE6: bigint;
}) {
  const { db } = makeDb(cardBuildSelects());
  const sends: Array<Record<string, unknown>> = [];
  const channel = {
    id: DISCORD_CHANNEL,
    type: 0,
    send: async (payload: Record<string, unknown>) => {
      sends.push(payload);
      return { id: "pub-msg-1", pin: async () => ({}) };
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
    loadMarketByCode: async () => marketLookup(options.poolUsdcE6),
    refreshMarketState: async () => null,
    hydrateMarket: async () => null,
  };
  const { handlers } = createDiscordBot(deps);
  return { handlers, channel, sends };
}

describe("phase 13 — Discord seeded create card", () => {
  test("funded pool renders on the embed; confirmation says pool seeded", async () => {
    const harness = makeDiscordHarness({
      result: priceResult({
        executed: true,
        amountUsdcE6: 5_000_000n,
        signature: "sig-seed",
      }),
      poolUsdcE6: 5_000_000n,
    });
    const interaction = makeInteraction(harness.channel);
    await harness.handlers.handleCommand(interaction as never);

    expect(harness.sends).toHaveLength(1);
    expect(JSON.stringify(harness.sends[0]!.embeds)).toContain("$5.00");
    const last = interaction.editReplyCalls.at(-1);
    expect(String(last?.content ?? "")).toContain(
      "💧 Pool seeded with $5.00 USDC.",
    );
  });

  test("seed failure still posts the embed with the /join cohost hint", async () => {
    const harness = makeDiscordHarness({
      result: priceResult({ executed: false, reason: "rpc down" }),
      poolUsdcE6: 0n,
    });
    const interaction = makeInteraction(harness.channel);
    await harness.handlers.handleCommand(interaction as never);

    expect(harness.sends).toHaveLength(1);
    const last = interaction.editReplyCalls.at(-1);
    expect(String(last?.content ?? "")).toContain(
      `⚠️ Pool seed was not deposited (rpc down). Market is live but unfunded — retry with /join ${SHORT_CODE} cohost <amount>.`,
    );
  });
});
