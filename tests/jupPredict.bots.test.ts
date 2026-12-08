/**
 * Phase 8 — bot wiring (`telegram.ts`, `discord.ts`, `index.ts` contract).
 *
 * Strictly offline: injected fake Prediction services, fake DB, fake grammY
 * transformer, fake Discord interactions. No network, no real signing.
 */
import { describe, expect, test } from "bun:test";
import type { Connection } from "@solana/web3.js";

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
import { buildPredictionWiring } from "../src/bots/predictionWiring";
import { users } from "../src/db/schema";
import {
  PREDICT_MIN_SOL_MESSAGE,
  PREDICT_SOL_READ_FAILED_MESSAGE,
} from "../src/core/predictSolPreflight";
import { JupPredictError } from "../src/core/jupPredict";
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
  prepareError?: unknown;
  submitError?: unknown;
  closeError?: unknown;
  claimError?: unknown;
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
      if (options.prepareError) throw options.prepareError;
      return ORDER_BUILD;
    },
    submitOrder: async () => {
      calls.submit += 1;
      if (options.submitError) throw options.submitError;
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
      if (options.closeError) throw options.closeError;
      return ORDER_BUILD;
    },
    buildClaimPosition: async () => {
      calls.claim += 1;
      if (options.claimError) throw options.claimError;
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
  walletPubkey: "11111111111111111111111111111111",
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
  warnings: string[];
  registerCommands: () => Promise<void>;
  start: () => Promise<void>;
  setNow: (value: number) => void;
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

interface MakeTelegramOptions {
  on: boolean;
  prediction?: JupPredictBotPort;
  db?: unknown;
  /** Phase 15: live Solana connection (enables the /predict SOL preflight). */
  connection?: Connection;
  /** Reject setMyCommands when it carries `is_ephemeral` (old Bot API). */
  failEphemeralCommands?: boolean;
  /** Reject ephemeral sendMessage attempts (too-old/unsupported). */
  failEphemeral?: boolean;
  /** Reject private DMs (chat_id === from id). */
  failDm?: boolean;
}

const DM_USER_ID = 700;

function makeTelegram(options: MakeTelegramOptions): TelegramHarness {
  const calls: ApiCall[] = [];
  const warnings: string[] = [];
  let clock = 1_900_000_000_000;
  const config = options.on ? configOn() : configOff();
  const logger = {
    trace: () => {},
    debug: () => {},
    info: () => {},
    warn: (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    },
    error: (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    },
    fatal: () => {},
  };
  const deps: TelegramBotDeps = {
    mode: "polling",
    now: () => clock,
    logger,
    db: (options.db ?? fakeDb()) as TelegramBotDeps["db"],
    ...(options.prediction ? { prediction: options.prediction } : {}),
    ...(options.connection ? { connection: options.connection } : {}),
  };
  const created = createTelegramBot(config, deps);
  const bot = created.bot as unknown as TelegramHarness["bot"];
  const failEphemeralCommands = options.failEphemeralCommands ?? false;
  const failEphemeral = options.failEphemeral ?? false;
  const failDm = options.failDm ?? false;
  (
    bot as unknown as { api: { config: { use: (fn: unknown) => void } } }
  ).api.config.use(
    async (
      _prev: unknown,
      method: string,
      payload: Record<string, unknown>,
    ) => {
      calls.push({ method, payload });
      if (method === "setMyCommands") {
        const commands = (payload.commands ?? []) as Array<
          Record<string, unknown>
        >;
        if (failEphemeralCommands && commands.some((c) => c.is_ephemeral)) {
          throw {
            error_code: 400,
            description: "Bad Request: is_ephemeral is not supported",
          };
        }
        return { ok: true, result: true };
      }
      if (method === "sendMessage") {
        const ephemeral = Boolean(payload.ephemeral_message_parameters);
        if (ephemeral && payload.chat_id === DM_USER_ID) {
          // Telegram rejects ephemeral_message_parameters in a private chat
          // (chat_id === the DM user). Model that failure so the private
          // /predict confirm flow cannot silently regress to ephemeral sends.
          throw {
            error_code: 400,
            description:
              "Bad Request: ephemeral messages are not supported in this chat",
          };
        }
        if (ephemeral && failEphemeral) {
          throw {
            error_code: 400,
            description:
              "Bad Request: message can't be sent because it is too old",
          };
        }
        if (failDm && !ephemeral && payload.chat_id === DM_USER_ID) {
          throw {
            error_code: 403,
            description: "Forbidden: bot can't initiate conversation",
          };
        }
        return { ok: true, result: cannedResult(method, payload) };
      }
      return { ok: true, result: cannedResult(method, payload) };
    },
  );
  return {
    bot,
    calls,
    warnings,
    registerCommands: created.registerCommands,
    start: created.start,
    setNow: (value: number) => {
      clock = value;
    },
  };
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

/** A group command update, optionally carrying an ephemeral message context. */
function groupMessageUpdate(
  text: string,
  chatId = -1_000,
  fromId = 700,
  ephemeral = false,
) {
  return {
    update_id: 2,
    message: {
      message_id: 11,
      date: 1_900_000_000,
      chat: { id: chatId, type: "supergroup", title: "Traders" },
      from: { id: fromId, is_bot: false, first_name: "User" },
      text,
      ...(ephemeral ? { ephemeral_message_id: 9_001 } : {}),
    },
  };
}

function sendsTo(harness: TelegramHarness, chatId: number): ApiCall[] {
  return harness.calls.filter(
    (call) =>
      call.method === "sendMessage" && call.payload.chat_id === chatId,
  );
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

/** Phase 15: a minimal `Connection` whose only used method is `getBalance`. */
function fakeSolConnection(
  behavior: number | (() => Promise<number>),
): Connection {
  return {
    getBalance: async () =>
      typeof behavior === "function" ? behavior() : behavior,
  } as unknown as Connection;
}

function alertTexts(harness: TelegramHarness): string[] {
  return harness.calls
    .filter((call) => call.method === "answerCallbackQuery")
    .map((call) => String(call.payload.text ?? ""));
}

/** Drive Telegram `/predict` to the buy confirmation and return its callback id. */
async function telegramToConfirm(harness: TelegramHarness): Promise<string> {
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
  return buttonWithText(lastSend(harness), "Confirm")!.callback_data;
}

/**
 * Drive Telegram `/predict` to the market card and return the "YES $5" ticket
 * button's callback data WITHOUT tapping it.
 */
async function telegramToTicketButton(harness: TelegramHarness): Promise<string> {
  await harness.bot.init();
  await harness.bot.handleUpdate(privateMessageUpdate("/predict"));
  await harness.bot.handleUpdate(
    callbackUpdate(callbackButtons(lastSend(harness))[0]!.callback_data),
  );
  await harness.bot.handleUpdate(
    callbackUpdate(callbackButtons(lastSend(harness))[0]!.callback_data),
  );
  return buttonWithText(lastSend(harness), "YES $5")!.callback_data;
}

/** `answerCallbackQuery` calls recorded after `startIndex`, as text/showAlert. */
function answerCallsSince(
  harness: TelegramHarness,
  startIndex: number,
): Array<{ text: string; showAlert: boolean }> {
  return harness.calls
    .slice(startIndex)
    .filter((call) => call.method === "answerCallbackQuery")
    .map((call) => ({
      text: String(call.payload.text ?? ""),
      showAlert: call.payload.show_alert === true,
    }));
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

// ---------------------------------------------------------------------------
// Phase 10 — group / DM /predict observability + registration
// ---------------------------------------------------------------------------

describe("Telegram /predict delivery (Phase 10)", () => {
  test("DM /predict replies in the private chat", async () => {
    const { service } = makePrediction();
    const harness = makeTelegram({ on: true, prediction: service });
    await harness.bot.init();

    await harness.bot.handleUpdate(privateMessageUpdate("/predict"));
    const dm = sendsTo(harness, DM_USER_ID);
    expect(dm.length).toBeGreaterThanOrEqual(1);
    expect(String(dm.at(-1)?.payload.text ?? "")).toContain("Bitcoin");
  });

  test("group /predict sends one ephemeral message (no public result, no DM)", async () => {
    const { service } = makePrediction();
    const harness = makeTelegram({ on: true, prediction: service });
    await harness.bot.init();

    await harness.bot.handleUpdate(groupMessageUpdate("/predict"));
    const ephemeral = harness.calls.filter(
      (call) =>
        call.method === "sendMessage" &&
        Boolean(call.payload.ephemeral_message_parameters),
    );
    expect(ephemeral.length).toBe(1);
    const params = ephemeral[0]!.payload.ephemeral_message_parameters as {
      receiver_user_id?: number;
    };
    expect(params.receiver_user_id).toBe(DM_USER_ID);
    expect(String(ephemeral[0]!.payload.text ?? "")).toContain("Bitcoin");
    // Last row is a `x:ped:` Dismiss button (14 UTF-8 bytes → ≤64).
    const rows = (
      ephemeral[0]!.payload.reply_markup as {
        inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
      }
    ).inline_keyboard;
    expect(rows.at(-1)!.map((b) => b.text)).toEqual(["✕ Dismiss"]);
    const dismiss = rows.at(-1)![0]!.callback_data;
    expect(dismiss).toMatch(/^x:ped:[A-Za-z0-9]{8}$/);
    expect(Buffer.byteLength(dismiss, "utf8")).toBeLessThanOrEqual(64);
    // Never a persistent public prediction result, and no DM fallback needed.
    const publicSends = sendsTo(harness, -1_000).filter(
      (call) => !call.payload.ephemeral_message_parameters,
    );
    expect(publicSends).toEqual([]);
    expect(sendsTo(harness, DM_USER_ID).length).toBe(0);
  });

  test("group /predict <query> sends results ephemerally, never publicly", async () => {
    const { service } = makePrediction();
    const harness = makeTelegram({ on: true, prediction: service });
    await harness.bot.init();

    await harness.bot.handleUpdate(groupMessageUpdate("/predict bitcoin"));
    const ephemeral = harness.calls.filter(
      (call) =>
        call.method === "sendMessage" &&
        Boolean(call.payload.ephemeral_message_parameters),
    );
    expect(ephemeral.length).toBe(1);
    expect(String(ephemeral[0]!.payload.text ?? "")).toContain("Results for");
    expect(String(ephemeral[0]!.payload.text ?? "")).toContain("Bitcoin");
    const publicSends = sendsTo(harness, -1_000).filter(
      (call) => !call.payload.ephemeral_message_parameters,
    );
    expect(publicSends).toEqual([]);
  });

  test("ephemeral context replies ephemerally (no public hint)", async () => {
    const { service } = makePrediction();
    const harness = makeTelegram({ on: true, prediction: service });
    await harness.bot.init();

    await harness.bot.handleUpdate(groupMessageUpdate("/predict", -1_000, 700, true));
    const ephemeral = harness.calls.filter(
      (call) =>
        call.method === "sendMessage" &&
        Boolean(call.payload.ephemeral_message_parameters),
    );
    expect(ephemeral.length).toBe(1);
    expect(String(ephemeral[0]!.payload.text ?? "")).toContain("Bitcoin");
    expect(
      sendsTo(harness, -1_000).some((call) =>
        String(call.payload.text ?? "").includes("private chat"),
      ),
    ).toBe(false);
  });

  test("ephemeral send failure falls back to a DM (never a public result)", async () => {
    const { service } = makePrediction();
    const harness = makeTelegram({
      on: true,
      prediction: service,
      failEphemeral: true,
    });
    await harness.bot.init();

    await harness.bot.handleUpdate(groupMessageUpdate("/predict", -1_000, 700, true));
    const publicSends = sendsTo(harness, -1_000).filter(
      (call) => !call.payload.ephemeral_message_parameters,
    );
    expect(publicSends).toEqual([]);

    const dm = sendsTo(harness, DM_USER_ID);
    expect(dm.length).toBe(1);
    expect(String(dm[0]!.payload.text ?? "")).toContain("Bitcoin");
    expect(harness.warnings.join("\n")).toContain("predict ephemeral reply failed");
  });

  test("ephemeral+DM failure leaves exactly one dismissible public notice", async () => {
    const { service } = makePrediction();
    const harness = makeTelegram({
      on: true,
      prediction: service,
      failEphemeral: true,
      failDm: true,
    });
    await harness.bot.init();

    await harness.bot.handleUpdate(groupMessageUpdate("/predict"));
    const publicSends = sendsTo(harness, -1_000).filter(
      (call) => !call.payload.ephemeral_message_parameters,
    );
    expect(publicSends.length).toBe(1);
    const notice = String(publicSends[0]!.payload.text ?? "");
    expect(notice).toContain("private message");
    // Zero-leak: the public fallback never carries prediction results.
    expect(notice).not.toContain("Bitcoin");
    const rows = (
      publicSends[0]!.payload.reply_markup as {
        inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
      }
    ).inline_keyboard;
    expect(rows.at(-1)!.map((b) => b.text)).toEqual(["✕ Dismiss"]);
    expect(rows.at(-1)![0]!.callback_data).toMatch(/^x:ped:[A-Za-z0-9]{8}$/);
    expect(harness.warnings.join("\n")).toContain("predict DM delivery failed");
  });

  test("group /predict with no prediction service is disabled and observable", async () => {
    const harness = makeTelegram({ on: false });
    await harness.bot.init();
    await harness.bot.handleUpdate(groupMessageUpdate("/predict"));
    const texts = harness.calls
      .filter((call) => call.method === "sendMessage")
      .map((call) => String(call.payload.text ?? ""));
    expect(texts.some((text) => text.includes("disabled"))).toBe(true);
  });
});

describe("Telegram command registration at boot (Phase 10)", () => {
  test("registerCommands registers predict without any update", async () => {
    const { service } = makePrediction();
    const harness = makeTelegram({ on: true, prediction: service });

    await harness.registerCommands();

    const call = harness.calls.find((entry) => entry.method === "setMyCommands");
    expect(call).toBeDefined();
    const names = ((call!.payload.commands ?? []) as Array<Record<string, unknown>>).map(
      (command) => String(command.command),
    );
    expect(names).toContain("predict");
    // Boot-time registration must not require an update to arrive.
    expect(harness.calls.some((entry) => entry.method === "getUpdates")).toBe(false);
  });

  test("start() registers commands via the bounded boot path", async () => {
    const { service } = makePrediction();
    const harness = makeTelegram({ on: true, prediction: service });
    await harness.start();
    expect(harness.calls.some((entry) => entry.method === "setMyCommands")).toBe(
      true,
    );
  });

  test("setMyCommands 400 on is_ephemeral retries without it and warns", async () => {
    const { service } = makePrediction();
    const harness = makeTelegram({
      on: true,
      prediction: service,
      failEphemeralCommands: true,
    });

    await harness.registerCommands();

    const registrationCalls = harness.calls.filter(
      (entry) => entry.method === "setMyCommands",
    );
    expect(registrationCalls).toHaveLength(2);
    const first = (registrationCalls[0]!.payload.commands ?? []) as Array<
      Record<string, unknown>
    >;
    const second = (registrationCalls[1]!.payload.commands ?? []) as Array<
      Record<string, unknown>
    >;
    expect(first.some((command) => command.is_ephemeral)).toBe(true);
    expect(second.every((command) => !("is_ephemeral" in command))).toBe(true);
    expect(harness.warnings.join("\n")).toContain("without ephemeral support");
  });
});

describe("prediction wiring composition (Phase 10)", () => {
  test("enabled: the SAME prediction instance reaches both bot factories", async () => {
    const { service, calls } = makePrediction();

    // The single source of truth used by `src/index.ts`.
    const wiring = buildPredictionWiring({ enabled: true, prediction: service });
    expect(wiring.prediction).toBe(service);

    // Telegram factory consumes the fragment and calls the SAME instance.
    const tg = makeTelegram({ on: true, prediction: wiring.prediction });
    await tg.bot.init();
    await tg.bot.handleUpdate(privateMessageUpdate("/predict"));
    expect(calls.trending).toBe(1);
    expect(String(lastSend(tg)?.payload.text ?? "")).toContain("Bitcoin");

    // Discord factory consumes the fragment and calls the SAME instance.
    const { handlers } = makeDiscord({
      on: true,
      prediction: wiring.prediction,
    });
    const interaction = makeInteraction({
      commandName: "predict",
      options: makeOptions(),
    });
    await handlers.handleCommand(interaction as never);
    expect(calls.trending).toBe(2);
    expect(lastDiscordText(interaction)).toContain("Bitcoin");
  });

  test("disabled: no prediction key and both factories stay inert", async () => {
    const { service, calls } = makePrediction();

    // Even if a service were supplied, a disabled flag must not wire it.
    const wiring = buildPredictionWiring({
      enabled: false,
      prediction: service,
    });
    expect(wiring.prediction).toBeUndefined();
    expect("prediction" in wiring).toBe(false);

    const tg = makeTelegram({ on: false, prediction: wiring.prediction });
    await tg.bot.init();
    await tg.bot.handleUpdate(privateMessageUpdate("/predict"));
    expect(String(lastSend(tg)?.payload.text ?? "")).toContain("disabled");

    const { handlers } = makeDiscord({
      on: false,
      prediction: wiring.prediction,
    });
    const interaction = makeInteraction({
      commandName: "predict",
      options: makeOptions(),
    });
    await handlers.handleCommand(interaction as never);
    expect(lastDiscordText(interaction)).toContain("disabled");
    expect(calls.trending).toBe(0);
  });

  // Backstop: a full `start()` runtime test would bind DB/RPC/HTTP, so the
  // index→helper edge is asserted statically while the helper→factories edge
  // above is a real runtime test.
  test("src/index.ts spreads the shared wiring into BOTH factories (static backstop)", async () => {
    const source = await Bun.file(`${ROOT}/src/index.ts`).text();
    expect(source).toContain("createMarketFromSpec");
    expect(source).toContain("buildPredictionWiring");
    // Built once from the flag + the single shared service.
    expect(source).toContain("enabled: config.JUP_PREDICT_ENABLED");

    const tgStart = source.indexOf("createTelegramBot(config");
    const tgEnd = source.indexOf("authorityOps:", tgStart);
    expect(tgStart).toBeGreaterThan(-1);
    expect(tgEnd).toBeGreaterThan(tgStart);
    expect(source.slice(tgStart, tgEnd)).toContain("...predictionWiring");

    const dcStart = source.indexOf("createDiscordBot(");
    const dcEnd = source.indexOf("claimWinnings: (request)", dcStart);
    expect(dcStart).toBeGreaterThan(-1);
    expect(dcEnd).toBeGreaterThan(dcStart);
    expect(source.slice(dcStart, dcEnd)).toContain("...predictionWiring");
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
    // Private-DM ticket: a normal HTML message (never an ephemeral send, which
    // Telegram rejects in a private chat) that still carries the actions.
    expect(ticket?.payload.chat_id).toBe(DM_USER_ID);
    expect(ticket?.payload.ephemeral_message_parameters).toBeUndefined();
    expect(ticket?.payload.parse_mode).toBe("HTML");
    expect(String(ticket?.payload.text ?? "")).toContain("Confirm prediction buy");
    expect(String(ticket?.payload.text ?? "")).toContain("SOL network fee");
    const confirm = buttonWithText(ticket, "Confirm");
    const cancel = buttonWithText(ticket, "Cancel");
    expect(confirm?.callback_data.startsWith("j:")).toBe(true);
    expect(cancel?.callback_data.startsWith("j:")).toBe(true);
    const actionButtons = callbackButtons(ticket).filter(
      (b) => b.text.includes("Confirm") || b.text.includes("Cancel"),
    );
    expect(actionButtons.length).toBe(2);
    expect(actionButtons.every((b) => b.callback_data.startsWith("j:"))).toBe(
      true,
    );
    // The private path never consults or trips the group-only breaker.
    expect(harness.warnings.join("\n")).not.toContain("breaker tripped");

    await harness.bot.handleUpdate(callbackUpdate(confirm!.callback_data));
    expect(calls.prepare).toBe(1);
    expect(calls.submit).toBe(1);
    // No ephemeral message exists in the private DM, so nothing is deleted.
    expect(harness.calls.some((c) => c.method === "deleteEphemeralMessage")).toBe(false);
    expect(String(lastSend(harness)?.payload.text ?? "")).toContain("Prediction order submitted");
    expect(String(lastSend(harness)?.payload.text ?? "")).toContain("solscan.io/tx/Sig111");

    // Second tap is expired: no duplicate execution.
    await harness.bot.handleUpdate(callbackUpdate(confirm!.callback_data));
    expect(calls.submit).toBe(1);
  });

  test("cancel in a private DM leaves no ephemeral quote and never executes", async () => {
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
    // Private DM: no ephemeral message was created, so none is deleted.
    expect(harness.calls.some((c) => c.method === "deleteEphemeralMessage")).toBe(false);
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

  // --- Phase 15: user-paid SOL preflight --------------------------------

  test("0-SOL buy is blocked with the exact gas message and 0 Jupiter mutations", async () => {
    const { service, calls } = makePrediction();
    const harness = makeTelegram({
      on: true,
      prediction: service,
      connection: fakeSolConnection(0),
    });
    const confirm = await telegramToConfirm(harness);
    const marketsBeforeConfirm = calls.markets;
    await harness.bot.handleUpdate(callbackUpdate(confirm));

    expect(calls.markets).toBe(marketsBeforeConfirm);
    expect(calls.prepare).toBe(0);
    expect(calls.submit).toBe(0);
    expect(alertTexts(harness)).toContain(PREDICT_MIN_SOL_MESSAGE);
  });

  test("0-SOL claim is blocked with the exact gas message and 0 Jupiter mutations", async () => {
    const { service, calls } = makePrediction({
      positions: [position({ claimable: true, claimed: false })],
    });
    const harness = makeTelegram({
      on: true,
      prediction: service,
      connection: fakeSolConnection(0),
    });
    await harness.bot.init();
    await harness.bot.handleUpdate(privateMessageUpdate("/portfolio"));
    const claim = callbackButtons(lastSend(harness)).find((b) =>
      b.text.includes("Claim"),
    )!;
    await harness.bot.handleUpdate(callbackUpdate(claim.callback_data));

    expect(calls.claim).toBe(0);
    expect(calls.close).toBe(0);
    expect(calls.submit).toBe(0);
    expect(alertTexts(harness)).toContain(PREDICT_MIN_SOL_MESSAGE);
  });

  test("0-SOL sell is blocked with the exact gas message and 0 build/submit", async () => {
    const { service, calls } = makePrediction({
      positions: [position({ claimable: true, claimed: false })],
    });
    const harness = makeTelegram({
      on: true,
      prediction: service,
      connection: fakeSolConnection(0),
    });
    await harness.bot.init();
    await harness.bot.handleUpdate(privateMessageUpdate("/portfolio"));
    const sell = callbackButtons(lastSend(harness)).find((b) =>
      b.text.includes("Sell"),
    )!;
    await harness.bot.handleUpdate(callbackUpdate(sell.callback_data));

    expect(calls.close).toBe(0);
    expect(calls.claim).toBe(0);
    expect(calls.submit).toBe(0);
    expect(alertTexts(harness)).toContain(PREDICT_MIN_SOL_MESSAGE);
  });

  test("funded wallet proceeds through the buy (preflight does not block)", async () => {
    const { service, calls } = makePrediction();
    const harness = makeTelegram({
      on: true,
      prediction: service,
      connection: fakeSolConnection(5_000_000),
    });
    const confirm = await telegramToConfirm(harness);
    await harness.bot.handleUpdate(callbackUpdate(confirm));

    expect(calls.prepare).toBe(1);
    expect(calls.submit).toBe(1);
    expect(alertTexts(harness)).not.toContain(PREDICT_MIN_SOL_MESSAGE);
    expect(String(lastSend(harness)?.payload.text ?? "")).toContain(
      "Prediction order submitted",
    );
  });

  test("balance-read error fails closed with a retry message", async () => {
    const { service, calls } = makePrediction();
    const harness = makeTelegram({
      on: true,
      prediction: service,
      connection: fakeSolConnection(async () => {
        throw new Error("rpc down");
      }),
    });
    const confirm = await telegramToConfirm(harness);
    await harness.bot.handleUpdate(callbackUpdate(confirm));

    expect(calls.prepare).toBe(0);
    expect(calls.submit).toBe(0);
    expect(alertTexts(harness)).toContain(PREDICT_SOL_READ_FAILED_MESSAGE);
  });
});

// ---------------------------------------------------------------------------
// Telegram single-ack contract (callback query answered exactly once)
// ---------------------------------------------------------------------------

describe("Telegram /predict single-ack contract", () => {
  test("0-SOL buy: exactly one gas alert, no Jupiter mutations, no new market fetch", async () => {
    const { service, calls } = makePrediction();
    const harness = makeTelegram({
      on: true,
      prediction: service,
      connection: fakeSolConnection(0),
    });
    const confirm = await telegramToConfirm(harness);
    const marketsBefore = calls.markets;
    harness.calls.length = 0;
    await harness.bot.handleUpdate(callbackUpdate(confirm));

    const answers = answerCallsSince(harness, 0);
    expect(answers.length).toBe(1);
    expect(answers[0]).toEqual({
      text: PREDICT_MIN_SOL_MESSAGE,
      showAlert: true,
    });
    expect(answers.some((a) => a.text === "Submitting…")).toBe(false);
    expect(calls.prepare).toBe(0);
    expect(calls.submit).toBe(0);
    expect(calls.markets).toBe(marketsBefore);
  });

  test("funded buy: prepare error keeps one Submitting… ack and DMs the error", async () => {
    const { service, calls } = makePrediction({
      prepareError: new JupPredictError(
        "EXECUTE_FAILED",
        "Jupiter prepare failed",
      ),
    });
    const harness = makeTelegram({
      on: true,
      prediction: service,
      connection: fakeSolConnection(5_000_000),
    });
    const confirm = await telegramToConfirm(harness);
    harness.calls.length = 0;
    await harness.bot.handleUpdate(callbackUpdate(confirm));

    const answers = answerCallsSince(harness, 0);
    expect(answers.length).toBe(1);
    expect(answers[0]).toEqual({ text: "Submitting…", showAlert: false });
    expect(calls.prepare).toBe(1);
    expect(calls.submit).toBe(0);
    const dms = sendsTo(harness, DM_USER_ID);
    expect(dms.length).toBe(1);
    expect(String(dms[0]?.payload.text ?? "")).toContain(
      "Jupiter prepare failed",
    );
    expect(answers.some((a) => a.text === "Jupiter prepare failed")).toBe(false);
  });

  test("funded buy: submit error keeps one Submitting… ack and DMs the error", async () => {
    const { service, calls } = makePrediction({
      submitError: new JupPredictError("EXECUTE_FAILED", "Jupiter submit failed"),
    });
    const harness = makeTelegram({
      on: true,
      prediction: service,
      connection: fakeSolConnection(5_000_000),
    });
    const confirm = await telegramToConfirm(harness);
    harness.calls.length = 0;
    await harness.bot.handleUpdate(callbackUpdate(confirm));

    const answers = answerCallsSince(harness, 0);
    expect(answers.length).toBe(1);
    expect(answers[0]).toEqual({ text: "Submitting…", showAlert: false });
    expect(calls.submit).toBe(1);
    const dms = sendsTo(harness, DM_USER_ID);
    expect(dms.length).toBe(1);
    expect(String(dms[0]?.payload.text ?? "")).toContain(
      "Jupiter submit failed",
    );
  });

  test("0-SOL claim: exactly one gas alert, no claim/close/submit", async () => {
    const { service, calls } = makePrediction({
      positions: [position({ claimable: true, claimed: false })],
    });
    const harness = makeTelegram({
      on: true,
      prediction: service,
      connection: fakeSolConnection(0),
    });
    await harness.bot.init();
    await harness.bot.handleUpdate(privateMessageUpdate("/portfolio"));
    const claim = callbackButtons(lastSend(harness)).find((b) =>
      b.text.includes("Claim"),
    )!;
    harness.calls.length = 0;
    await harness.bot.handleUpdate(callbackUpdate(claim.callback_data));

    const answers = answerCallsSince(harness, 0);
    expect(answers.length).toBe(1);
    expect(answers[0]).toEqual({
      text: PREDICT_MIN_SOL_MESSAGE,
      showAlert: true,
    });
    expect(answers.some((a) => a.text === "Claiming…")).toBe(false);
    expect(calls.claim).toBe(0);
    expect(calls.close).toBe(0);
    expect(calls.submit).toBe(0);
  });

  test("0-SOL sell: exactly one gas alert, no close/claim/submit", async () => {
    const { service, calls } = makePrediction({
      positions: [position({ claimable: true, claimed: false })],
    });
    const harness = makeTelegram({
      on: true,
      prediction: service,
      connection: fakeSolConnection(0),
    });
    await harness.bot.init();
    await harness.bot.handleUpdate(privateMessageUpdate("/portfolio"));
    const sell = callbackButtons(lastSend(harness)).find((b) =>
      b.text.includes("Sell"),
    )!;
    harness.calls.length = 0;
    await harness.bot.handleUpdate(callbackUpdate(sell.callback_data));

    const answers = answerCallsSince(harness, 0);
    expect(answers.length).toBe(1);
    expect(answers[0]).toEqual({
      text: PREDICT_MIN_SOL_MESSAGE,
      showAlert: true,
    });
    expect(answers.some((a) => a.text === "Selling…")).toBe(false);
    expect(calls.close).toBe(0);
    expect(calls.claim).toBe(0);
    expect(calls.submit).toBe(0);
  });

  test("funded claim: build error keeps one Claiming… ack and DMs the error", async () => {
    const { service, calls } = makePrediction({
      positions: [position({ claimable: true, claimed: false })],
      claimError: new JupPredictError("EXECUTE_FAILED", "Claim build failed"),
    });
    const harness = makeTelegram({
      on: true,
      prediction: service,
      connection: fakeSolConnection(5_000_000),
    });
    await harness.bot.init();
    await harness.bot.handleUpdate(privateMessageUpdate("/portfolio"));
    const claim = callbackButtons(lastSend(harness)).find((b) =>
      b.text.includes("Claim"),
    )!;
    harness.calls.length = 0;
    await harness.bot.handleUpdate(callbackUpdate(claim.callback_data));

    const answers = answerCallsSince(harness, 0);
    expect(answers.length).toBe(1);
    expect(answers[0]).toEqual({ text: "Claiming…", showAlert: false });
    expect(calls.claim).toBe(1);
    expect(calls.submit).toBe(0);
    const dms = sendsTo(harness, DM_USER_ID);
    expect(dms.length).toBe(1);
    expect(String(dms[0]?.payload.text ?? "")).toContain("Claim build failed");
    expect(answers.some((a) => a.text === "Claim build failed")).toBe(false);
  });

  test("funded sell: build error keeps one Selling… ack and DMs the error", async () => {
    const { service, calls } = makePrediction({
      positions: [position({ claimable: true, claimed: false })],
      closeError: new JupPredictError("EXECUTE_FAILED", "Sell build failed"),
    });
    const harness = makeTelegram({
      on: true,
      prediction: service,
      connection: fakeSolConnection(5_000_000),
    });
    await harness.bot.init();
    await harness.bot.handleUpdate(privateMessageUpdate("/portfolio"));
    const sell = callbackButtons(lastSend(harness)).find((b) =>
      b.text.includes("Sell"),
    )!;
    harness.calls.length = 0;
    await harness.bot.handleUpdate(callbackUpdate(sell.callback_data));

    const answers = answerCallsSince(harness, 0);
    expect(answers.length).toBe(1);
    expect(answers[0]).toEqual({ text: "Selling…", showAlert: false });
    expect(calls.close).toBe(1);
    expect(calls.submit).toBe(0);
    const dms = sendsTo(harness, DM_USER_ID);
    expect(dms.length).toBe(1);
    expect(String(dms[0]?.payload.text ?? "")).toContain("Sell build failed");
    expect(answers.some((a) => a.text === "Sell build failed")).toBe(false);
  });

  test("expired buy token: exactly one expiry alert, no Jupiter mutations", async () => {
    const { service, calls } = makePrediction();
    const harness = makeTelegram({ on: true, prediction: service });
    const confirm = await telegramToConfirm(harness);
    harness.setNow(1_900_000_000_000 + 60_001);
    harness.calls.length = 0;
    await harness.bot.handleUpdate(callbackUpdate(confirm));

    const answers = answerCallsSince(harness, 0);
    expect(answers.length).toBe(1);
    expect(answers[0]).toEqual({
      text: "This quote expired. Open /predict again.",
      showAlert: true,
    });
    expect(calls.prepare).toBe(0);
    expect(calls.submit).toBe(0);
  });

  test("expired ticket token: exactly one expiry alert, no market fetch, no ticket", async () => {
    const { service, calls } = makePrediction();
    const harness = makeTelegram({ on: true, prediction: service });
    const yes5 = await telegramToTicketButton(harness);
    // Count only getMarket calls made by the fired callback (browsing already
    // fetched the market while reaching the card).
    calls.markets = 0;
    harness.setNow(1_900_000_000_000 + 120_001);
    harness.calls.length = 0;
    await harness.bot.handleUpdate(callbackUpdate(yes5));

    const answers = answerCallsSince(harness, 0);
    expect(answers.length).toBe(1);
    expect(answers[0]).toEqual({
      text: "This quote expired. Open /predict again.",
      showAlert: true,
    });
    expect(calls.markets).toBe(0);
    expect(
      sendsTo(harness, DM_USER_ID).some((s) =>
        String(s.payload.text ?? "").includes("Confirm prediction buy"),
      ),
    ).toBe(false);
  });

  test("ticket cap guard: exactly one cap alert and no ticket", async () => {
    const { service } = makePrediction();
    const harness = makeTelegram({
      on: true,
      prediction: service,
      db: fakeDb({ ...USER_ROW, maxTxUsdcE6: 1_000_000n }),
    });
    const yes5 = await telegramToTicketButton(harness);
    harness.calls.length = 0;
    await harness.bot.handleUpdate(callbackUpdate(yes5));

    const answers = answerCallsSince(harness, 0);
    expect(answers.length).toBe(1);
    expect(answers[0]?.showAlert).toBe(true);
    expect(answers[0]?.text).toContain("per-transaction cap");
    expect(
      sendsTo(harness, DM_USER_ID).some((s) =>
        String(s.payload.text ?? "").includes("Confirm prediction buy"),
      ),
    ).toBe(false);
  });

  test("ticket success: exactly one quiet ack and a Confirm/Cancel ticket", async () => {
    const { service } = makePrediction();
    const harness = makeTelegram({ on: true, prediction: service });
    const yes5 = await telegramToTicketButton(harness);
    harness.calls.length = 0;
    await harness.bot.handleUpdate(callbackUpdate(yes5));

    const answers = answerCallsSince(harness, 0);
    expect(answers.length).toBe(1);
    expect(answers[0]).toEqual({ text: "", showAlert: false });
    const ticket = lastSend(harness);
    expect(String(ticket?.payload.text ?? "")).toContain(
      "Confirm prediction buy",
    );
    expect(callbackButtons(ticket).some((b) => b.text.includes("Confirm"))).toBe(
      true,
    );
    expect(callbackButtons(ticket).some((b) => b.text.includes("Cancel"))).toBe(
      true,
    );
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
  connection?: Connection;
}): { handlers: ReturnType<typeof createDiscordBot>["handlers"] } {
  const deps: DiscordBotDeps = {
    config: options.on ? configOn() : configOff(),
    db: fakeDb() as unknown as DiscordBotDeps["db"],
    client: fakeClient() as unknown as DiscordBotDeps["client"],
    now: () => 1_900_000_000_000,
    autoLogin: false,
    ...(options.prediction ? { prediction: options.prediction } : {}),
    ...(options.connection ? { connection: options.connection } : {}),
  };
  return { handlers: createDiscordBot(deps).handlers };
}

function lastDiscordText(interaction: FakeInteraction): string {
  const call = [...interaction.editReplyCalls, ...interaction.replyCalls].at(-1);
  return String(call?.content ?? "");
}

/** Phase 15: includes ephemeral follow-ups (predict receipts use followUp). */
function lastDiscordAnyText(interaction: FakeInteraction): string {
  const call = [
    ...interaction.editReplyCalls,
    ...interaction.replyCalls,
    ...interaction.followUpCalls,
  ].at(-1);
  return String(call?.content ?? "");
}

function lastDiscordComponents(
  interaction: FakeInteraction,
): unknown[] | undefined {
  const call = [...interaction.editReplyCalls, ...interaction.replyCalls].at(-1);
  return call?.components as unknown[] | undefined;
}

/** Phase 15: find a Discord button custom id by its visible label. */
function discordButtonIdByLabel(
  rows: unknown[] | undefined,
  needle: string,
): string | undefined {
  for (const row of rows ?? []) {
    const components =
      (row as { components?: unknown[] }).components ?? [];
    for (const component of components) {
      const data = (component as {
        data?: { label?: unknown; custom_id?: unknown };
      }).data;
      if (
        typeof data?.label === "string" &&
        data.label.includes(needle) &&
        typeof data.custom_id === "string"
      ) {
        return data.custom_id;
      }
    }
  }
  return undefined;
}

/** Phase 15: drive Discord `/predict` to the buy confirmation id. */
async function discordToConfirm(
  handlers: ReturnType<typeof createDiscordBot>["handlers"],
): Promise<string> {
  const start = makeInteraction({
    commandName: "predict",
    options: makeOptions(),
  });
  await handlers.handleCommand(start as never);
  const event = makeInteraction({
    customId: extractCustomIds(lastDiscordComponents(start))[0]!,
  });
  await handlers.handleButton(event as never);
  const market = makeInteraction({
    customId: extractCustomIds(lastDiscordComponents(event))[0]!,
  });
  await handlers.handleButton(market as never);
  const ticket = makeInteraction({
    customId: extractCustomIds(lastDiscordComponents(market))[0]!,
  });
  await handlers.handleButton(ticket as never);
  return extractCustomIds(lastDiscordComponents(ticket))[0]!;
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

  // --- Phase 15: user-paid SOL preflight --------------------------------

  test("0-SOL Discord buy is blocked with the exact gas message and 0 mutations", async () => {
    const { service, calls } = makePrediction();
    const { handlers } = makeDiscord({
      on: true,
      prediction: service,
      connection: fakeSolConnection(0),
    });
    const confirmId = await discordToConfirm(handlers);
    const marketsBeforeConfirm = calls.markets;
    const confirm = makeInteraction({ customId: confirmId });
    await handlers.handleButton(confirm as never);

    expect(calls.markets).toBe(marketsBeforeConfirm);
    expect(calls.prepare).toBe(0);
    expect(calls.submit).toBe(0);
    expect(lastDiscordAnyText(confirm)).toContain(PREDICT_MIN_SOL_MESSAGE);
  });

  test("funded Discord buy proceeds and a balance-read error fails closed", async () => {
    const funded = makePrediction();
    const fundedHandlers = makeDiscord({
      on: true,
      prediction: funded.service,
      connection: fakeSolConnection(5_000_000),
    });
    const fundedConfirm = makeInteraction({
      customId: await discordToConfirm(fundedHandlers.handlers),
    });
    await fundedHandlers.handlers.handleButton(fundedConfirm as never);
    expect(funded.calls.prepare).toBe(1);
    expect(funded.calls.submit).toBe(1);
    const fundedReceipt = [
      ...fundedConfirm.followUpCalls,
      ...fundedConfirm.replyCalls,
      ...fundedConfirm.editReplyCalls,
    ].at(-1);
    expect(String(fundedReceipt?.content ?? "")).toContain(
      "Prediction order submitted",
    );

    const failing = makePrediction();
    const failingHandlers = makeDiscord({
      on: true,
      prediction: failing.service,
      connection: fakeSolConnection(async () => {
        throw new Error("rpc down");
      }),
    });
    const failingConfirm = makeInteraction({
      customId: await discordToConfirm(failingHandlers.handlers),
    });
    await failingHandlers.handlers.handleButton(failingConfirm as never);
    expect(failing.calls.prepare).toBe(0);
    expect(failing.calls.submit).toBe(0);
    expect(lastDiscordAnyText(failingConfirm)).toContain(
      PREDICT_SOL_READ_FAILED_MESSAGE,
    );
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

  test("0-SOL Discord claim is blocked with the exact gas message and 0 mutations", async () => {
    const { service, calls } = makePrediction({
      positions: [position({ claimable: true, claimed: false })],
    });
    const { handlers } = makeDiscord({
      on: true,
      prediction: service,
      connection: fakeSolConnection(0),
    });
    const portfolio = makeInteraction({ commandName: "portfolio" });
    await handlers.handleCommand(portfolio as never);

    const claimId = discordButtonIdByLabel(
      lastDiscordComponents(portfolio),
      "Claim",
    );
    expect(claimId).toBeTruthy();
    const claim = makeInteraction({ customId: claimId! });
    await handlers.handleButton(claim as never);

    expect(calls.claim).toBe(0);
    expect(calls.close).toBe(0);
    expect(calls.submit).toBe(0);
    expect(lastDiscordText(claim)).toContain(PREDICT_MIN_SOL_MESSAGE);
  });

  test("0-SOL Discord sell is blocked with the exact gas message and 0 build/submit", async () => {
    const { service, calls } = makePrediction({
      positions: [position({ claimable: true, claimed: false })],
    });
    const { handlers } = makeDiscord({
      on: true,
      prediction: service,
      connection: fakeSolConnection(0),
    });
    const portfolio = makeInteraction({ commandName: "portfolio" });
    await handlers.handleCommand(portfolio as never);

    const sellId = discordButtonIdByLabel(
      lastDiscordComponents(portfolio),
      "Sell",
    );
    expect(sellId).toBeTruthy();
    const sell = makeInteraction({ customId: sellId! });
    await handlers.handleButton(sell as never);

    expect(calls.close).toBe(0);
    expect(calls.claim).toBe(0);
    expect(calls.submit).toBe(0);
    expect(lastDiscordText(sell)).toContain(PREDICT_MIN_SOL_MESSAGE);
  });
});

// ---------------------------------------------------------------------------
// BisonFi bot defense (Phase 19)
// ---------------------------------------------------------------------------

describe("BisonFi bot defense", () => {
  test("Telegram /portfolio omits BisonFi positions and renders no Sell/Claim", async () => {
    const { service } = makePrediction({
      positions: [
        position({ pubkey: "P1", positionPubkey: "P1", claimed: true }),
        position({
          pubkey: "P2",
          positionPubkey: "P2",
          provider: "bisonfi",
          claimable: true,
          marketMetadata: { title: "BISON PROVIDER TITLE" },
        }),
        position({
          pubkey: "P3",
          positionPubkey: "P3",
          marketId: "BISON-9",
          claimable: true,
          marketMetadata: { title: "BISON MARKET TITLE" },
        }),
      ],
    });
    const harness = makeTelegram({ on: true, prediction: service });
    await harness.bot.init();
    await harness.bot.handleUpdate(privateMessageUpdate("/portfolio"));

    const reply = lastSend(harness);
    const text = String(reply?.payload.text ?? "");
    expect(text).toContain("Prediction (1)");
    expect(text).not.toContain("BISON PROVIDER TITLE");
    expect(text).not.toContain("BISON MARKET TITLE");
    const buttons = callbackButtons(reply);
    expect(buttons.filter((b) => b.callback_data.startsWith("j:"))).toHaveLength(0);
    expect(buttons.some((b) => b.text.includes("Sell") || b.text.includes("Claim"))).toBe(
      false,
    );
  });

  test("Telegram claim callback with a BISON- position id shows the unsupported notice", async () => {
    const { service, calls } = makePrediction({
      positions: [
        position({
          pubkey: "P1",
          positionPubkey: "BISON-7",
          claimable: true,
          claimed: false,
        }),
      ],
    });
    const harness = makeTelegram({ on: true, prediction: service });
    await harness.bot.init();
    await harness.bot.handleUpdate(privateMessageUpdate("/portfolio"));
    const claim = callbackButtons(lastSend(harness)).find((b) =>
      b.text.includes("Claim"),
    )!;
    expect(claim).toBeDefined();
    await harness.bot.handleUpdate(callbackUpdate(claim.callback_data));

    expect(alertTexts(harness)).toContain("This position is not supported.");
    expect(calls.claim).toBe(0);
    expect(calls.close).toBe(0);
    expect(calls.submit).toBe(0);
  });

  test("Discord /portfolio omits BisonFi positions and renders no Sell/Claim", async () => {
    const { service } = makePrediction({
      positions: [
        position({ pubkey: "P1", positionPubkey: "P1", claimed: true }),
        position({
          pubkey: "P2",
          positionPubkey: "P2",
          provider: "bisonfi",
          claimable: true,
          marketMetadata: { title: "BISON PROVIDER TITLE" },
        }),
        position({
          pubkey: "P3",
          positionPubkey: "P3",
          marketId: "BISON-9",
          claimable: true,
          marketMetadata: { title: "BISON MARKET TITLE" },
        }),
      ],
    });
    const { handlers } = makeDiscord({ on: true, prediction: service });
    const portfolio = makeInteraction({ commandName: "portfolio" });
    await handlers.handleCommand(portfolio as never);

    const text = lastDiscordText(portfolio);
    expect(text).toContain("Prediction (1)");
    expect(text).not.toContain("BISON PROVIDER TITLE");
    expect(text).not.toContain("BISON MARKET TITLE");
    expect(discordButtonIdByLabel(lastDiscordComponents(portfolio), "Claim")).toBeUndefined();
    expect(discordButtonIdByLabel(lastDiscordComponents(portfolio), "Sell")).toBeUndefined();
  });

  test("Discord sell callback with a BISON- position id shows the unsupported notice", async () => {
    const { service, calls } = makePrediction({
      positions: [
        position({
          pubkey: "P1",
          positionPubkey: "BISON-7",
          claimable: true,
          claimed: false,
        }),
      ],
    });
    const { handlers } = makeDiscord({ on: true, prediction: service });
    const portfolio = makeInteraction({ commandName: "portfolio" });
    await handlers.handleCommand(portfolio as never);

    const sellId = discordButtonIdByLabel(
      lastDiscordComponents(portfolio),
      "Sell",
    );
    expect(sellId).toBeTruthy();
    const sell = makeInteraction({ customId: sellId! });
    await handlers.handleButton(sell as never);

    expect(lastDiscordText(sell)).toContain("This position is not supported.");
    expect(calls.close).toBe(0);
    expect(calls.claim).toBe(0);
    expect(calls.submit).toBe(0);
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

  // Phase 13 prohibited files + invariant/authorized-change files. A SHA-256
  // content guard fails on ANY change (committed or uncommitted), independent
  // of working-tree/HEAD state. `src/core/pythCreateSpec.ts` is explicitly
  // allowed to change in Phase 10 and is NOT protected here.
  //
  // Phase 19 reverts the Phase 12 comment-only edit to `src/core/canonical.ts`:
  // its quick-bet doc comments return to `$10/$25/$50/$100` (logic unchanged),
  // and the hash below is re-pinned to the Phase 19 content.
  //
  // Phase 13 re-pins the two files the approved Phase 13 plan authorizes
  // changing: `src/core/pmamm.ts` (adds `markLpPositionsWithdrawnForUser` +
  // pre-resolution-only doc on `withdrawLiquidity`) and `src/core/autoClaim.ts`
  // (adds post-resolution `claimLpResiduals → claimWinnings` settlement). Their
  // hash entries are re-pinned to the Phase 13 content-addressed baseline and
  // both are excluded from the pre-commit "diff vs HEAD" gate — they are
  // uncommitted authorized edits, so the diff gate would always fail. Their
  // exact content is still enforced byte-for-byte by the hash test above.
  //
  // `src/core/jupPredict.ts` (a Phase 13 prohibited file) is additionally
  // hash-locked here so all five prohibited files are covered by this guard.
  //
  // Phase 14 re-pins the two files the approved Phase 14 plan authorizes
  // changing: `src/core/pmamm.ts` (reliable LP ledger persistence +
  // `countActiveCohosts`) and `src/workers/cardBroadcaster.ts` (batched
  // `Co-hosts: N` distinct-count aggregate). Both are re-pinned to their
  // Phase 14 content-addressed baseline and excluded from the pre-commit
  // "diff vs HEAD" gate (they are uncommitted authorized edits), while their
  // exact bytes stay enforced by the hash test above. The five prohibited
  // files remain in BOTH the hash guard and the diff gate.
  //
  // Phase 15 re-pins the two files the approved Phase 15 plan authorizes
  // changing: `src/core/pmamm.ts` (valid deposit tx: 1.4M CU, priority fee,
  // ATA create, conditional LpPosition rent funding, guarded ledger/error
  // handling) and `src/core/autoClaim.ts` (imports the shared
  // `safeErrorMessage`). Their hashes are updated above; both remain in
  // `UNCOMMITTED_AUTHORIZED`, so the five prohibited files stay double-gated.
  //
  // Phase 18 authorizes the signer-guard change in `src/core/jupPredict.ts`
  // (previously a prohibited file): `signAndSubmitJupTx` now accepts an
  // already pre-signed external required signer while still failing closed on
  // any unsigned external slot.
  //
  // Phase 19 re-edits both `src/core/jupPredict.ts` (BisonFi provider filter +
  // hard guards) and `src/core/canonical.ts` (quick-bet comment revert). Their
  // hashes above are re-pinned to the Phase 19 content and both stay in
  // `UNCOMMITTED_AUTHORIZED` while these edits are uncommitted, so the pre-commit
  // "diff vs HEAD" gate does not fail. Exact bytes remain hash-enforced by the
  // sha256 test above. Remove `src/core/jupPredict.ts` and `src/core/canonical.ts`
  // from `UNCOMMITTED_AUTHORIZED` after the Phase 19 commit to restore
  // double-gating.
  const PROTECTED_FILE_HASHES: Record<string, string> = {
    "src/db/schema.ts":
      "908ff7a497e98a77a837405dd1ae8388ab2328e937940306b146a9738fe5c11b",
    "package.json":
      "1765e3131180564658a834eddb7fe49de7496de25c627300598bc0888a7c9f59",
    "bun.lock":
      "349552a1969942778d2f3d9a3025dd1537a79c6d626d22dfe68ee462953e8e52",
    "src/core/pmamm.ts":
      "53f1b9ba4cbc1c85a84ac6ce83094401a483e84753fa4f3faafe961b53ef9e9a",
    "src/workers/cardBroadcaster.ts":
      "04c1bdb330ac9daba306354f3cd143d61aec8e6949d9ad91cf18b3a5dab1a1f8",
    "src/workers/pythResolver.ts":
      "f6ae630e08c7dd77808d4065cc1ae673647d06075dfa8da4bb331e060b9c24a3",
    "src/core/autoClaim.ts":
      "ff70b54dee24b065158324170ee6eaf30a84647648b29d887b3f0f9c15be80c9",
    "src/core/canonical.ts":
      "b814f2868a97795d8db0b7f5e51147333f9e5c8fb92b825fb4bdbb13a59aaeb7",
    "src/core/jupPredict.ts":
      "c01666d31350c0f937c2e3a4e9333dddb8239bdc22fe5f64a04fb5f729816e42",
  };

  // Files intentionally modified in the uncommitted working tree by their
  // authorized phases are excluded from the pre-commit "diff vs HEAD" gate;
  // their exact content is still enforced byte-for-byte by the hash test above:
  //   - canonical.ts       : Phase 12 comment-only edit,
  //   - pmamm.ts           : Phase 13 + Phase 14 authorized edits,
  //   - autoClaim.ts       : Phase 13 authorized edit,
  //   - cardBroadcaster.ts : Phase 14 authorized edit,
  //   - jupPredict.ts      : Phase 18 signer-guard edit.
  const UNCOMMITTED_AUTHORIZED = new Set([
    "src/core/canonical.ts",
    "src/core/pmamm.ts",
    "src/core/autoClaim.ts",
    "src/workers/cardBroadcaster.ts",
    "src/core/jupPredict.ts",
  ]);
  const DIFF_VS_HEAD_TARGETS = Object.keys(PROTECTED_FILE_HASHES).filter(
    (file) => !UNCOMMITTED_AUTHORIZED.has(file),
  );

  test("prohibited files are byte-identical to the Stage A baseline (sha256)", async () => {
    expect(Object.keys(PROTECTED_FILE_HASHES)).toHaveLength(9);
    const offenders: Array<{ file: string; expected: string; actual: string }> =
      [];
    for (const [file, expected] of Object.entries(PROTECTED_FILE_HASHES)) {
      const bytes = await Bun.file(`${ROOT}/${file}`).arrayBuffer();
      const actual = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
      if (actual !== expected) offenders.push({ file, expected, actual });
    }
    expect(offenders).toEqual([]);
  });

  test("prohibited files have no working-tree diff vs HEAD", () => {
    const proc = Bun.spawnSync(
      [
        "git",
        "-C",
        ROOT,
        "diff",
        "--name-only",
        "HEAD",
        "--",
        ...DIFF_VS_HEAD_TARGETS,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(proc.exitCode).toBe(0);
    expect(proc.stdout.toString().trim()).toBe("");
  });

  test("Phase 7 feed source is preserved", () => {
    // `pythFeeds.ts` is untouched by Phase 10. `pythCreateSpec.ts` is owned by
    // Phase 10 (natural PRICE_PYTH + SOCIAL parsing) and is allowed to change.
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
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(proc.exitCode).toBe(0);
    expect(proc.stdout.toString().trim()).toBe("");
  });
});
