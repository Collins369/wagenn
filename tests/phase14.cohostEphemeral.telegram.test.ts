/**
 * Phase 14 — Telegram ephemeral Co-Host panel, presets, custom DM amount,
 * import isolation, and receiver-bound Dismiss.
 *
 * Strictly offline: a grammY `bot.api.config.use` transformer (zero network)
 * plus a table-aware fake Drizzle client and injected depositor/balance seams.
 * Proves:
 *   - `[ 💧 Co-Host ]` opens a private ephemeral panel with filtered presets,
 *     a custom-amount entry, and a receiver-bound Dismiss;
 *   - a numeric custom amount is consumed BEFORE import parsing;
 *   - non-numeric input stays in the amount prompt and never hits import;
 *   - Co-Host and Import prompt states are mutually exclusive;
 *   - Dismiss works for the tapper and rejects other users;
 *   - every pre-flight rejection spends 0 deposit calls / 0 DB writes;
 *   - a successful deposit refreshes the market and sends a private receipt.
 */
import { describe, expect, test } from "bun:test";

import { loadConfig } from "../src/config";
import { createTelegramBot, type TelegramBotDeps } from "../src/bots/telegram";
import {
  groupSyndications,
  lpPositions,
  users,
} from "../src/db/schema";

const MINIMAL_ENV = {
  DATABASE_URL: "postgresql://user:pass@localhost:5432/wagenn",
  HELIUS_RPC_URL: "https://mainnet.helius-rpc.com/?api_key=test-key",
  HELIUS_WS_URL: "wss://mainnet.helius-rpc.com/?api_key=test-key",
  TG_BOT_TOKEN: "123456:TEST-TOKEN-NOT-REAL",
  TG_WEBHOOK_SECRET: "test-webhook-secret",
  PUBLIC_BASE_URL: "https://example.test",
} as const;

function config() {
  return loadConfig({ ...MINIMAL_ENV });
}

const WALLET = "WalletPubkey11111111111111111111111111111111";
const MARKET_PDA = "MarketPda1111111111111111111111111111111111";
const SHORT_CODE = "WGN-AB12";

interface ApiCall {
  method: string;
  payload: Record<string, unknown>;
}

interface HarnessState {
  user: Record<string, unknown> | null;
  balanceE6: bigint;
  lpCount: number;
  marketStatus: string;
  deposit: (req: Record<string, unknown>) => Promise<{
    executed: boolean;
    signature?: string | null;
    reason?: string;
    ledgerPersisted?: boolean;
  }>;
}

function userRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "user-1",
    tgId: 700n,
    discordId: null,
    walletPubkey: WALLET,
    encSecretKeyB64: "ENC",
    encIvB64: "IV",
    encAuthTagB64: "TAG",
    username: "alice",
    maxTxUsdcE6: 25_000_000n,
    defaultAsset: "USDC",
    ...overrides,
  };
}

function makeDb(state: HarnessState) {
  const updates: Array<Record<string, unknown>> = [];
  const db = {
    select(projection?: unknown) {
      const keys =
        projection && typeof projection === "object"
          ? Object.keys(projection as Record<string, unknown>)
          : [];
      const builder: Record<string, unknown> = {};
      let table: unknown = null;
      builder.from = (t: unknown) => {
        table = t;
        return builder;
      };
      builder.where = () => builder;
      builder.limit = () => builder;
      builder.orderBy = () => builder;
      builder.innerJoin = () => builder;
      builder.then = (
        resolve?: (value: unknown) => unknown,
        reject?: (reason: unknown) => unknown,
      ) => {
        let rows: unknown[] = [];
        if (table === users) {
          rows = state.user ? [state.user] : [];
        } else if (table === lpPositions) {
          rows = keys.includes("count") ? [{ count: state.lpCount }] : [];
        } else if (table === groupSyndications) {
          rows = keys.includes("count") ? [{ count: 0 }] : [];
        }
        return Promise.resolve(rows).then(resolve, reject);
      };
      return builder;
    },
    update() {
      const builder: Record<string, unknown> = {};
      builder.set = (values: Record<string, unknown>) => {
        updates.push(values);
        return builder;
      };
      builder.where = () => builder;
      builder.then = (
        resolve?: (value: unknown) => unknown,
        reject?: (reason: unknown) => unknown,
      ) => Promise.resolve([]).then(resolve, reject);
      return builder;
    },
  };
  return { db: db as never, updates };
}

interface Harness {
  bot: { init: () => Promise<unknown>; handleUpdate: (u: unknown) => Promise<unknown> };
  calls: ApiCall[];
  updates: Array<Record<string, unknown>>;
  depositCalls: Array<Record<string, unknown>>;
  hydrateCalls: string[];
  refreshCalls: string[];
  provisionCalls: unknown[];
  state: HarnessState;
}

function makeHarness(options: Partial<HarnessState> = {}): Harness {
  const calls: ApiCall[] = [];
  const depositCalls: Array<Record<string, unknown>> = [];
  const hydrateCalls: string[] = [];
  const refreshCalls: string[] = [];
  const provisionCalls: unknown[] = [];
  const state: HarnessState = {
    user: userRow(),
    balanceE6: 20_000_000n,
    lpCount: 2,
    marketStatus: "LIVE",
    deposit: async () => ({
      executed: true,
      signature: "DepSig1111111111111111111111111111111111111111",
      ledgerPersisted: true,
    }),
    ...options,
  };
  const { db, updates } = makeDb(state);

  const deps: TelegramBotDeps = {
    mode: "polling",
    db,
    now: () => 1_900_000_000_000,
    liveTradingEnabled: true,
    loadMarketByCode: async () => ({
      marketPda: MARKET_PDA,
      shortCode: SHORT_CODE,
      question: "Will SOL close above $200?",
      poolUsdcE6: 6_000_000n,
      status: state.marketStatus,
      volumeUsdcE6: 0n,
      uniqueTraders: 2,
      expiryTs: 2_000_000_000n,
      winningSide: null,
      resolver: { kind: "AUTO" },
      resolutionProofUrl: null,
    }),
    depositLiquidity: async (req) => {
      depositCalls.push(req as unknown as Record<string, unknown>);
      return state.deposit(req as unknown as Record<string, unknown>);
    },
    loadWalletBalances: async () => ({ usdcE6: state.balanceE6, lamports: 0n }),
    hydrateMarket: async (pda) => {
      hydrateCalls.push(pda);
      return null;
    },
    refreshMarketState: async (pda) => {
      refreshCalls.push(pda);
      return null;
    },
    provisionWallet: async (params) => {
      provisionCalls.push(params);
      return { publicKey: WALLET };
    },
  };

  const created = createTelegramBot(config(), deps);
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
        const ephemeral = Boolean(payload.ephemeral_message_parameters);
        return {
          ok: true,
          result: {
            message_id: ephemeral ? 0 : 1_000,
            date: 1_900_000_000,
            chat: { id: payload.chat_id, type: "supergroup" },
            text: payload.text,
            ...(ephemeral ? { ephemeral_message_id: 55_555 } : {}),
          },
        };
      }
      if (method === "getUpdates") return { ok: true, result: [] };
      return { ok: true, result: true };
    },
  );
  return {
    bot,
    calls,
    updates,
    depositCalls,
    hydrateCalls,
    refreshCalls,
    provisionCalls,
    state,
  };
}

function groupCallback(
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

function privateText(text: string, fromId = 700) {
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

function ephemeralSends(h: Harness): ApiCall[] {
  return h.calls.filter(
    (c) => c.method === "sendMessage" && c.payload.ephemeral_message_parameters,
  );
}

function buttonsOf(call: ApiCall): Array<{ text: string; callback_data?: string }> {
  const markup = call.payload.reply_markup as
    | { inline_keyboard?: Array<Array<{ text: string; callback_data?: string }>> }
    | undefined;
  return (markup?.inline_keyboard ?? []).flat();
}

const preset5 = (5_000_000n).toString(36);

describe("telegram Co-Host panel", () => {
  test("public c:<CODE> opens a private ephemeral panel with presets + custom + Dismiss", async () => {
    const h = makeHarness();
    await h.bot.init();
    await h.bot.handleUpdate(groupCallback(`c:${SHORT_CODE}`));

    const emp = ephemeralSends(h);
    expect(emp).toHaveLength(1);
    expect(String(emp[0]!.payload.text)).toContain(`Co-Host ${SHORT_CODE}`);
    expect(String(emp[0]!.payload.text)).toContain("Co-hosts: 2");
    const labels = buttonsOf(emp[0]!).map((b) => b.text);
    expect(labels).toEqual(["$2", "$5", "$10", "✏️ Custom Amount", "✕ Dismiss"]);
    const data = buttonsOf(emp[0]!).map((b) => b.callback_data);
    expect(data).toContain(`x:chp:${SHORT_CODE}:${(2_000_000n).toString(36)}`);
    expect(data).toContain(`x:chc:${SHORT_CODE}`);
    expect(data.some((d) => /^x:ped:[A-Za-z0-9]{8}$/.test(d ?? ""))).toBe(true);
    // No deposit just from opening the panel.
    expect(h.depositCalls).toHaveLength(0);
  });

  test("presets are filtered by live balance", async () => {
    const h = makeHarness({ balanceE6: 3_000_000n });
    await h.bot.init();
    await h.bot.handleUpdate(groupCallback(`c:${SHORT_CODE}`));
    const labels = buttonsOf(ephemeralSends(h)[0]!).map((b) => b.text);
    expect(labels).toEqual(["$2", "✏️ Custom Amount", "✕ Dismiss"]);
  });
});

describe("telegram preset deposit", () => {
  test("x:chp preset → deposit, hydrate, refresh, dirty mark, private receipt", async () => {
    const h = makeHarness();
    await h.bot.init();
    await h.bot.handleUpdate(
      groupCallback(`x:chp:${SHORT_CODE}:${preset5}`),
    );

    expect(h.depositCalls).toHaveLength(1);
    expect(h.depositCalls[0]!.amountUsdcE6).toBe(5_000_000n);
    expect(h.depositCalls[0]!.marketPda).toBe(MARKET_PDA);
    expect(h.hydrateCalls).toEqual([MARKET_PDA]);
    expect(h.refreshCalls).toEqual([MARKET_PDA]);
    expect(h.updates.some((u) => u.isDirty === true)).toBe(true);

    const dm = h.calls
      .filter((c) => c.method === "sendMessage" && c.payload.chat_id === 700)
      .map((c) => String(c.payload.text))
      .join("\n");
    expect(dm).toContain("Co-Hosted $5");
    expect(dm).toContain("solscan.io/tx/DepSig");
  });
});

describe("telegram custom amount (DM, import-isolated)", () => {
  test("x:chc opens a DM prompt; numeric reply deposits exactly once", async () => {
    const h = makeHarness();
    await h.bot.init();
    await h.bot.handleUpdate(groupCallback(`x:chc:${SHORT_CODE}`));
    const prompt = h.calls.find(
      (c) => c.method === "sendMessage" && c.payload.chat_id === 700,
    );
    expect(prompt).toBeDefined();
    expect(String(prompt!.payload.text)).toContain("Reply with a USDC amount");

    h.calls.length = 0;
    await h.bot.handleUpdate(privateText("5"));

    expect(h.depositCalls).toHaveLength(1);
    expect(h.depositCalls[0]!.amountUsdcE6).toBe(5_000_000n);
    // Import parsing never ran.
    expect(h.provisionCalls).toHaveLength(0);
    expect(h.calls.filter((c) => c.method === "deleteMessage")).toHaveLength(0);
  });

  test("non-numeric reply is a clear retry and never reaches import", async () => {
    const h = makeHarness();
    await h.bot.init();
    await h.bot.handleUpdate(groupCallback(`x:chc:${SHORT_CODE}`));
    h.calls.length = 0;
    await h.bot.handleUpdate(privateText("definitely-not-a-key"));

    expect(h.depositCalls).toHaveLength(0);
    expect(h.provisionCalls).toHaveLength(0);
    const replies = h.calls
      .filter((c) => c.method === "sendMessage" && c.payload.chat_id === 700)
      .map((c) => String(c.payload.text))
      .join("\n");
    expect(replies).toContain("Enter a USDC amount between");
    expect(h.calls.filter((c) => c.method === "deleteMessage")).toHaveLength(0);
  });

  test("Co-Host prompt overrides an armed import prompt (mutual exclusion)", async () => {
    // No wallet yet so `w:IMPORT` arms the import prompt.
    const h = makeHarness({ user: userRow({ walletPubkey: null }) });
    await h.bot.init();
    await h.bot.handleUpdate(groupCallback("w:IMPORT", 700, 700));
    await h.bot.handleUpdate(groupCallback(`x:chc:${SHORT_CODE}`));

    h.calls.length = 0;
    // Numeric text is consumed by the Co-Host amount state, not import.
    await h.bot.handleUpdate(privateText("5"));
    expect(h.provisionCalls).toHaveLength(0);
    expect(h.depositCalls).toHaveLength(0); // no wallet ⇒ pre-flight wallet reject
    const replies = h.calls
      .filter((c) => c.method === "sendMessage" && c.payload.chat_id === 700)
      .map((c) => String(c.payload.text))
      .join("\n");
    expect(replies).toContain("/wallet");
  });
});

describe("telegram Dismiss (x:ped)", () => {
  async function seedPanel(h: Harness): Promise<string> {
    await h.bot.init();
    await h.bot.handleUpdate(groupCallback(`c:${SHORT_CODE}`));
    const dismiss = buttonsOf(ephemeralSends(h)[0]!).find((b) =>
      b.text.includes("Dismiss"),
    );
    if (!dismiss?.callback_data) throw new Error("no dismiss button");
    return dismiss.callback_data;
  }

  test("same user deletes the panel ephemeral", async () => {
    const h = makeHarness();
    const dismiss = await seedPanel(h);
    h.calls.length = 0;
    await h.bot.handleUpdate(
      groupCallback(dismiss, -1_000, 700, {
        receiver_user: { id: 700 },
        ephemeral_message_id: 55_555,
      }),
    );
    const deletes = h.calls.filter(
      (c) => c.method === "deleteEphemeralMessage",
    );
    expect(deletes).toHaveLength(1);
    expect(deletes[0]!.payload.ephemeral_message_id).toBe(55_555);
  });

  test("other users are rejected with no deletion", async () => {
    const h = makeHarness();
    const dismiss = await seedPanel(h);
    h.calls.length = 0;
    await h.bot.handleUpdate(
      groupCallback(dismiss, -1_000, 999, {
        receiver_user: { id: 700 },
        ephemeral_message_id: 55_555,
      }),
    );
    expect(
      h.calls.filter((c) => c.method === "deleteEphemeralMessage"),
    ).toHaveLength(0);
    const alert = h.calls
      .filter((c) => c.method === "answerCallbackQuery")
      .map((c) => String((c.payload as { text?: unknown }).text ?? ""))
      .join("|");
    expect(alert).toMatch(/another user/i);
  });
});

describe("telegram Co-Host pre-flight rejections spend nothing", () => {
  async function armCustom(h: Harness) {
    await h.bot.handleUpdate(groupCallback(`x:chc:${SHORT_CODE}`));
  }

  async function sendAmount(h: Harness, amount: string) {
    await h.bot.handleUpdate(privateText(amount));
  }

  test("below $2", async () => {
    const h = makeHarness();
    await h.bot.init();
    await armCustom(h);
    await sendAmount(h, "1");
    const replies = h.calls.map((c) => String(c.payload.text ?? "")).join("\n");
    expect(replies).toContain("at least $2");
    expect(h.depositCalls).toHaveLength(0);
    expect(h.updates).toHaveLength(0);
  });

  test("above $10", async () => {
    const h = makeHarness();
    await h.bot.init();
    await armCustom(h);
    await sendAmount(h, "11");
    const replies = h.calls.map((c) => String(c.payload.text ?? "")).join("\n");
    expect(replies).toContain("at most $10");
    expect(h.depositCalls).toHaveLength(0);
    expect(h.updates).toHaveLength(0);
  });

  test("above the user per-transaction cap", async () => {
    const h = makeHarness({ user: userRow({ maxTxUsdcE6: 2_000_000n }) });
    await h.bot.init();
    await armCustom(h);
    await sendAmount(h, "5");
    const replies = h.calls.map((c) => String(c.payload.text ?? "")).join("\n");
    expect(replies).toContain("per-transaction cap");
    expect(h.depositCalls).toHaveLength(0);
    expect(h.updates).toHaveLength(0);
  });

  test("insufficient live USDC", async () => {
    const h = makeHarness({ balanceE6: 1_000_000n });
    await h.bot.init();
    await armCustom(h);
    await sendAmount(h, "5");
    const replies = h.calls.map((c) => String(c.payload.text ?? "")).join("\n");
    expect(replies).toContain("Insufficient USDC");
    expect(h.depositCalls).toHaveLength(0);
    expect(h.updates).toHaveLength(0);
  });

  test("terminal market fails closed with no deposit", async () => {
    const h = makeHarness({ marketStatus: "LOCKED" });
    await h.bot.init();
    await h.bot.handleUpdate(groupCallback(`x:chp:${SHORT_CODE}:${preset5}`));
    const replies = h.calls.map((c) => String(c.payload.text ?? "")).join("\n");
    expect(replies).toContain("closed; Co-Host is unavailable");
    expect(h.depositCalls).toHaveLength(0);
    expect(h.updates).toHaveLength(0);
  });
});
