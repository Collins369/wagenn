/**
 * Phase 11 — Telegram group `/predict` ephemeral delivery + dismiss callback,
 * and the Discord `/predict` ephemeral regression.
 *
 * Strictly offline: injected fake Prediction service, fake grammY transformer,
 * fake Discord interactions, injected clock. No network, no real signing.
 */
import { describe, expect, test } from "bun:test";

import { loadConfig } from "../src/config";
import {
  createTelegramBot,
  type TelegramBotDeps,
} from "../src/bots/telegram";
import { createDiscordBot, type DiscordBotDeps } from "../src/bots/discord";
import { users } from "../src/db/schema";
import type {
  JupPredictBotPort,
  JupPredictClaimBuild,
  JupPredictEvent,
  JupPredictMarket,
  JupPredictOrderBuild,
} from "../src/core/jupPredict";

const MINIMAL_ENV = {
  DATABASE_URL: "postgresql://user:pass@localhost:5432/wagenn",
  HELIUS_RPC_URL: "https://mainnet.helius-rpc.com/?api_key=test-key",
  HELIUS_WS_URL: "wss://mainnet.helius-rpc.com/?api_key=test-key",
  TG_BOT_TOKEN: "123456:TEST-TOKEN-NOT-REAL",
  TG_WEBHOOK_SECRET: "test-webhook-secret",
  PUBLIC_BASE_URL: "https://example.test",
} as const;

function configOn() {
  return loadConfig({
    ...MINIMAL_ENV,
    JUP_PREDICT_ENABLED: "true",
    JUPITER_API_KEY: "SENTINEL_PREDICT_KEY_phase11",
    WAGENN_MASTER_KEK_HEX: "a".repeat(64),
    LIVE_TRADING_ENABLED: "true",
    RELAYER_PRIVATE_KEY: "dummy-relayer-key",
    FEE_ROUTER_PUBKEY: "dummy-fee-router",
    DEV_SAFETY_CAPS: "false",
  });
}

const EVENT: JupPredictEvent = {
  eventId: "POLY-89502",
  title: "What price will Bitcoin hit in 2026?",
  category: "crypto",
  provider: "polymarket",
  volumeUsdE6: 1_250_000_000n,
  markets: [],
  raw: {},
};

const MARKET: JupPredictMarket = {
  marketId: "POLY-1339768",
  provider: "polymarket",
  status: "open",
  title: "↓ 40,000",
  eventId: "POLY-89502",
  closeTimeSecs: BigInt(1_900_000_000 + 86_400),
  pricing: {
    buyYesPriceUsdE6: 411_000n,
    buyNoPriceUsdE6: 594_000n,
    sellYesPriceUsdE6: 410_000n,
    sellNoPriceUsdE6: 593_000n,
  },
  raw: {},
};

const EVENT_WITH_MARKET: JupPredictEvent = { ...EVENT, markets: [MARKET] };

const ORDER_BUILD = {
  kind: "order",
  transactionB64: "AQIDBA==",
  txMeta: { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 10_000 },
  execution: null,
  requiredSigners: ["Owner111"],
  ownerPubkey: "Owner111",
  orderPubkey: "Order111",
  raw: {},
} as unknown as JupPredictOrderBuild;

function makePrediction(): JupPredictBotPort {
  return {
    enabled: true,
    getTradingStatus: async () => ({ tradingActive: true }),
    getTrendingEvents: async () => [EVENT],
    searchEvents: async () => [EVENT],
    getEvent: async () => EVENT_WITH_MARKET,
    getMarket: async () => MARKET,
    prepareBuyOrder: async () => ORDER_BUILD,
    submitOrder: async () => ({ signature: "Sig111", via: "rpc" }),
    getOrderStatus: async () => ({ orderPubkey: "Order111", status: "filled", raw: {} }),
    getPositions: async () => [],
    buildClosePosition: async () => ORDER_BUILD,
    buildClaimPosition: async () =>
      ({ ...ORDER_BUILD, kind: "claim", payoutUsdE6: 6_000_000n } as unknown as JupPredictClaimBuild),
  };
}

const USER_ROW = {
  id: "user-1",
  tgId: 700n,
  discordId: null,
  walletPubkey: "WalletPubkey11111111111111111111111111111111",
  username: "alice",
  encSecretKeyB64: "x",
  encIvB64: "y",
  encAuthTagB64: "z",
  maxTxUsdcE6: 25_000_000n,
  defaultAsset: "USDC" as const,
};

function fakeDb(userRow: Record<string, unknown> = USER_ROW) {
  return {
    select() {
      const chain: Record<string, unknown> = {};
      let rows: unknown[] = [];
      chain.from = (table: unknown) => {
        rows = table === users ? [userRow] : [];
        return chain;
      };
      chain.where = () => chain;
      chain.orderBy = () => chain;
      chain.limit = () => chain;
      chain.then = (
        resolve?: (value: unknown) => unknown,
        reject?: (reason: unknown) => unknown,
      ) => Promise.resolve(rows).then(resolve, reject);
      return chain;
    },
    insert() {
      const chain: Record<string, unknown> = {};
      chain.values = () => chain;
      chain.onConflictDoUpdate = () => chain;
      chain.then = (
        resolve?: (value: unknown) => unknown,
        reject?: (reason: unknown) => unknown,
      ) => Promise.resolve([]).then(resolve, reject);
      return chain;
    },
    update() {
      const chain: Record<string, unknown> = {};
      chain.set = () => chain;
      chain.where = () => chain;
      chain.then = (
        resolve?: (value: unknown) => unknown,
        reject?: (reason: unknown) => unknown,
      ) => Promise.resolve([]).then(resolve, reject);
      return chain;
    },
  } as never;
}

// ---------------------------------------------------------------------------
// Telegram harness
// ---------------------------------------------------------------------------

interface ApiCall {
  method: string;
  payload: Record<string, unknown>;
}

interface Harness {
  bot: { init: () => Promise<unknown>; handleUpdate: (u: unknown) => Promise<unknown> };
  calls: ApiCall[];
  warnings: string[];
  schedules: Array<{ delayMs: number; fn: () => void }>;
  setNow: (value: number) => void;
}

function cannedResult(method: string, payload: Record<string, unknown>): unknown {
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
    const ephemeral = payload.ephemeral_message_parameters as
      | Record<string, unknown>
      | undefined;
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

function makeHarness(options: {
  failEphemeral?: boolean;
  failDm?: boolean;
} = {}): Harness {
  const calls: ApiCall[] = [];
  const warnings: string[] = [];
  const schedules: Array<{ delayMs: number; fn: () => void }> = [];
  let clock = 1_900_000_000_000;
  const logger = {
    trace: () => {},
    debug: () => {},
    info: () => {},
    warn: (...args: unknown[]) => warnings.push(args.map(String).join(" ")),
    error: (...args: unknown[]) => warnings.push(args.map(String).join(" ")),
    fatal: () => {},
  };
  const deps: TelegramBotDeps = {
    mode: "polling",
    now: () => clock,
    logger,
    db: fakeDb(),
    prediction: makePrediction(),
    scheduleDelete: (fn, delayMs) => schedules.push({ fn, delayMs }),
  };
  const created = createTelegramBot(configOn(), deps);
  const bot = created.bot as unknown as Harness["bot"];
  (
    bot as unknown as { api: { config: { use: (fn: unknown) => void } } }
  ).api.config.use(
    async (
      _prev: unknown,
      method: string,
      payload: Record<string, unknown>,
    ) => {
      calls.push({ method, payload });
      if (method === "sendMessage") {
        const ephemeral = Boolean(payload.ephemeral_message_parameters);
        if (ephemeral && options.failEphemeral) {
          throw {
            error_code: 400,
            description: "Bad Request: message can't be sent because it is too old",
          };
        }
        if (!ephemeral && options.failDm && payload.chat_id === 700) {
          throw {
            error_code: 403,
            description: "Forbidden: bot can't initiate conversation",
          };
        }
      }
      return { ok: true, result: cannedResult(method, payload) };
    },
  );
  return {
    bot,
    calls,
    warnings,
    schedules,
    setNow: (value: number) => {
      clock = value;
    },
  };
}

function groupMessageUpdate(
  text: string,
  chatId = -1_000,
  fromId = 700,
  ephemeralMessageId?: number,
) {
  return {
    update_id: 2,
    message: {
      message_id: 11,
      date: 1_900_000_000,
      chat: { id: chatId, type: "supergroup", title: "Traders" },
      from: { id: fromId, is_bot: false, first_name: "User" },
      text,
      ...(ephemeralMessageId != null
        ? { ephemeral_message_id: ephemeralMessageId }
        : {}),
    },
  };
}

function groupCallbackUpdate(
  data: string,
  chatId = -1_000,
  fromId = 700,
  messageExtra: Record<string, unknown> = {},
) {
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
        chat: { id: chatId, type: "supergroup", title: "Traders" },
        ...messageExtra,
      },
    },
  };
}

function ephemeralSends(harness: Harness): ApiCall[] {
  return harness.calls.filter(
    (c) => c.method === "sendMessage" && c.payload.ephemeral_message_parameters,
  );
}

function publicGroupSends(harness: Harness, chatId = -1_000): ApiCall[] {
  return harness.calls.filter(
    (c) =>
      c.method === "sendMessage" &&
      c.payload.chat_id === chatId &&
      !c.payload.ephemeral_message_parameters,
  );
}

function buttonsOf(call: ApiCall): Array<{ text: string; callback_data?: string }> {
  const markup = call.payload.reply_markup as
    | { inline_keyboard?: Array<Array<{ text: string; callback_data?: string }>> }
    | undefined;
  return (markup?.inline_keyboard ?? []).flat();
}

function predictCallbacks(call: ApiCall): string[] {
  return buttonsOf(call)
    .map((b) => b.callback_data)
    .filter((v): v is string => typeof v === "string" && v.startsWith("j:"));
}

function dismissCallback(call: ApiCall): string | undefined {
  return buttonsOf(call).find((b) => b.text.includes("Dismiss"))?.callback_data;
}

// ---------------------------------------------------------------------------
// Group `/predict` delivery
// ---------------------------------------------------------------------------

describe("Phase 11 — group /predict ephemeral delivery", () => {
  test("plain group /predict sends one ephemeral message with a dismiss button", async () => {
    const harness = makeHarness();
    await harness.bot.init();
    await harness.bot.handleUpdate(groupMessageUpdate("/predict"));

    const emp = ephemeralSends(harness);
    expect(emp.length).toBe(1);
    const params = emp[0]!.payload.ephemeral_message_parameters as {
      receiver_user_id?: number;
    };
    expect(params.receiver_user_id).toBe(700);
    expect(String(emp[0]!.payload.text ?? "")).toContain("Bitcoin");

    // Last row is the Dismiss button bound to x:ped:<8 chars> (14 bytes ≤64).
    const rows = (
      emp[0]!.payload.reply_markup as {
        inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
      }
    ).inline_keyboard;
    expect(rows.at(-1)!.map((b) => b.text)).toEqual(["✕ Dismiss"]);
    const dismiss = rows.at(-1)![0]!.callback_data;
    expect(dismiss).toMatch(/^x:ped:[A-Za-z0-9]{8}$/);
    expect(Buffer.byteLength(dismiss, "utf8")).toBeLessThanOrEqual(64);

    // No persistent public result and no DM fallback.
    expect(publicGroupSends(harness)).toEqual([]);
    expect(
      harness.calls.filter(
        (c) => c.method === "sendMessage" && c.payload.chat_id === 700,
      ),
    ).toEqual([]);
  });

  test("group /predict <query> renders results ephemerally", async () => {
    const harness = makeHarness();
    await harness.bot.init();
    await harness.bot.handleUpdate(groupMessageUpdate("/predict bitcoin"));

    const emp = ephemeralSends(harness);
    expect(emp.length).toBe(1);
    expect(String(emp[0]!.payload.text ?? "")).toContain("Results for");
    expect(String(emp[0]!.payload.text ?? "")).toContain("Bitcoin");
    expect(publicGroupSends(harness)).toEqual([]);
  });

  test("incoming ephemeral context adds reply_parameters.ephemeral_message_id", async () => {
    const harness = makeHarness();
    await harness.bot.init();
    await harness.bot.handleUpdate(groupMessageUpdate("/predict", -1_000, 700, 9_001));

    const emp = ephemeralSends(harness);
    expect(emp.length).toBe(1);
    const reply = emp[0]!.payload.reply_parameters as
      | { ephemeral_message_id?: number }
      | undefined;
    expect(reply?.ephemeral_message_id).toBe(9_001);
  });

  test("ephemeral 400 → DM only, never a public result", async () => {
    const harness = makeHarness({ failEphemeral: true });
    await harness.bot.init();
    await harness.bot.handleUpdate(groupMessageUpdate("/predict"));

    expect(publicGroupSends(harness)).toEqual([]);
    const dm = harness.calls.filter(
      (c) => c.method === "sendMessage" && c.payload.chat_id === 700,
    );
    expect(dm.length).toBe(1);
    expect(String(dm[0]!.payload.text ?? "")).toContain("Bitcoin");
    // A transient "too old" 400 must not trip the process-wide breaker.
    expect(harness.warnings.join("\n")).not.toContain("breaker tripped");
  });

  test("ephemeral+DM both fail → one public Dismiss notice auto-deleted (~60s)", async () => {
    const harness = makeHarness({ failEphemeral: true, failDm: true });
    await harness.bot.init();
    await harness.bot.handleUpdate(groupMessageUpdate("/predict"));

    const publicSends = publicGroupSends(harness);
    expect(publicSends.length).toBe(1);
    expect(String(publicSends[0]!.payload.text ?? "")).not.toContain("Bitcoin");
    const dismiss = dismissCallback(publicSends[0]!);
    expect(dismiss).toMatch(/^x:ped:[A-Za-z0-9]{8}$/);
    // Auto-delete scheduled (a 60s timer was registered).
    expect(harness.schedules.some((s) => s.delayMs === 60_000)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Dismiss callback (`x:ped:<nonce>`)
// ---------------------------------------------------------------------------

async function seedEphemeralDismiss(
  harness: Harness,
  fromId = 700,
): Promise<string> {
  await harness.bot.init();
  await harness.bot.handleUpdate(groupMessageUpdate("/predict", -1_000, fromId));
  const emp = ephemeralSends(harness);
  const dismiss = dismissCallback(emp[0]!);
  if (!dismiss) throw new Error("no dismiss button on ephemeral");
  return dismiss;
}

describe("Phase 11 — x:ped dismiss callback", () => {
  test("same user deletes the ephemeral (never deleteMessage(chat, 0))", async () => {
    const harness = makeHarness();
    const dismiss = await seedEphemeralDismiss(harness);
    harness.calls.length = 0;

    await harness.bot.handleUpdate(
      groupCallbackUpdate(dismiss, -1_000, 700, {
        receiver_user: { id: 700 },
        ephemeral_message_id: 55_555,
      }),
    );

    const deletes = harness.calls.filter(
      (c) => c.method === "deleteEphemeralMessage",
    );
    expect(deletes.length).toBe(1);
    expect(deletes[0]!.payload.ephemeral_message_id).toBe(55_555);
    expect(deletes[0]!.payload.receiver_user_id).toBe(700);
    // Never a plain deleteMessage(chat, 0).
    for (const call of harness.calls.filter((c) => c.method === "deleteMessage")) {
      expect(call.payload.message_id).not.toBe(0);
    }
  });

  test("other user is rejected with an alert and no deletion", async () => {
    const harness = makeHarness();
    const dismiss = await seedEphemeralDismiss(harness);
    harness.calls.length = 0;

    await harness.bot.handleUpdate(
      groupCallbackUpdate(dismiss, -1_000, 999, {
        receiver_user: { id: 700 },
        ephemeral_message_id: 55_555,
      }),
    );

    expect(
      harness.calls.filter((c) => c.method === "deleteEphemeralMessage").length,
    ).toBe(0);
    const alert = harness.calls
      .filter((c) => c.method === "answerCallbackQuery")
      .map((c) => String((c.payload as { text?: unknown }).text ?? ""))
      .join("|");
    expect(alert).toMatch(/another user/i);
  });

  test("expired nonce is rejected quietly without a crash", async () => {
    const harness = makeHarness();
    const dismiss = await seedEphemeralDismiss(harness);
    harness.setNow(1_900_000_000_000 + 300_001);
    harness.calls.length = 0;

    await harness.bot.handleUpdate(
      groupCallbackUpdate(dismiss, -1_000, 700, {
        receiver_user: { id: 700 },
        ephemeral_message_id: 55_555,
      }),
    );

    expect(
      harness.calls.filter((c) => c.method === "deleteEphemeralMessage").length,
    ).toBe(0);
    const alert = harness.calls
      .filter((c) => c.method === "answerCallbackQuery")
      .map((c) => String((c.payload as { text?: unknown }).text ?? ""))
      .join("|");
    expect(alert).toMatch(/expired/i);
  });

  test("public fallback dismiss deletes via deleteMessage (messageId != 0)", async () => {
    const harness = makeHarness({ failEphemeral: true, failDm: true });
    await harness.bot.init();
    await harness.bot.handleUpdate(groupMessageUpdate("/predict"));
    const notice = publicGroupSends(harness)[0]!;
    const dismiss = dismissCallback(notice);
    expect(dismiss).toMatch(/^x:ped:/);
    harness.calls.length = 0;

    await harness.bot.handleUpdate(
      groupCallbackUpdate(dismiss!, -1_000, 700),
    );

    const deletes = harness.calls.filter((c) => c.method === "deleteMessage");
    expect(deletes.length).toBe(1);
    expect(deletes[0]!.payload.chat_id).toBe(-1_000);
    expect(deletes[0]!.payload.message_id).toBe(1_000);
    expect(deletes[0]!.payload.message_id).not.toBe(0);
    expect(
      harness.calls.filter((c) => c.method === "deleteEphemeralMessage").length,
    ).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Group callback policy: browse ephemeral vs trade DM-only
// ---------------------------------------------------------------------------

describe("Phase 11 — group callback policy", () => {
  test("browsing stays ephemeral; trade alerts DM-only and never executes", async () => {
    const harness = makeHarness();
    await harness.bot.init();
    await harness.bot.handleUpdate(groupMessageUpdate("/predict"));

    // 1) Event browse (from the ephemeral event list) → ephemeral market list.
    const eventCb = predictCallbacks(ephemeralSends(harness)[0]!)[0]!;
    harness.calls.length = 0;
    await harness.bot.handleUpdate(groupCallbackUpdate(eventCb));
    const marketList = ephemeralSends(harness);
    expect(marketList.length).toBe(1);
    expect(publicGroupSends(harness)).toEqual([]);

    // 2) Market browse → ephemeral market card with `j:` trade buttons.
    const marketCb = predictCallbacks(marketList[0]!)[0]!;
    harness.calls.length = 0;
    await harness.bot.handleUpdate(groupCallbackUpdate(marketCb));
    const marketCard = ephemeralSends(harness);
    expect(marketCard.length).toBe(1);
    expect(publicGroupSends(harness)).toEqual([]);

    // 3) Trade action in a group → alert only, no ticket render, no execution.
    const tradeCb = predictCallbacks(marketCard[0]!)[0]!;
    harness.calls.length = 0;
    await harness.bot.handleUpdate(groupCallbackUpdate(tradeCb));
    expect(ephemeralSends(harness)).toEqual([]);
    const alert = harness.calls
      .filter((c) => c.method === "answerCallbackQuery")
      .map((c) => String((c.payload as { text?: unknown }).text ?? ""))
      .join("|");
    expect(alert).toMatch(/DM to trade/i);
  });
});

// ---------------------------------------------------------------------------
// Discord `/predict` ephemeral regression
// ---------------------------------------------------------------------------

interface FakeInteraction {
  user: { id: string; username?: string };
  channelId: string;
  channel: { id: string; type: number };
  deferred?: boolean;
  replied?: boolean;
  commandName: string;
  options: {
    getString(name: string, required?: boolean): string | null;
    getBoolean(name: string): boolean | null;
    getInteger(name: string): number | null;
  };
  deferCalls: Array<Record<string, unknown> | undefined>;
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

function makeDiscordInteraction(): FakeInteraction {
  const interaction: FakeInteraction = {
    user: { id: "700", username: "alice" },
    channelId: "chan-1",
    channel: { id: "chan-1", type: 0 },
    commandName: "predict",
    options: {
      getString: () => "",
      getBoolean: () => null,
      getInteger: () => null,
    },
    deferCalls: [],
    editReplyCalls: [],
    replyCalls: [],
    async deferReply(opts?: Record<string, unknown>) {
      this.deferCalls.push(opts);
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

function fakeClient() {
  return {
    on: () => {},
    login: async () => undefined,
    destroy: async () => undefined,
    channels: { cache: new Map() },
    isReady: () => true,
  };
}

describe("Phase 11 — Discord /predict stays ephemeral", () => {
  test("/predict defers and replies with MessageFlags.Ephemeral (64)", async () => {
    const deps: DiscordBotDeps = {
      config: configOn(),
      db: fakeDb() as unknown as DiscordBotDeps["db"],
      client: fakeClient() as unknown as DiscordBotDeps["client"],
      now: () => 1_900_000_000_000,
      autoLogin: false,
      prediction: makePrediction(),
    };
    const { handlers } = createDiscordBot(deps);
    const interaction = makeDiscordInteraction();

    await handlers.handleCommand(interaction as never);

    expect(interaction.deferCalls.at(-1)?.flags).toBe(64);
    const last = [
      ...interaction.editReplyCalls,
      ...interaction.replyCalls,
    ].at(-1);
    expect(last?.flags).toBe(64);
  });
});
