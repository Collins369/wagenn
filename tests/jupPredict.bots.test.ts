/**
 * Phase 8 — bot wiring (`telegram.ts`, `discord.ts`, `index.ts` contract).
 *
 * Strictly offline: injected fake Prediction services, fake DB, fake grammY
 * transformer, fake Discord interactions. No network, no real signing.
 */
import { describe, expect, test } from "bun:test";

import { loadConfig } from "../src/config";
import {
  createTelegramBot,
  type TelegramBotDeps,
} from "../src/bots/telegram";
import {
  buildDiscordSlashCommands,
  createDiscordBot,
  type DiscordBotDeps,
} from "../src/bots/discord";
import { users } from "../src/db/schema";
import type {
  JupPredictBotPort,
  JupPredictClaimBuild,
  JupPredictEvent,
  JupPredictMarket,
  JupPredictOrderBuild,
  JupPredictPosition,
} from "../src/core/jupPredict";

const ROOT = "/home/xion/wagenn";
const SENTINEL_KEY = "SENTINEL_BOT_PREDICT_KEY_3c7d";

const MINIMAL_ENV = {
  DATABASE_URL: "postgresql://user:pass@localhost:5432/wagenn",
  HELIUS_RPC_URL: "https://mainnet.helius-rpc.com/?api_key=test-key",
  HELIUS_WS_URL: "wss://mainnet.helius-rpc.com/?api_key=test-key",
  TG_BOT_TOKEN: "123456:TEST-TOKEN-NOT-REAL",
  TG_WEBHOOK_SECRET: "test-webhook-secret",
  PUBLIC_BASE_URL: "https://example.test",
} as const;

function configOff() {
  return loadConfig({ ...MINIMAL_ENV });
}

function configOn() {
  return loadConfig({
    ...MINIMAL_ENV,
    JUP_PREDICT_ENABLED: "true",
    JUPITER_API_KEY: SENTINEL_KEY,
    WAGENN_MASTER_KEK_HEX: "a".repeat(64),
    LIVE_TRADING_ENABLED: "true",
    RELAYER_PRIVATE_KEY: "dummy-relayer-key",
    FEE_ROUTER_PUBKEY: "dummy-fee-router",
    DEV_SAFETY_CAPS: "false",
  });
}

// ---------------------------------------------------------------------------
// Fake prediction service
// ---------------------------------------------------------------------------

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

function position(overrides: Partial<JupPredictPosition> = {}): JupPredictPosition {
  return {
    pubkey: "Pos1",
    positionPubkey: "Pos1",
    marketId: "POLY-1",
    provider: "polymarket",
    isYes: true,
    contractsMicro: 12_000_000n,
    totalCostUsdE6: 5_000_000n,
    valueUsdE6: 6_000_000n,
    avgPriceUsdE6: 410_000n,
    sellPriceUsdE6: 600_000n,
    pnlUsdE6: 1_000_000n,
    claimed: false,
    claimedUsdE6: null,
    claimable: false,
    payoutUsdE6: null,
    marketMetadata: { title: "↓ 40,000" },
    raw: {},
    ...overrides,
  };
}

interface PredictCalls {
  trending: number;
  search: number;
  events: number;
  markets: number;
  prepare: number;
  submit: number;
  status: number;
  positions: number;
  close: number;
  claim: number;
}

function makePrediction(options: {
  positions?: readonly JupPredictPosition[];
  positionsError?: unknown;
} = {}): { service: JupPredictBotPort; calls: PredictCalls } {
  const calls: PredictCalls = {
    trending: 0,
    search: 0,
    events: 0,
    markets: 0,
    prepare: 0,
    submit: 0,
    status: 0,
    positions: 0,
    close: 0,
    claim: 0,
  };
  const service: JupPredictBotPort = {
    enabled: true,
    getTradingStatus: async () => ({ tradingActive: true }),
    getTrendingEvents: async () => {
      calls.trending += 1;
      return [EVENT];
    },
    searchEvents: async () => {
      calls.search += 1;
      return [EVENT];
    },
    getEvent: async () => {
      calls.events += 1;
      return EVENT_WITH_MARKET;
    },
    getMarket: async () => {
      calls.markets += 1;
      return MARKET;
    },
    prepareBuyOrder: async () => {
      calls.prepare += 1;
      return ORDER_BUILD;
    },
    submitOrder: async () => {
      calls.submit += 1;
      return { signature: "Sig111", via: "rpc" };
    },
    getOrderStatus: async () => {
      calls.status += 1;
      return { orderPubkey: "Order111", status: "filled", raw: {} };
    },
    getPositions: async () => {
      calls.positions += 1;
      if (options.positionsError) throw options.positionsError;
      return [...(options.positions ?? [])];
    },
    buildClosePosition: async () => {
      calls.close += 1;
      return ORDER_BUILD;
    },
    buildClaimPosition: async () => {
      calls.claim += 1;
      return {
        ...ORDER_BUILD,
        kind: "claim",
        execution: null,
        payoutUsdE6: 6_000_000n,
      } as unknown as JupPredictClaimBuild;
    },
  };
  return { service, calls };
}

// ---------------------------------------------------------------------------
// Fake DB
// ---------------------------------------------------------------------------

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
      chain.limit = async () => rows;
      chain.then = (
        resolve?: (value: unknown) => unknown,
        reject?: (reason: unknown) => unknown,
      ) => Promise.resolve(rows).then(resolve, reject);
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
interface TelegramHarness {
  bot: {
    init: () => Promise<unknown>;
    handleUpdate: (update: unknown) => Promise<unknown>;
  };
  calls: ApiCall[];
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
    case "sendMessage": {
      const ephemeral = payload.ephemeral_message_parameters as
        | Record<string, unknown>
        | undefined;
      return {
        message_id: ephemeral ? 0 : 1_000,
        date: 1_900_000_000,
        chat: { id: payload.chat_id, type: "private" },
        text: payload.text,
        ...(ephemeral ? { ephemeral_message_id: 55_555 } : {}),
      };
    }
    case "getUpdates":
      return [];
    default:
      return true;
  }
}

function makeTelegram(
  options: { on: boolean; prediction?: JupPredictBotPort; db?: unknown } = {
    on: true,
  },
): TelegramHarness {
  const calls: ApiCall[] = [];
  const config = options.on ? configOn() : configOff();
  const deps: TelegramBotDeps = {
    mode: "polling",
    now: () => 1_900_000_000_000,
    db: (options.db ?? fakeDb()) as TelegramBotDeps["db"],
    ...(options.prediction ? { prediction: options.prediction } : {}),
  };
  const created = createTelegramBot(config, deps);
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

function callbackUpdate(data: string, fromId = 700, messageId = 12) {
  return {
    update_id: 3,
    callback_query: {
      id: "cb-1",
      from: { id: fromId, is_bot: false, first_name: "User" },
      chat_instance: "ci",
      data,
      message: {
        message_id: messageId,
        date: 1_900_000_000,
        chat: { id: fromId, type: "private" },
      },
    },
  };
}

function lastSend(harness: TelegramHarness): ApiCall | undefined {
  return [...harness.calls].reverse().find((call) => call.method === "sendMessage");
}

function callbackButtons(
  call: ApiCall | undefined,
): Array<{ text: string; callback_data: string }> {
  const markup = call?.payload.reply_markup as
    | { inline_keyboard?: Array<Array<{ text: string; callback_data: string }>> }
    | undefined;
  return (markup?.inline_keyboard ?? []).flat();
}

function buttonWithText(
  call: ApiCall | undefined,
  needle: string,
): { text: string; callback_data: string } | undefined {
  return callbackButtons(call).find((button) => button.text.includes(needle));
}

// ---------------------------------------------------------------------------
// Telegram tests
// ---------------------------------------------------------------------------

describe("Telegram /predict flag gating", () => {
  test("flag off: commands/help omit predict and /predict replies disabled", async () => {
    const harness = makeTelegram({ on: false });
    await harness.bot.init();

    const commandCall = harness.calls.find((c) => c.method === "setMyCommands");
    const commands = (commandCall?.payload.commands ?? []) as Array<
      Record<string, unknown>
    >;
    const names = commands.map((c) => String(c.command));
    expect(names.includes("predict")).toBe(false);
    expect(names.length).toBe(9);

    await harness.bot.handleUpdate(privateMessageUpdate("/help"));
    expect(String(lastSend(harness)?.payload.text ?? "")).not.toContain("/predict");

    await harness.bot.handleUpdate(privateMessageUpdate("/predict"));
    const reply = String(lastSend(harness)?.payload.text ?? "");
    expect(reply).toContain("disabled");
    // Must not be parsed as an imported private key (which deletes the message).
    expect(harness.calls.some((c) => c.method === "deleteMessage")).toBe(false);
  });

  test("flag on: registers predict and /predict lists trending events", async () => {
    const { service } = makePrediction();
    const harness = makeTelegram({ on: true, prediction: service });
    await harness.bot.init();

    const commandCall = harness.calls.find((c) => c.method === "setMyCommands");
    const commands = (commandCall?.payload.commands ?? []) as Array<
      Record<string, unknown>
    >;
    expect(commands.map((c) => String(c.command))).toContain("predict");
    expect(commands.length).toBe(10);

    await harness.bot.handleUpdate(privateMessageUpdate("/help"));
    expect(String(lastSend(harness)?.payload.text ?? "")).toContain("/predict");

    await harness.bot.handleUpdate(privateMessageUpdate("/predict"));
    const reply = lastSend(harness);
    expect(String(reply?.payload.text ?? "")).toContain("Bitcoin");
    // F1 regression: the list must show the human title, not the event id.
    expect(String(reply?.payload.text ?? "")).toContain(
      "What price will Bitcoin hit in 2026?",
    );
    expect(String(reply?.payload.text ?? "")).not.toContain("POLY-89502");
    const eventButton = callbackButtons(reply)[0];
    expect(eventButton?.callback_data.startsWith("j:")).toBe(true);
    expect(Buffer.byteLength(eventButton!.callback_data, "utf8")).toBeLessThanOrEqual(64);
  });
});

describe("Telegram prediction flow", () => {
  test("event → market → ticket → confirm executes exactly once", async () => {
    const { service, calls } = makePrediction();
    const harness = makeTelegram({ on: true, prediction: service });
    await harness.bot.init();

    await harness.bot.handleUpdate(privateMessageUpdate("/predict"));
    const eventCb = callbackButtons(lastSend(harness))[0]!.callback_data;

    await harness.bot.handleUpdate(callbackUpdate(eventCb));
    const marketList = lastSend(harness);
    // F1 regression: the event→market heading must use the human event title.
    expect(String(marketList?.payload.text ?? "")).toContain(
      "What price will Bitcoin hit in 2026?",
    );
    expect(String(marketList?.payload.text ?? "")).not.toContain("POLY-89502");
    const marketCb = callbackButtons(marketList)[0]!.callback_data;
    expect(marketCb.startsWith("j:")).toBe(true);

    await harness.bot.handleUpdate(callbackUpdate(marketCb));
    const yes5 = buttonWithText(lastSend(harness), "YES $5");
    expect(yes5?.callback_data.startsWith("j:")).toBe(true);

    await harness.bot.handleUpdate(callbackUpdate(yes5!.callback_data));
    const ticket = lastSend(harness);
    expect(String(ticket?.payload.text ?? "")).toContain("Confirm prediction buy");
    expect(String(ticket?.payload.text ?? "")).toContain("SOL network fee");
    const confirm = buttonWithText(ticket, "Confirm");
    const cancel = buttonWithText(ticket, "Cancel");
    expect(confirm?.callback_data.startsWith("j:")).toBe(true);
    expect(cancel?.callback_data.startsWith("j:")).toBe(true);

    await harness.bot.handleUpdate(callbackUpdate(confirm!.callback_data));
    expect(calls.prepare).toBe(1);
    expect(calls.submit).toBe(1);
    expect(harness.calls.some((c) => c.method === "deleteEphemeralMessage")).toBe(true);
    expect(String(lastSend(harness)?.payload.text ?? "")).toContain("Prediction order submitted");
    expect(String(lastSend(harness)?.payload.text ?? "")).toContain("solscan.io/tx/Sig111");

    // Second tap is expired: no duplicate execution.
    await harness.bot.handleUpdate(callbackUpdate(confirm!.callback_data));
    expect(calls.submit).toBe(1);
  });

  test("cancel deletes the ephemeral quote and never executes", async () => {
    const { service, calls } = makePrediction();
    const harness = makeTelegram({ on: true, prediction: service });
    await harness.bot.init();

    await harness.bot.handleUpdate(privateMessageUpdate("/predict"));
    await harness.bot.handleUpdate(
      callbackUpdate(callbackButtons(lastSend(harness))[0]!.callback_data),
    );
    await harness.bot.handleUpdate(
      callbackUpdate(callbackButtons(lastSend(harness))[0]!.callback_data),
    );
    await harness.bot.handleUpdate(
      callbackUpdate(buttonWithText(lastSend(harness), "YES $5")!.callback_data),
    );
    const cancel = buttonWithText(lastSend(harness), "Cancel");
    await harness.bot.handleUpdate(callbackUpdate(cancel!.callback_data));

    expect(calls.submit).toBe(0);
    expect(calls.prepare).toBe(0);
    expect(harness.calls.some((c) => c.method === "deleteEphemeralMessage")).toBe(true);
  });

  test("Kalshi market hides buy buttons", async () => {
    const { service } = makePrediction();
    const kalshi: JupPredictMarket = { ...MARKET, provider: "kalshi" };
    (service.getMarket as unknown as () => Promise<JupPredictMarket>) = async () =>
      kalshi;
    const harness = makeTelegram({ on: true, prediction: service });
    await harness.bot.init();

    await harness.bot.handleUpdate(privateMessageUpdate("/predict"));
    await harness.bot.handleUpdate(
      callbackUpdate(callbackButtons(lastSend(harness))[0]!.callback_data),
    );
    await harness.bot.handleUpdate(
      callbackUpdate(callbackButtons(lastSend(harness))[0]!.callback_data),
    );
    const card = lastSend(harness);
    expect(String(card?.payload.text ?? "")).toContain("kalshi_buys_disabled");
    expect(callbackButtons(card).some((b) => b.text.includes("YES $5"))).toBe(false);
  });
});

describe("Telegram /portfolio prediction block", () => {
  test("failure isolation keeps output byte-identical", async () => {
    const baseline = makeTelegram({ on: false });
    await baseline.bot.init();
    await baseline.bot.handleUpdate(privateMessageUpdate("/portfolio"));
    const baselineText = String(lastSend(baseline)?.payload.text ?? "");

    const { service } = makePrediction({ positionsError: new Error("timeout") });
    const failing = makeTelegram({ on: true, prediction: service });
    await failing.bot.init();
    await failing.bot.handleUpdate(privateMessageUpdate("/portfolio"));
    const failingText = String(lastSend(failing)?.payload.text ?? "");

    expect(failingText).toBe(baselineText);
  });

  test("claim/sell buttons appear only when appropriate", async () => {
    const { service, calls } = makePrediction({
      positions: [
        position({ pubkey: "P1", positionPubkey: "P1", claimable: true }),
        position({
          pubkey: "P2",
          positionPubkey: "P2",
          claimable: false,
          claimed: true,
        }),
        position({
          pubkey: "P3",
          positionPubkey: "P3",
          provider: "kalshi",
          claimable: true,
        }),
      ],
    });
    const harness = makeTelegram({ on: true, prediction: service });
    await harness.bot.init();
    await harness.bot.handleUpdate(privateMessageUpdate("/portfolio"));

    const reply = lastSend(harness);
    expect(String(reply?.payload.text ?? "")).toContain("Prediction (3)");
    const buttons = callbackButtons(reply);
    const jButtons = buttons.filter((b) => b.callback_data.startsWith("j:"));
    // P1 → sell + claim; P2 (claimed) → none; P3 (Kalshi) → none.
    expect(jButtons.length).toBe(2);
    expect(buttons.some((b) => b.text.includes("Claim"))).toBe(true);
    expect(buttons.some((b) => b.text.includes("Sell"))).toBe(true);

    const claim = buttons.find((b) => b.text.includes("Claim"))!;
    await harness.bot.handleUpdate(callbackUpdate(claim.callback_data));
    expect(calls.claim).toBe(1);
    expect(calls.submit).toBe(1);
  });
});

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
    getString(name: string, required?: boolean): string | null;
    getBoolean(name: string): boolean | null;
    getInteger(name: string): number | null;
  };
  customId?: string;
  events: string[];
  replyCalls: Array<Record<string, unknown> | undefined>;
  editReplyCalls: Array<Record<string, unknown> | undefined>;
  followUpCalls: Array<Record<string, unknown> | undefined>;
  deleteReplyCount: number;
  deferReply(opts?: Record<string, unknown>): Promise<unknown>;
  editReply(opts?: Record<string, unknown>): Promise<unknown>;
  reply(opts?: Record<string, unknown>): Promise<unknown>;
  followUp(opts?: Record<string, unknown>): Promise<unknown>;
  deleteReply(): Promise<unknown>;
  showModal(modal: unknown): Promise<unknown>;
  update(opts?: Record<string, unknown>): Promise<unknown>;
}

function makeInteraction(overrides: Record<string, unknown> = {}): FakeInteraction {
  const events: string[] = [];
  const replyCalls: Array<Record<string, unknown> | undefined> = [];
  const editReplyCalls: Array<Record<string, unknown> | undefined> = [];
  const followUpCalls: Array<Record<string, unknown> | undefined> = [];
  let deleteReplyCount = 0;
  const interaction: FakeInteraction = {
    user: { id: "700", username: "alice" },
    channelId: "chan-1",
    channel: { id: "chan-1", type: 0 },
    events,
    replyCalls,
    editReplyCalls,
    followUpCalls,
    get deleteReplyCount() {
      return deleteReplyCount;
    },
    async deferReply() {
      events.push("deferReply");
      this.deferred = true;
      return {};
    },
    async editReply(opts?: Record<string, unknown>) {
      events.push("editReply");
      editReplyCalls.push(opts);
      this.deferred = true;
      this.replied = true;
      return {};
    },
    async reply(opts?: Record<string, unknown>) {
      events.push("reply");
      replyCalls.push(opts);
      this.replied = true;
      return {};
    },
    async followUp(opts?: Record<string, unknown>) {
      events.push("followUp");
      followUpCalls.push(opts);
      this.replied = true;
      return {};
    },
    async deleteReply() {
      events.push("deleteReply");
      deleteReplyCount += 1;
      return {};
    },
    async showModal() {
      events.push("showModal");
      return {};
    },
    async update() {
      events.push("update");
      return {};
    },
  };
  return Object.assign(interaction, overrides);
}

function makeOptions(values: {
  strings?: Record<string, string | null>;
} = {}) {
  return {
    getString: (name: string) => values.strings?.[name] ?? null,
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

function makeDiscord(options: {
  on: boolean;
  prediction?: JupPredictBotPort;
}): { handlers: ReturnType<typeof createDiscordBot>["handlers"] } {
  const deps: DiscordBotDeps = {
    config: options.on ? configOn() : configOff(),
    db: fakeDb() as unknown as DiscordBotDeps["db"],
    client: fakeClient() as unknown as DiscordBotDeps["client"],
    now: () => 1_900_000_000_000,
    autoLogin: false,
    ...(options.prediction ? { prediction: options.prediction } : {}),
  };
  return { handlers: createDiscordBot(deps).handlers };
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
// Discord tests
// ---------------------------------------------------------------------------

describe("Discord slash command set", () => {
  test("default is 9 commands; includePredict adds /predict", () => {
    expect(buildDiscordSlashCommands().length).toBe(9);
    const withPredict = buildDiscordSlashCommands({ includePredict: true });
    expect(withPredict.length).toBe(10);
    expect(withPredict.map((c) => c.name)).toContain("predict");
  });

  test("flag off /predict replies disabled", async () => {
    const { handlers } = makeDiscord({ on: false });
    const interaction = makeInteraction({
      commandName: "predict",
      options: makeOptions(),
    });
    await handlers.handleCommand(interaction as never);
    expect(lastDiscordText(interaction)).toContain("disabled");
  });

  test("flag on /predict renders trending with short custom IDs", async () => {
    const { service } = makePrediction();
    const { handlers } = makeDiscord({ on: true, prediction: service });
    const interaction = makeInteraction({
      commandName: "predict",
      options: makeOptions(),
    });
    await handlers.handleCommand(interaction as never);
    expect(lastDiscordText(interaction)).toContain("Bitcoin");
    const ids = extractCustomIds(lastDiscordComponents(interaction));
    expect(ids.length).toBeGreaterThan(0);
    for (const id of ids) {
      expect(id.startsWith("j:")).toBe(true);
      expect(id.length).toBeLessThanOrEqual(100);
    }
  });

  test("j: event → market → ticket → confirm deletes reply exactly-once", async () => {
    const { service, calls } = makePrediction();
    const { handlers } = makeDiscord({ on: true, prediction: service });

    const start = makeInteraction({
      commandName: "predict",
      options: makeOptions(),
    });
    await handlers.handleCommand(start as never);
    let id = extractCustomIds(lastDiscordComponents(start))[0]!;

    const event = makeInteraction({ customId: id });
    await handlers.handleButton(event as never);
    id = extractCustomIds(lastDiscordComponents(event))[0]!;

    const market = makeInteraction({ customId: id });
    await handlers.handleButton(market as never);
    const cardIds = extractCustomIds(lastDiscordComponents(market));
    expect(cardIds.length).toBe(4);

    const ticket = makeInteraction({ customId: cardIds[0]! });
    await handlers.handleButton(ticket as never);
    const ticketIds = extractCustomIds(lastDiscordComponents(ticket));
    expect(ticketIds.length).toBe(2);

    const confirm = makeInteraction({ customId: ticketIds[0]! });
    await handlers.handleButton(confirm as never);
    expect(confirm.deleteReplyCount).toBe(1);
    expect(calls.submit).toBe(1);
    const receipt = [...confirm.followUpCalls].at(-1);
    expect(String(receipt?.content ?? "")).toContain("Prediction order submitted");

    const again = makeInteraction({ customId: ticketIds[0]! });
    await handlers.handleButton(again as never);
    expect(calls.submit).toBe(1);
  });

  test("cancel deletes the reply and never executes", async () => {
    const { service, calls } = makePrediction();
    const { handlers } = makeDiscord({ on: true, prediction: service });

    const start = makeInteraction({ commandName: "predict", options: makeOptions() });
    await handlers.handleCommand(start as never);
    const event = makeInteraction({ customId: extractCustomIds(lastDiscordComponents(start))[0]! });
    await handlers.handleButton(event as never);
    const market = makeInteraction({ customId: extractCustomIds(lastDiscordComponents(event))[0]! });
    await handlers.handleButton(market as never);
    const ticket = makeInteraction({ customId: extractCustomIds(lastDiscordComponents(market))[0]! });
    await handlers.handleButton(ticket as never);
    const cancel = makeInteraction({ customId: extractCustomIds(lastDiscordComponents(ticket))[1]! });
    await handlers.handleButton(cancel as never);

    expect(cancel.deleteReplyCount).toBe(1);
    expect(calls.submit).toBe(0);
  });
});

describe("Discord /portfolio prediction block", () => {
  test("failure isolation keeps output byte-identical", async () => {
    const baseline = makeDiscord({ on: false });
    const baseInteraction = makeInteraction({ commandName: "portfolio" });
    await baseline.handlers.handleCommand(baseInteraction as never);
    const baselineText = lastDiscordText(baseInteraction);

    const { service } = makePrediction({ positionsError: new Error("timeout") });
    const failing = makeDiscord({ on: true, prediction: service });
    const failInteraction = makeInteraction({ commandName: "portfolio" });
    await failing.handlers.handleCommand(failInteraction as never);
    expect(lastDiscordText(failInteraction)).toBe(baselineText);
  });
});

// ---------------------------------------------------------------------------
// Static audits
// ---------------------------------------------------------------------------

describe("static audits", () => {
  const FORBIDDEN = [
    "FEE_ROUTER_PRIVATE_KEY",
    "RELAYER_PRIVATE_KEY",
    "WAGENN_MASTER_KEK_HEX",
    "feeRouterPrivateKey",
    "relayerPrivateKey",
    "wagennMasterKekHex",
  ];

  test("src/bots contains no secret identifiers", async () => {
    const files = Array.from(
      new Bun.Glob("**/*.ts").scanSync({ cwd: `${ROOT}/src/bots` }),
    );
    const offenders: Array<{ file: string; token: string }> = [];
    for (const file of files) {
      const text = await Bun.file(`${ROOT}/src/bots/${file}`).text();
      for (const token of FORBIDDEN) {
        if (text.includes(token)) offenders.push({ file, token });
      }
    }
    expect(offenders).toEqual([]);
  });

  test("prohibited files are untouched vs HEAD", () => {
    const proc = Bun.spawnSync(
      [
        "git",
        "-C",
        ROOT,
        "diff",
        "--name-only",
        "HEAD",
        "--",
        "src/db/schema.ts",
        "package.json",
        "bun.lock",
        "src/core/pmamm.ts",
        "src/workers/cardBroadcaster.ts",
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(proc.exitCode).toBe(0);
    expect(proc.stdout.toString().trim()).toBe("");
  });

  test("Phase 7 sources/tests are preserved", () => {
    const proc = Bun.spawnSync(
      [
        "git",
        "-C",
        ROOT,
        "diff",
        "--name-only",
        "HEAD",
        "--",
        "src/core/pythFeeds.ts",
        "src/core/pythCreateSpec.ts",
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(proc.exitCode).toBe(0);
    expect(proc.stdout.toString().trim()).toBe("");
  });

  // Phase 9 authorizes ONE guarded, fire-and-forget auto-payout hook in
  // `pythResolver.ts`. Keep the original byte-equality protection for every
  // other prohibited file, and replace the now-obsolete "pythResolver is
  // untouched" assertion with a stronger one: the resolver diff must be a
  // pure addition, small, and confined to that hook (never a deletion/edit of
  // the normal path or loop).
  test("pythResolver diff is the additive Phase 9 hook only", () => {
    const numstat = Bun.spawnSync(
      [
        "git",
        "-C",
        ROOT,
        "diff",
        "--numstat",
        "HEAD",
        "--",
        "src/workers/pythResolver.ts",
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(numstat.exitCode).toBe(0);
    const [addedRaw, removedRaw] = numstat.stdout
      .toString()
      .trim()
      .split(/\s+/);
    const added = Number(addedRaw);
    const removed = Number(removedRaw);
    expect(added).toBeGreaterThan(0);
    expect(added).toBeLessThanOrEqual(20);
    expect(removed).toBe(0); // pure addition, no existing lines changed/removed

    const diff = Bun.spawnSync(
      [
        "git",
        "-C",
        ROOT,
        "diff",
        "HEAD",
        "--",
        "src/workers/pythResolver.ts",
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const text = diff.stdout.toString();
    expect(text).toContain("Phase 9");
    expect(text).toContain("onMarketResolved");
  });
});
