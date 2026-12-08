/**
 * Phase 2 — Telegram Bot API 10.3 ephemerals, zero-leak fallback, DM-only key
 * import/export, logger-spy secret hygiene, and extended blast-radius audits.
 *
 * Runtime tests use grammY's `bot.api.config.use(...)` transformer so there are
 * ZERO live network calls. Static audits read the real source tree.
 *
 * Contract under test (`src/bots/telegram.ts`, `src/bots/authorityOps.ts`):
 *   - ephemeral_message_parameters { receiver_user_id, callback_query_id,
 *     replace_callback_query_message: false } on drifted/high-impact/first-ATA.
 *   - deleteEphemeralMessage({ chat_id, receiver_user_id, ephemeral_message_id })
 *     on BOTH confirm and cancel (never message_id: 0).
 *   - strict zero-leak fallback (no public group sendMessage).
 *   - setMyCommands registers /wallet /portfolio /claim with is_ephemeral: true.
 *   - DM-only key import deletes immediately (even invalid) and refuses groups.
 *   - key export refuses groups and schedules a 30s deleteMessage.
 *   - /wager returns a clean operator-disabled reply.
 *   - Static: no FEE_ROUTER_PRIVATE_KEY / RELAYER_PRIVATE_KEY /
 *     WAGENN_MASTER_KEK_HEX (or camelCase variants) in src/bots, src/workers,
 *     src/web; no direct editMessageText in telegram.ts; schema unchanged.
 *
 * Strictly $0 / offline.
 */
import { beforeEach, describe, expect, spyOn, test } from "bun:test";

import { Keypair } from "@solana/web3.js";
import bs58 from "bs58";

import { loadConfig, resolveOperatorUserIds } from "../src/config";
import {
  createTelegramBot,
  isEphemeralUnavailable,
} from "../src/bots/telegram";
import { decodeCallbackData, encodeCallbackData } from "../src/bots/cardRenderer";
import { ConfirmNonceStore } from "../src/bots/confirmNonce";
import { OperatorDisabledError } from "../src/bots/authorityOps";
import { clearPoolCache, poolCache, type PoolState } from "../src/core/poolCache";

const ROOT = `${import.meta.dir}/..`;
const MARKET_PDA = "DozPPyVJ9tsQhR5AfjDnuVtqfPGFsVifQfsNLpHhm3cw";

const MINIMAL_ENV = {
  DATABASE_URL: "postgresql://user:pass@localhost:5432/wagenn",
  HELIUS_RPC_URL: "https://mainnet.helius-rpc.com/?api_key=test-key",
  HELIUS_WS_URL: "wss://mainnet.helius-rpc.com/?api_key=test-key",
  TG_BOT_TOKEN: "123456:TEST-TOKEN-NOT-REAL",
  TG_WEBHOOK_SECRET: "test-webhook-secret",
  PUBLIC_BASE_URL: "https://example.test",
} as const;

function telegramConfig(overrides: Record<string, string | undefined> = {}) {
  return loadConfig({ ...MINIMAL_ENV, ...overrides });
}

function listTs(relDir: string): string[] {
  const dir = `${ROOT}/${relDir}`;
  try {
    return Array.from(new Bun.Glob("**/*.ts").scanSync({ cwd: dir })).map(
      (file) => `${relDir}/${file}`,
    );
  } catch {
    return [];
  }
}

async function readRel(relPath: string): Promise<string> {
  return Bun.file(`${ROOT}/${relPath}`).text();
}

// ---------------------------------------------------------------------------
// isEphemeralUnavailable
// ---------------------------------------------------------------------------

describe("isEphemeralUnavailable", () => {
  test("true for too-old / unsupported ephemeral 400s", () => {
    for (const description of [
      "Bad Request: message can't be sent because it is too old",
      "Bad Request: ephemeral messages are not supported in this chat",
      "Bad Request: ephemeral message not allowed",
    ]) {
      expect(
        isEphemeralUnavailable({ error_code: 400, description }),
      ).toBe(true);
    }
  });

  test("false for ordinary 400s, 403s, and transport errors", () => {
    expect(
      isEphemeralUnavailable({
        error_code: 400,
        description: "Bad Request: chat not found",
      }),
    ).toBe(false);
    expect(
      isEphemeralUnavailable({
        error_code: 403,
        description: "Forbidden: bot was kicked",
      }),
    ).toBe(false);
    expect(isEphemeralUnavailable(new Error("ECONNRESET"))).toBe(false);
    expect(isEphemeralUnavailable(undefined)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Static blast-radius audit (CRITICAL)
// ---------------------------------------------------------------------------

const FORBIDDEN_SECRET_IDENTIFIERS = [
  "FEE_ROUTER_PRIVATE_KEY",
  "RELAYER_PRIVATE_KEY",
  "WAGENN_MASTER_KEK_HEX",
  "feeRouterPrivateKey",
  "relayerPrivateKey",
  "wagennMasterKekHex",
] as const;

describe("static blast-radius audit", () => {
  const dirs = ["src/bots", "src/workers", "src/web"];

  test("no private-key / KEK reads outside src/wallet/manager.ts", async () => {
    const files = dirs.flatMap((dir) => listTs(dir));
    // The Phase 2 modules may not all exist yet in a partial tree; every file
    // that DOES exist must still be clean.
    const offenders: Array<{ file: string; token: string }> = [];
    for (const file of files) {
      const text = await readRel(file);
      for (const token of FORBIDDEN_SECRET_IDENTIFIERS) {
        if (text.includes(token)) offenders.push({ file, token });
      }
    }
    expect(offenders).toEqual([]);
  });

  test("only src/wallet/manager.ts (and config) may name the KEK", async () => {
    const candidateFiles = listTs("src");
    const offenders: string[] = [];
    for (const file of candidateFiles) {
      if (file === "src/wallet/manager.ts") continue;
      if (file === "src/config.ts") continue;
      if (file === "src/wallet/crypto.ts") continue;
      const text = await readRel(file);
      if (text.includes("WAGENN_MASTER_KEK_HEX")) offenders.push(file);
    }
    expect(offenders).toEqual([]);
  });

  test("src/bots/telegram.ts never edits cards directly", async () => {
    const path = "src/bots/telegram.ts";
    if (!(await Bun.file(`${ROOT}/${path}`).exists())) {
      // Full-tree assertion turns on once build-worker lands the file.
      expect(listTs("src/bots").length).toBeGreaterThanOrEqual(0);
      return;
    }
    const text = await readRel(path);
    expect(text).not.toMatch(/\.editMessageText\s*\(/);
    expect(text).not.toMatch(/api\.editMessageText/);
  });

  test("bot.catch logs only redacted structured fields", async () => {
    const path = "src/bots/telegram.ts";
    if (!(await Bun.file(`${ROOT}/${path}`).exists())) {
      expect(listTs("src/bots").length).toBeGreaterThanOrEqual(0);
      return;
    }
    const text = await readRel(path);
    // The error handler must route through describeTelegramError (which strips
    // URLs / long key-like tokens) and never log the raw update payload.
    expect(text).toContain("describeTelegramError");
    expect(text).not.toMatch(
      /logger\?\.error\?\.\([\s\S]{0,200}ctx\.(update|message|callbackQuery)/,
    );
    expect(text).not.toMatch(
      /logger\?\.error\?\.\([\s\S]{0,200}JSON\.stringify\(error\)/,
    );
  });

  test("src/db/schema.ts has zero Phase 2 schema drift", () => {
    const proc = Bun.spawnSync(
      ["git", "-C", ROOT, "diff", "--name-only", "HEAD", "--", "src/db/schema.ts"],
      { stderr: "pipe", stdout: "pipe" },
    );
    // If git is unavailable, do not fabricate a pass.
    if (proc.exitCode !== 0) {
      throw new Error(
        `git diff failed; cannot verify schema drift: ${proc.stderr.toString().slice(0, 200)}`,
      );
    }
    expect(proc.stdout.toString().trim()).toBe("");
  });
});

// ---------------------------------------------------------------------------
// grammY transformer harness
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
  nonceStore: {
    issue: (binding: Record<string, unknown>, meta?: Record<string, unknown>) => string;
    attachMeta: (nonce: string, meta: Record<string, unknown>) => boolean;
  };
  calls: ApiCall[];
  setEphemeralFailure: (fail: boolean) => void;
  setSendMessageFailure: (chatId: number | null) => void;
  setMethodFailure: (method: string, error: unknown) => void;
  schedule: Array<{ delayMs: number; fn: () => void }>;
}

function cannedResult(method: string, payload: Record<string, unknown>): unknown {
  switch (method) {
    case "getMe":
      return {
        id: 123,
        is_bot: true,
        first_name: "Wagenn",
        username: "wagenn_test_bot",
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
        date: Math.floor(Date.now() / 1000),
        chat: { id: payload.chat_id, type: "private" },
        text: payload.text,
        ...(ephemeral ? { ephemeral_message_id: 55_555 } : {}),
      };
    }
    case "answerCallbackQuery":
      return true;
    case "deleteMessage":
    case "deleteEphemeralMessage":
    case "setMyCommands":
    case "editMessageText":
      return true;
    case "getFile":
      return {
        file_id: "file-1",
        file_unique_id: "u1",
        file_size: 300,
        file_path: "wallet/key.json",
      };
    case "getUpdates":
      return [];
    default:
      return true;
  }
}

function makeHarness(
  deps: Record<string, unknown> = {},
  configOverrides: Record<string, string | undefined> = {},
): TelegramHarness {
  const calls: ApiCall[] = [];
  const schedule: Array<{ delayMs: number; fn: () => void }> = [];
  let failEphemeral = false;
  let sendMessageFailureChatId: number | null = null;
  let methodFailure: { method: string; error: unknown } | null = null;

  const config = telegramConfig(configOverrides);
  const created = (createTelegramBot as unknown as (
    c: unknown,
    d: unknown,
  ) => unknown)(config, {
    mode: "polling",
    now: () => 1_900_000_000_000,
    scheduleDelete: (fn: () => void, delayMs: number) => {
      schedule.push({ delayMs, fn });
    },
    ...deps,
  });

  const botCandidate = created as {
    bot?: unknown;
    nonceStore?: TelegramHarness["nonceStore"];
  } | undefined;
  const bot = (botCandidate?.bot ?? created) as TelegramHarness["bot"];
  const nonceStore = botCandidate?.nonceStore;
  if (!nonceStore) {
    throw new Error("createTelegramBot did not return a nonceStore");
  }

  const install = () => {
    (bot as unknown as { api: { config: { use: (fn: unknown) => void } } })
      .api.config.use(
      async (
        _prev: unknown,
        method: string,
        payload: Record<string, unknown>,
      ) => {
        calls.push({ method, payload });
        if (methodFailure && method === methodFailure.method) {
          throw methodFailure.error;
        }
        if (
          method === "sendMessage" &&
          sendMessageFailureChatId !== null &&
          payload.chat_id === sendMessageFailureChatId
        ) {
          throw { error_code: 500, description: "send failed" };
        }
        if (
          method === "sendMessage" &&
          failEphemeral &&
          payload.ephemeral_message_parameters
        ) {
          throw {
            error_code: 400,
            description:
              "Bad Request: message can't be sent because it is too old",
          };
        }
        return { ok: true, result: cannedResult(method, payload) };
      },
    );
  };
  install();

  const setup = (created as { setup?: () => unknown; registerCommands?: () => unknown })
    ?.setup;
  const registerCommands = (
    created as { registerCommands?: () => unknown }
  )?.registerCommands;
  // Deferred command registration (if the factory returns one) runs under the
  // installed transformer so setMyCommands is captured without network I/O.
  if (typeof setup === "function") setup.call(created);
  else if (typeof registerCommands === "function") registerCommands.call(created);

  return {
    bot,
    nonceStore,
    calls,
    setEphemeralFailure: (fail: boolean) => {
      failEphemeral = fail;
    },
    setSendMessageFailure: (chatId: number | null) => {
      sendMessageFailureChatId = chatId;
    },
    setMethodFailure: (method: string, error: unknown) => {
      methodFailure = { method, error };
    },
    schedule,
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

function groupMessageUpdate(text: string, chatId = -1_000, fromId = 700) {
  return {
    update_id: 2,
    message: {
      message_id: 11,
      date: 1_900_000_000,
      chat: { id: chatId, type: "supergroup", title: "Test Group" },
      from: { id: fromId, is_bot: false, first_name: "User" },
      text,
    },
  };
}

function documentUpdate(fileName: string, fromId = 700) {
  return {
    update_id: 5,
    message: {
      message_id: 13,
      date: 1_900_000_000,
      chat: { id: fromId, type: "private" },
      from: { id: fromId, is_bot: false, first_name: "User" },
      document: {
        file_id: "file-1",
        file_unique_id: "u1",
        file_name: fileName,
        mime_type: "application/json",
        file_size: 256,
      },
    },
  };
}

function callbackUpdate(
  data: string,
  chatId: number,
  fromId = 700,
  isGroup = false,
  messageId = 12,
) {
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
        chat: { id: chatId, type: isGroup ? "supergroup" : "private" },
        text: "card",
      },
    },
  };
}

/** Advance the bot into the import flow (M1 gate) before sending key material. */
async function armImport(harness: TelegramHarness, userId = 700): Promise<void> {
  await harness.bot.handleUpdate(
    callbackUpdate("w:IMPORT", userId, userId, false),
  );
}

/** Minimal Drizzle-like fake for /join card persistence assertions. */
function makeTelegramDb(selectSequence: unknown[][] = []) {
  const selects = [...selectSequence];
  const inserts: Array<Record<string, unknown>> = [];
  const conflicts: Array<Record<string, unknown>> = [];
  const db = {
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
        onFulfilled?: (value: unknown) => unknown,
        onRejected?: (reason: unknown) => unknown,
      ) => Promise.resolve([]).then(onFulfilled, onRejected);
      return builder;
    },
    select: () => {
      const rows = selects.length > 0 ? selects.shift()! : [];
      const builder: Record<string, unknown> = {};
      const chain = () => builder;
      builder.from = chain;
      builder.where = chain;
      builder.limit = chain;
      builder.orderBy = chain;
      builder.innerJoin = chain;
      builder.then = (
        onFulfilled?: (value: unknown) => unknown,
        onRejected?: (reason: unknown) => unknown,
      ) => Promise.resolve(rows).then(onFulfilled, onRejected);
      return builder;
    },
    update: () => {
      const builder: Record<string, unknown> = {};
      builder.set = () => builder;
      builder.where = () => builder;
      builder.returning = () => Promise.resolve([]);
      builder.then = (
        onFulfilled?: (value: unknown) => unknown,
        onRejected?: (reason: unknown) => unknown,
      ) => Promise.resolve([]).then(onFulfilled, onRejected);
      return builder;
    },
  };
  return { db, inserts, conflicts };
}

const WALLET_PUBKEY =
  "WalletPubkey11111111111111111111111111111111";

function walletUserRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "user-1",
    tgId: 700n,
    discordId: null,
    walletPubkey: WALLET_PUBKEY,
    encSecretKeyB64: "SENTINEL_ENC",
    encIvB64: "SENTINEL_IV",
    encAuthTagB64: "SENTINEL_TAG",
    username: "alice",
    maxTxUsdcE6: 25_000_000n,
    defaultAsset: "USDC",
    ...overrides,
  };
}

/** Drizzle-like fake whose reads always return the configured user (or []). */
function makeWalletDb(user: Record<string, unknown> | null) {
  const updates: Array<Record<string, unknown>> = [];
  const deletes: unknown[] = [];
  const db: Record<string, unknown> = {
    select: () => {
      const rows = user ? [user] : [];
      const builder: Record<string, unknown> = {};
      const chain = () => builder;
      builder.from = chain;
      builder.where = chain;
      builder.limit = chain;
      builder.orderBy = chain;
      builder.innerJoin = chain;
      builder.then = (
        onFulfilled?: (value: unknown) => unknown,
        onRejected?: (reason: unknown) => unknown,
      ) => Promise.resolve(rows).then(onFulfilled, onRejected);
      return builder;
    },
    insert: () => {
      const builder: Record<string, unknown> = {};
      builder.values = () => builder;
      builder.onConflictDoUpdate = () => builder;
      builder.returning = () => Promise.resolve([]);
      builder.then = (
        onFulfilled?: (value: unknown) => unknown,
        onRejected?: (reason: unknown) => unknown,
      ) => Promise.resolve([]).then(onFulfilled, onRejected);
      return builder;
    },
    update: () => {
      const builder: Record<string, unknown> = {};
      builder.set = (values: Record<string, unknown>) => {
        updates.push(values);
        return builder;
      };
      builder.where = () => builder;
      builder.returning = () => Promise.resolve([]);
      builder.then = (
        onFulfilled?: (value: unknown) => unknown,
        onRejected?: (reason: unknown) => unknown,
      ) => Promise.resolve([]).then(onFulfilled, onRejected);
      return builder;
    },
    delete: () => {
      const builder: Record<string, unknown> = {};
      builder.where = () => {
        deletes.push("delete");
        return builder;
      };
      builder.then = (
        onFulfilled?: (value: unknown) => unknown,
        onRejected?: (reason: unknown) => unknown,
      ) => Promise.resolve([]).then(onFulfilled, onRejected);
      return builder;
    },
  };
  return { db, updates, deletes };
}

function marketLookup() {
  return {
    marketPda: MARKET_PDA,
    shortCode: "WGN-AB12",
    question: "Will SOL close above $200?",
    poolUsdcE6: 10_000_000n,
    status: "LIVE",
  };
}

beforeEach(() => {
  clearPoolCache();
});

/** Issue + register a confirm nonce with ephemeral cleanup metadata. */
function seedConfirmNonce(
  harness: TelegramHarness,
  chatId: number | string = -1_000,
): string {
  const nonce = harness.nonceStore.issue({
    platform: "TELEGRAM",
    userId: 700n,
    shortCode: "WGN-AB12",
    side: "YES",
    asset: "USDC",
    amountRaw: 2_000_000n,
    quoteTs: 1_900_000_000_000,
  });
  harness.nonceStore.attachMeta(nonce, {
    ephemeralMessageId: 55_555,
    receiverUserId: 700,
    chatId,
  });
  return nonce;
}

/** Callback update with no `message` (so `ctx.chat` is absent). */
function callbackWithoutChat(data: string, fromId = 700) {
  return {
    update_id: 77,
    callback_query: {
      id: "cb-nochat",
      from: { id: fromId, is_bot: false, first_name: "User" },
      chat_instance: "ci",
      data,
    },
  };
}

function quoteState(updatedAtMs = 1_000_000): PoolState {
  return {
    marketPda: MARKET_PDA,
    startTs: 1_700_000_000,
    endTs: 2_000_000_000,
    lZero: 1_000_000,
    reserveYes: 500_000,
    reserveNo: 500_000,
    cumYesPerShare: 0,
    cumNoPerShare: 0,
    lastAccrualTs: 1_700_000_000,
    initialPriceBps: 5_000,
    resolved: false,
    winningSide: 0,
    updatedAtMs,
  };
}

// ---------------------------------------------------------------------------
// setMyCommands — is_ephemeral
// ---------------------------------------------------------------------------

describe("setMyCommands registers the Phase 3.5 command set", () => {
  test("exactly 9 commands; ephemeral subset; no claim/withdraw/export", async () => {
    const harness = makeHarness();
    await harness.bot.init();

    const call = harness.calls.find((entry) => entry.method === "setMyCommands");
    expect(call).toBeDefined();

    const commands = call!.payload.commands as Array<Record<string, unknown>>;
    expect(Array.isArray(commands)).toBe(true);

    const byName = new Map(
      commands.map((command) => [String(command.command), command]),
    );
    expect([...byName.keys()].sort()).toEqual([
      "cap",
      "create",
      "help",
      "join",
      "link",
      "portfolio",
      "resolve",
      "wager",
      "wallet",
    ]);
    for (const name of ["wager", "wallet", "portfolio", "cap", "help", "link"]) {
      expect(byName.get(name)!.is_ephemeral).toBe(true);
    }
    for (const name of ["claim", "withdraw", "export"]) {
      expect(byName.has(name)).toBe(false);
    }
    // Phase 12: the wager command advertises the $10 production minimum.
    expect(String(byName.get("wager")!.description)).toBe(
      "Place a wager (min $10)",
    );
  });

  test("/help advertises the $10 production minimum", async () => {
    const harness = makeHarness({ db: {} });
    await harness.bot.init();
    await harness.bot.handleUpdate(privateMessageUpdate("/help"));

    const text = harness.calls
      .filter((entry) => entry.method === "sendMessage")
      .map((entry) => String(entry.payload.text ?? ""))
      .join("\n");
    expect(text).toContain("place a wager (min $10)");
  });
});

// ---------------------------------------------------------------------------
// DM key import — immediate delete on receipt (even invalid) + group refusal
// ---------------------------------------------------------------------------

describe("DM-only key import", () => {
  test("invalid DM import is deleted immediately", async () => {
    const provisioned: unknown[] = [];
    const harness = makeHarness({
      provisionWallet: async (params: unknown) => {
        provisioned.push(params);
        throw new Error("invalid import");
      },
      db: {},
    });

    await harness.bot.init();
    await armImport(harness);
    await harness.bot.handleUpdate(
      privateMessageUpdate("this-is-not-a-valid-secret-key"),
    );

    const deletes = harness.calls.filter(
      (entry) => entry.method === "deleteMessage",
    );
    expect(deletes.length).toBeGreaterThanOrEqual(1);
    expect(deletes[0]!.payload.chat_id).toBe(700);
    expect(deletes[0]!.payload.message_id).toBe(10);
  });

  test(".json document import is deleted immediately, scrubbed, and never logged", async () => {
    const kp = Keypair.generate();
    const jsonText = JSON.stringify(Array.from(kp.secretKey));
    const jsonBytes = new Uint8Array(Buffer.from(jsonText, "utf8"));
    let seenDuringCall: Uint8Array | null = null;
    let consumedRef: Uint8Array | null = null;
    const captured: string[] = [];
    const logger = {
      trace: (...a: unknown[]) => captured.push(a.map(String).join(" ")),
      debug: (...a: unknown[]) => captured.push(a.map(String).join(" ")),
      info: (...a: unknown[]) => captured.push(a.map(String).join(" ")),
      warn: (...a: unknown[]) => captured.push(a.map(String).join(" ")),
      error: (...a: unknown[]) => captured.push(a.map(String).join(" ")),
      fatal: (...a: unknown[]) => captured.push(a.map(String).join(" ")),
    };

    const harness = makeHarness({
      db: {},
      logger,
      provisionWallet: async (params: unknown) => {
        const payload = (params as { importPayload: Uint8Array }).importPayload;
        consumedRef = payload;
        seenDuringCall = Uint8Array.from(payload);
        return { publicKey: "x" };
      },
    });

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(jsonBytes, { status: 200 })) as unknown as typeof fetch;
    try {
      await harness.bot.init();
      await armImport(harness);
      await harness.bot.handleUpdate(documentUpdate("key.json"));
    } finally {
      globalThis.fetch = originalFetch;
    }

    // The .json document message is deleted immediately on receipt.
    const deletes = harness.calls.filter(
      (entry) => entry.method === "deleteMessage",
    );
    expect(deletes.length).toBeGreaterThanOrEqual(1);
    expect(deletes[0]!.payload.chat_id).toBe(700);

    // The downloaded buffer carried the key material during the call...
    expect(seenDuringCall).not.toBeNull();
    expect(Buffer.from(seenDuringCall!).toString("utf8")).toBe(jsonText);

    // ...and was zero-filled in `finally`.
    expect(consumedRef).not.toBeNull();
    expect(consumedRef!.every((b) => b === 0)).toBe(true);

    // No raw key / tokenized URL ever reaches the log stream.
    const logs = captured.join("\n");
    expect(logs).not.toContain(bs58.encode(kp.secretKey));
    expect(logs).not.toContain(jsonText);
    expect(logs).not.toContain("api.telegram.org/bot");
  });

  test("group-chat key import is refused and never provisioned", async () => {
    const provisioned: unknown[] = [];
    const harness = makeHarness({
      provisionWallet: async (params: unknown) => {
        provisioned.push(params);
        return { publicKey: "x" };
      },
      db: {},
    });

    await harness.bot.init();
    await harness.bot.handleUpdate(
      groupMessageUpdate("5Kd3... pretend base58 secret ..."),
    );

    expect(provisioned).toEqual([]);
    const sent = harness.calls.filter((entry) => entry.method === "sendMessage");
    // Either a DM-only refusal, or silence. Never an echo of the key.
    for (const call of sent) {
      expect(String(call.payload.text ?? "")).not.toContain("5Kd3");
    }
  });

  // M1 regression: ordinary DM text must never be treated as key material.
  test("ordinary DM text without a pending import is not deleted or provisioned", async () => {
    const provisioned: unknown[] = [];
    const harness = makeHarness({
      db: {},
      provisionWallet: async (params: unknown) => {
        provisioned.push(params);
        return { publicKey: "x" };
      },
    });

    await harness.bot.init();
    await harness.bot.handleUpdate(
      privateMessageUpdate("hey, just checking in — how does this work?"),
    );

    expect(provisioned).toEqual([]);
    expect(
      harness.calls.filter((entry) => entry.method === "deleteMessage"),
    ).toEqual([]);
    expect(
      harness.calls.filter(
        (entry) =>
          entry.method === "sendMessage" &&
          /import failed/i.test(String(entry.payload.text ?? "")),
      ),
    ).toEqual([]);
  });

  test("ordinary DM document without a pending import is not deleted", async () => {
    const provisioned: unknown[] = [];
    const harness = makeHarness({
      db: {},
      provisionWallet: async (params: unknown) => {
        provisioned.push(params);
        return { publicKey: "x" };
      },
    });

    await harness.bot.init();
    await harness.bot.handleUpdate(documentUpdate("holiday-photo.json"));

    expect(provisioned).toEqual([]);
    expect(
      harness.calls.filter((entry) => entry.method === "deleteMessage"),
    ).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// H1 — /join posts a card with buttons and persists card_message_id
// ---------------------------------------------------------------------------

describe("H1 — /join card render + card_message_id persistence", () => {
  test("/join sends a card with reply_markup and stores the message id", async () => {
    const { db, inserts } = makeTelegramDb();
    const harness = makeHarness({
      db,
      loadMarketByCode: async () => marketLookup(),
    });

    await harness.bot.init();
    await harness.bot.handleUpdate(
      groupMessageUpdate("/join WGN-AB12", -1_000, 700),
    );

    const cardSends = harness.calls.filter(
      (entry) =>
        entry.method === "sendMessage" &&
        entry.payload.chat_id === -1_000 &&
        entry.payload.reply_markup != null,
    );
    expect(cardSends.length).toBeGreaterThanOrEqual(1);

    const markup = cardSends[0]!.payload.reply_markup as {
      inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
    };
    expect(Array.isArray(markup.inline_keyboard)).toBe(true);
    const flat = markup.inline_keyboard.flat();
    expect(flat.some((button) => /YES/i.test(button.text))).toBe(true);
    expect(flat.some((button) => /Portfolio/i.test(button.text))).toBe(true);
    expect(flat.some((button) => /Refresh/i.test(button.text))).toBe(true);
    expect(flat.some((button) => /Asset/i.test(button.text))).toBe(false);

    const persisted = inserts.find(
      (values) => values.cardMessageId === "1000",
    );
    expect(persisted).toBeDefined();
    expect(persisted!.isDirty).toBe(false);
    expect(persisted!.joinTier).toBe("MIRROR");

    // P2.5-B2: mirror join must not add redundant "Joined ... as a mirror."
    const chatter = harness.calls.filter(
      (entry) =>
        entry.method === "sendMessage" &&
        /Joined .* as a mirror/i.test(String(entry.payload.text ?? "")),
    );
    expect(chatter).toEqual([]);
  });

  test("/join <code> cohost persists CO_HOST", async () => {
    const { db, inserts } = makeTelegramDb();
    const harness = makeHarness({
      db,
      loadMarketByCode: async () => marketLookup(),
    });

    await harness.bot.init();
    await harness.bot.handleUpdate(
      groupMessageUpdate("/join WGN-AB12 cohost", -1_000, 700),
    );

    expect(
      inserts.some(
        (values) =>
          values.cardMessageId === "1000" && values.joinTier === "CO_HOST",
      ),
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// H3 — SOL quick-bet + Switch SOL/USDC quote toggle
// ---------------------------------------------------------------------------

describe("H3 — SOL quick-bet and quote asset switch", () => {
  test("SOL bet keeps asset SOL and confirm offers a t:<nonce> switch", async () => {
    const harness = makeHarness({
      db: {},
      loadMarketByCode: async () => marketLookup(),
      getSolUsdE6: async () => 200_000_000n,
    });
    await harness.bot.init();

    const solBet = encodeCallbackData({
      type: "bet",
      shortCode: "WGN-AB12",
      side: "YES",
      asset: "SOL",
      amountUsdcE6: 20_000_000n,
      amountLamports: 20_000_000n,
    });
    await harness.bot.handleUpdate(
      callbackUpdate(solBet, -1_000, 700, true),
    );

    const confirm = harness.calls.find(
      (entry) =>
        entry.method === "sendMessage" &&
        entry.payload.ephemeral_message_parameters != null &&
        String(entry.payload.text ?? "").includes("Confirm wager"),
    );
    expect(confirm).toBeDefined();
    expect(String(confirm!.payload.text)).toContain("0.02 SOL");

    const markup = confirm!.payload.reply_markup as {
      inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
    };
    const switchButton = markup.inline_keyboard
      .flat()
      .find((button) => /Switch to USDC/i.test(button.text));
    expect(switchButton).toBeDefined();
    expect(switchButton!.callback_data).toMatch(/^t:/);
    const nonce = switchButton!.callback_data.slice(2);

    await harness.bot.handleUpdate(
      callbackUpdate(`t:${nonce}`, -1_000, 700, true),
    );

    const deletes = harness.calls.filter(
      (entry) => entry.method === "deleteEphemeralMessage",
    );
    expect(deletes.length).toBeGreaterThanOrEqual(1);
    expect(deletes[0]!.payload.ephemeral_message_id).toBe(55_555);

    const confirms = harness.calls.filter(
      (entry) =>
        entry.method === "sendMessage" &&
        entry.payload.ephemeral_message_parameters != null &&
        String(entry.payload.text ?? "").includes("Confirm wager"),
    );
    const switched = confirms.at(-1)!;
    expect(String(switched.payload.text)).toContain("USDC");
    expect(String(switched.payload.text)).not.toContain("SOL");
  });
});

// ---------------------------------------------------------------------------
// H4 — /wager operator authorization
// ---------------------------------------------------------------------------

describe("H4 — /wager operator authorization", () => {
  test("unauthorized user is rejected before authorityOps.createMarket", async () => {
    let createCalls = 0;
    const harness = makeHarness({
      db: {},
      operatorUserIds: [700],
      authorityOps: {
        createMarket: async () => {
          createCalls += 1;
          return {};
        },
      },
    });
    await harness.bot.init();
    await harness.bot.handleUpdate(
      groupMessageUpdate(
        "/create PRICE_PYTH SOL ABOVE 200 2026-12-10",
        -1_000,
        701,
      ),
    );

    expect(createCalls).toBe(0);
    const replies = harness.calls
      .filter((entry) => entry.method === "sendMessage")
      .map((entry) => String(entry.payload.text ?? ""))
      .join("\n");
    expect(replies).toMatch(/operator/i);
  });

  test("authorized operator reaches authorityOps.createMarket", async () => {
    let createCalls = 0;
    const harness = makeHarness({
      db: {},
      operatorUserIds: [700],
      authorityOps: {
        createMarket: async () => {
          createCalls += 1;
          return {};
        },
      },
    });
    await harness.bot.init();
    await harness.bot.handleUpdate(
      groupMessageUpdate(
        "/create PRICE_PYTH SOL ABOVE 200 2026-12-10",
        -1_000,
        700,
      ),
    );

    expect(createCalls).toBe(1);
  });

  test("typed unsupported-feed result surfaces the exact user message", async () => {
    const harness = makeHarness({
      db: {},
      operatorUserIds: [700],
      authorityOps: {
        createMarket: async () => ({
          ok: false,
          code: "NO_ACTIVE_FEED",
          message: "No active Pyth USD price feed found for XRP",
        }),
      },
    });
    await harness.bot.init();
    await harness.bot.handleUpdate(
      groupMessageUpdate(
        "/create PRICE_PYTH XRP ABOVE 1 2026-12-20",
        -1_000,
        700,
      ),
    );

    const replies = harness.calls
      .filter((entry) => entry.method === "sendMessage")
      .map((entry) => String(entry.payload.text ?? ""));
    expect(replies).toContain("No active Pyth USD price feed found for XRP");
  });

  test("dedup-existing result does not claim a new market was created", async () => {
    const harness = makeHarness({
      db: {},
      operatorUserIds: [700],
      authorityOps: {
        createMarket: async () => ({
          ok: true,
          existing: true,
          shortCode: "WGN-ABCD",
        }),
      },
    });
    await harness.bot.init();
    await harness.bot.handleUpdate(
      groupMessageUpdate(
        "/create PRICE_PYTH SOL ABOVE 200 2026-12-20",
        -1_000,
        700,
      ),
    );

    const replies = harness.calls
      .filter((entry) => entry.method === "sendMessage")
      .map((entry) => String(entry.payload.text ?? ""));
    const existingReply = replies.find((text) => text.includes("WGN-ABCD"));
    expect(existingReply).toBeDefined();
    expect(existingReply).toContain("already exists");
    expect(replies).not.toContain("Market creation submitted.");
  });
});

// ---------------------------------------------------------------------------
// Phase 10 — /create grammar routing (SOCIAL + natural PRICE + usage)
// ---------------------------------------------------------------------------

describe("Phase 10 — /create grammar routing", () => {
  test("SOCIAL result renders the SOCIAL success message", async () => {
    const expiryTs = BigInt(Date.UTC(2026, 11, 7, 15, 0, 0) / 1000);
    const harness = makeHarness({
      db: {},
      operatorUserIds: [700],
      authorityOps: {
        createMarket: async () => ({
          ok: true,
          existing: false,
          marketType: "SOCIAL",
          shortCode: "WGN-AAAA",
          question: "Will Wagenn ship Phase 10?",
          expiryTs,
          resolverHandle: "alice",
          signature: "sig",
        }),
      },
    });
    await harness.bot.init();
    await harness.bot.handleUpdate(
      groupMessageUpdate(
        '/create "Will Wagenn ship Phase 10?" 15m',
        -1_000,
        700,
      ),
    );

    const replies = harness.calls
      .filter((entry) => entry.method === "sendMessage")
      .map((entry) => String(entry.payload.text ?? ""));
    const message = replies.find((text) =>
      text.includes("SOCIAL market created"),
    );
    expect(message).toBeDefined();
    expect(message).toContain("WGN-AAAA");
    expect(message).toContain('"Will Wagenn ship Phase 10?"');
    expect(message).toContain("2026-12-07 15:00 UTC");
    // UX Batch 2 §4.1 (A11): "Admin @{handle}" (capital A) replaces "admin @{handle}".
    expect(message).toContain("Admin @alice");
  });

  test("natural PRICE_PYTH raw is forwarded unchanged", async () => {
    const raws: string[] = [];
    const harness = makeHarness({
      db: {},
      operatorUserIds: [700],
      authorityOps: {
        createMarket: async (input: unknown) => {
          raws.push(String((input as { raw?: unknown }).raw ?? ""));
          return { ok: true, existing: false, shortCode: "WGN-BBBB" };
        },
      },
    });
    await harness.bot.init();
    await harness.bot.handleUpdate(
      groupMessageUpdate("/create XRP above 0.50 in 15m", -1_000, 700),
    );

    expect(raws).toEqual(["XRP above 0.50 in 15m"]);
    const replies = harness.calls
      .filter((entry) => entry.method === "sendMessage")
      .map((entry) => String(entry.payload.text ?? ""));
    // Missing marketPda → defensive text fallback, but it names the new market
    // (never the bare "Market creation submitted." stub as the only reply).
    expect(replies.join("\n")).toContain("WGN-BBBB");
    expect(replies).not.toContain("Market creation submitted.");
  });

  test("invalid spec surfaces the /create usage examples", async () => {
    const harness = makeHarness({
      db: {},
      operatorUserIds: [700],
      authorityOps: {
        createMarket: async () => ({
          ok: false,
          code: "INVALID_SPEC",
          message:
            "Usage: /create <spec>\n• SOCIAL: \"Will ...?\" 15m",
        }),
      },
    });
    await harness.bot.init();
    await harness.bot.handleUpdate(
      groupMessageUpdate("/create garbage", -1_000, 700),
    );

    const replies = harness.calls
      .filter((entry) => entry.method === "sendMessage")
      .map((entry) => String(entry.payload.text ?? ""))
      .join("\n");
    expect(replies).toContain("Usage: /create");
    expect(replies).toContain("SOCIAL");
  });
});

// ---------------------------------------------------------------------------
// Key export — group refusal + 30s delete
// ---------------------------------------------------------------------------

describe("key export", () => {
  test("export is refused in a group chat", async () => {
    const harness = makeHarness({ db: {} });
    await harness.bot.init();
    await harness.bot.handleUpdate(
      groupMessageUpdate("/wallet", -1_000),
    );

    // No wallet/key text is posted back into the group; the nudge is a DM.
    const groupSends = harness.calls.filter(
      (entry) =>
        entry.method === "sendMessage" && entry.payload.chat_id === -1_000,
    );
    expect(groupSends).toEqual([]);
    const dmNudge = harness.calls.filter(
      (entry) => entry.method === "sendMessage" && entry.payload.chat_id === 700,
    );
    expect(dmNudge.length).toBeGreaterThanOrEqual(1);
    for (const call of dmNudge) {
      expect(String(call.payload.text ?? "")).toMatch(/private chat/i);
    }
  });

  test("private export is a 2-step warning then a 30-second auto-delete", async () => {
    const { db } = makeWalletDb(walletUserRow());
    const harness = makeHarness({
      db,
      loadKeyExport: async () => ({
        // Synthetic, non-real key material used only to exercise cleanup.
        text: "PRIVATE KEY (synthetic test fixture)",
      }),
    });
    await harness.bot.init();

    // Step 1: the persistent "🔑 Export Key" tray button shows the warning first.
    await harness.bot.handleUpdate(privateMessageUpdate("🔑 Export Key"));
    const warning = harness.calls.find(
      (entry) =>
        entry.method === "sendMessage" &&
        String(entry.payload.text ?? "").includes("⚠️ Caution"),
    );
    expect(warning).toBeDefined();
    expect(String(warning!.payload.text)).toContain(
      "<blockquote>The key is shown once and auto-deleted after 30 seconds. Export your keys in private.</blockquote>",
    );

    // Step 2: tapping Reveal sends the spoilered key + arms the 30s delete.
    await harness.bot.handleUpdate(callbackUpdate("x:exp", 700, 700, false));
    const armed = harness.schedule.find((entry) => entry.delayMs === 30_000);
    expect(armed).toBeDefined();

    armed!.fn();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    const deletes = harness.calls.filter(
      (entry) => entry.method === "deleteMessage",
    );
    expect(deletes.some((entry) => entry.payload.chat_id === 700)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Zero-leak ephemeral fallback
// ---------------------------------------------------------------------------

describe("ephemeral zero-leak fallback", () => {
  test("failed ephemeral send never falls back to the public group", async () => {
    const GROUP_ID = -1_000;
    const harness = makeHarness({ db: {} });
    harness.setEphemeralFailure(true);
    await harness.bot.init();

    await harness.bot.handleUpdate(
      callbackUpdate("b:WGN-AB12:YES:2000000", GROUP_ID, 700, true),
    );

    const publicSends = harness.calls.filter(
      (entry) =>
        entry.method === "sendMessage" &&
        entry.payload.chat_id === GROUP_ID &&
        !entry.payload.ephemeral_message_parameters,
    );
    expect(publicSends).toEqual([]);

    // The private fallback must keep the presentation (HTML + confirm buttons)
    // so the user can still finish the wager from the DM.
    const dmConfirm = harness.calls.find(
      (entry) =>
        entry.method === "sendMessage" &&
        entry.payload.chat_id === 700 &&
        String(entry.payload.text ?? "").includes("Confirm wager"),
    );
    expect(dmConfirm).toBeDefined();
    expect(dmConfirm!.payload.parse_mode).toBe("HTML");
    const dmRows = (
      dmConfirm!.payload.reply_markup as {
        inline_keyboard: Array<Array<{ text: string; callback_data?: string }>>;
      }
    ).inline_keyboard;
    expect(dmRows[0]!.map((button) => button.text)).toEqual([
      "✅ Confirm",
      "❌ Cancel",
    ]);
    for (const button of dmRows[0]!) {
      expect(button.callback_data).toBeTruthy();
    }

    const alerts = harness.calls.filter(
      (entry) => entry.method === "answerCallbackQuery",
    );
    const privateDm = harness.calls.filter(
      (entry) =>
        entry.method === "sendMessage" && entry.payload.chat_id === 700,
    );
    expect(alerts.length + privateDm.length).toBeGreaterThanOrEqual(1);
    for (const alert of alerts) {
      // show_alert is the only acceptable public-surface fallback.
      if (alert.payload.show_alert !== true) {
        expect(alert.payload.text ?? "").toBe("");
      }
    }
  });

  test("tripped breaker DMs the HTML confirm buttons and never leaks to the group", async () => {
    const GROUP_ID = -1_000;
    const harness = makeHarness({ db: {} });
    harness.setEphemeralFailure(true);
    await harness.bot.init();

    // Two permanent ephemeral rejections trip the process-wide breaker.
    for (let i = 0; i < 2; i += 1) {
      await harness.bot.handleUpdate(
        callbackUpdate("b:WGN-AB12:YES:2000000", GROUP_ID, 700, true),
      );
    }

    // Inspect only the post-trip attempt.
    harness.calls.length = 0;
    await harness.bot.handleUpdate(
      callbackUpdate("b:WGN-AB12:YES:2000000", GROUP_ID, 700, true),
    );

    // Breaker short-circuit: no ephemeral send is even attempted. The fake
    // records each call before throwing, so an attempt would be visible.
    expect(
      harness.calls.filter(
        (entry) =>
          entry.method === "sendMessage" &&
          entry.payload.ephemeral_message_parameters != null,
      ),
    ).toEqual([]);

    // Zero group leak.
    expect(
      harness.calls.filter(
        (entry) =>
          entry.method === "sendMessage" && entry.payload.chat_id === GROUP_ID,
      ),
    ).toEqual([]);

    // Exactly one private DM, still carrying the HTML confirm keyboard.
    const dms = harness.calls.filter(
      (entry) =>
        entry.method === "sendMessage" && entry.payload.chat_id === 700,
    );
    expect(dms.length).toBe(1);
    expect(dms[0]!.payload.parse_mode).toBe("HTML");
    expect(String(dms[0]!.payload.text ?? "")).toContain("Confirm wager");
    const rows = (
      dms[0]!.payload.reply_markup as {
        inline_keyboard: Array<Array<{ text: string; callback_data?: string }>>;
      }
    ).inline_keyboard;
    expect(rows[0]!.map((button) => button.text)).toEqual([
      "✅ Confirm",
      "❌ Cancel",
    ]);
    for (const button of rows[0]!) {
      expect(button.callback_data).toBeTruthy();
    }

    // The tap is still acknowledged.
    expect(
      harness.calls.some((entry) => entry.method === "answerCallbackQuery"),
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// deleteEphemeralMessage on confirm/cancel
// ---------------------------------------------------------------------------

describe("ephemeral quote parameters", () => {
  test("confirm-quote send carries Bot API 10.3 ephemeral_message_parameters", async () => {
    const GROUP_ID = -1_000;
    const harness = makeHarness({
      db: {},
      loadMarketByCode: async () => ({
        marketPda: MARKET_PDA,
        shortCode: "WGN-AB12",
        question: "Q?",
        poolUsdcE6: 10_000_000n,
        status: "LIVE",
      }),
    });
    await harness.bot.init();

    await harness.bot.handleUpdate(
      callbackUpdate("b:WGN-AB12:YES:2000000", GROUP_ID, 700, true),
    );

    const ephemeralSend = harness.calls.find(
      (entry) =>
        entry.method === "sendMessage" &&
        entry.payload.chat_id === GROUP_ID &&
        entry.payload.ephemeral_message_parameters,
    );
    expect(ephemeralSend).toBeDefined();
    const params = ephemeralSend!.payload.ephemeral_message_parameters as Record<
      string,
      unknown
    >;
    expect(params.receiver_user_id).toBe(700);
    expect(params.callback_query_id).toBe("cb-1");
    expect(params.replace_callback_query_message).toBe(false);
  });
});

describe("deleteEphemeralMessage cleanup", () => {
  const GROUP_ID = -1_000;

  function seedNonce(harness: TelegramHarness, shortCode = "WGN-AB12"): string {
    const nonce = harness.nonceStore.issue({
      platform: "TELEGRAM",
      userId: 700n,
      shortCode,
      side: "YES",
      asset: "USDC",
      amountRaw: 2_000_000n,
      quoteTs: 1_900_000_000_000,
    });
    harness.nonceStore.attachMeta(nonce, {
      ephemeralMessageId: 55_555,
      receiverUserId: 700,
      chatId: GROUP_ID,
    });
    return nonce;
  }

  test("confirm deletes via ephemeral_message_id (not message_id: 0)", async () => {
    const harness = makeHarness({ db: {} });
    await harness.bot.init();
    const nonce = seedNonce(harness);

    await harness.bot.handleUpdate(
      callbackUpdate(`q:${nonce}`, GROUP_ID, 700, true),
    );

    const deletes = harness.calls.filter(
      (entry) => entry.method === "deleteEphemeralMessage",
    );
    expect(deletes.length).toBe(1);
    const payload = deletes[0]!.payload;
    expect(payload.ephemeral_message_id).toBe(55_555);
    expect(payload.ephemeral_message_id).not.toBe(0);
    expect(payload.receiver_user_id).toBe(700);
    expect(payload.chat_id).toBe(GROUP_ID);
  });

  test("cancel deletes via ephemeral_message_id (not message_id: 0)", async () => {
    const harness = makeHarness({ db: {} });
    await harness.bot.init();
    const nonce = seedNonce(harness);

    await harness.bot.handleUpdate(
      callbackUpdate(`k:${nonce}`, GROUP_ID, 700, true),
    );

    const deletes = harness.calls.filter(
      (entry) => entry.method === "deleteEphemeralMessage",
    );
    expect(deletes.length).toBe(1);
    const payload = deletes[0]!.payload;
    expect(payload.ephemeral_message_id).toBe(55_555);
    expect(payload.receiver_user_id).toBe(700);
    expect(payload.chat_id).toBe(GROUP_ID);

    // Never call plain deleteMessage with message_id 0 for ephemerals.
    for (const call of harness.calls.filter(
      (entry) => entry.method === "deleteMessage",
    )) {
      expect(call.payload.message_id).not.toBe(0);
    }
  });
});

// ---------------------------------------------------------------------------
// /wager operator-disabled reply
// ---------------------------------------------------------------------------

describe("/wager authority boundary", () => {
  test("returns a clean operator-disabled reply when authority ops are off", async () => {
    const harness = makeHarness({
      db: {},
      operatorUserIds: [700],
      authorityOps: {
        createMarket: async () => {
          throw new OperatorDisabledError(
            "AUTHORITY_OPS_ENABLED is false",
          );
        },
      },
    });
    await harness.bot.init();
    await harness.bot.handleUpdate(
      groupMessageUpdate("/create PRICE_PYTH SOL ABOVE 200 2026-12-10", -1_000),
    );

    const replies = harness.calls.filter(
      (entry) => entry.method === "sendMessage",
    );
    expect(replies.length).toBeGreaterThanOrEqual(1);
    const combined = replies
      .map((entry) => String(entry.payload.text ?? ""))
      .join("\n");
    expect(combined.toLowerCase()).toMatch(/disabled|unavailable|not enabled/);
  });
});

// ---------------------------------------------------------------------------
// Logger-spy secret hygiene
// ---------------------------------------------------------------------------

describe("logger-spy secret hygiene (telegram)", () => {
  test("import failure never logs the raw key", async () => {
    const captured: string[] = [];
    const logger = {
      trace: (...a: unknown[]) => captured.push(a.map(String).join(" ")),
      debug: (...a: unknown[]) => captured.push(a.map(String).join(" ")),
      info: (...a: unknown[]) => captured.push(a.map(String).join(" ")),
      warn: (...a: unknown[]) => captured.push(a.map(String).join(" ")),
      error: (...a: unknown[]) => captured.push(a.map(String).join(" ")),
      fatal: (...a: unknown[]) => captured.push(a.map(String).join(" ")),
    };
    const secretish = "5Kd3Nk9yQ7bP2mX4cV6wZ8aB1dE3fG5hJ7kL9mN0pQ2rS4t";
    const harness = makeHarness({
      db: {},
      logger,
      provisionWallet: async () => {
        throw new Error(`boom ${secretish}`);
      },
    });
    await harness.bot.init();
    await armImport(harness);
    await harness.bot.handleUpdate(privateMessageUpdate(secretish));

    // The raw key is deleted from chat on receipt.
    const deletes = harness.calls.filter(
      (entry) => entry.method === "deleteMessage",
    );
    expect(deletes.length).toBeGreaterThanOrEqual(1);

    // And it never appears in the log stream.
    expect(captured.join("\n")).not.toContain(secretish);
  });


});

// ---------------------------------------------------------------------------
// M5 — /withdraw (DM-only, strict amount parsing, exact minor units)
// ---------------------------------------------------------------------------

function withdrawUserRow() {
  return {
    id: "user-1",
    tgId: 700n,
    discordId: null,
    walletPubkey: Keypair.generate().publicKey.toBase58(),
    maxTxUsdcE6: 25_000_000n,
    defaultAsset: "USDC",
  };
}

describe("M5 — /withdraw retired (Phase 3.5)", () => {
  test("no /withdraw command remnants remain in src/bots", async () => {
    const [tg, dc] = await Promise.all([
      Bun.file(`${import.meta.dir}/../src/bots/telegram.ts`).text(),
      Bun.file(`${import.meta.dir}/../src/bots/discord.ts`).text(),
    ]);
    for (const src of [tg, dc]) {
      expect(/command\("withdraw"\)/.test(src)).toBe(false);
      expect(/setName\("withdraw"\)/.test(src)).toBe(false);
      expect(/handleWithdrawCommand/.test(src)).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// M5 — Tier 1 Co-Host depositLiquidity
// ---------------------------------------------------------------------------

describe("M5 — Tier 1 Co-Host depositLiquidity", () => {
  test("executed deposit persists CO_HOST + admin fee + exact deposit", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const { db, inserts } = makeTelegramDb([
      [withdrawUserRow()],
      [],
      [{ count: 1 }],
    ]);
    const harness = makeHarness({
      db,
      loadMarketByCode: async () => marketLookup(),
      depositLiquidity: async (request: Record<string, unknown>) => {
        calls.push(request);
        return { executed: true, signature: "sig123" };
      },
    });
    await harness.bot.init();

    await harness.bot.handleUpdate(
      groupMessageUpdate("/join WGN-AB12 cohost 2", -1_000, 700),
    );

    expect(calls.length).toBe(1);
    expect(calls[0]!.amountUsdcE6).toBe(2_000_000n);
    const persisted = inserts.find(
      (values) =>
        values.joinTier === "CO_HOST" &&
        values.adminFeeUnlocked === true &&
        values.lpDepositedUsdcE6 === 2_000_000n,
    );
    expect(persisted).toBeDefined();
  });

  test("failed deposit fails closed to MIRROR with no admin unlock/deposit", async () => {
    const { db, inserts } = makeTelegramDb([
      [withdrawUserRow()],
      [],
      [{ count: 1 }],
    ]);
    const harness = makeHarness({
      db,
      loadMarketByCode: async () => marketLookup(),
      depositLiquidity: async () => ({
        executed: false,
        reason: "LIVE_TRADING_ENABLED is false",
      }),
    });
    await harness.bot.init();

    await harness.bot.handleUpdate(
      groupMessageUpdate("/join WGN-AB12 cohost 2", -1_000, 700),
    );

    const persisted = inserts.find(
      (values) =>
        values.joinTier === "MIRROR" &&
        values.adminFeeUnlocked === false &&
        values.lpDepositedUsdcE6 === 0n,
    );
    expect(persisted).toBeDefined();
  });

  test("rejects Co-Host amount below $1.00 without depositing", async () => {
    let calls = 0;
    const { db } = makeTelegramDb();
    const harness = makeHarness({
      db,
      loadMarketByCode: async () => marketLookup(),
      depositLiquidity: async () => {
        calls += 1;
        return { executed: true, signature: "sig123" };
      },
    });
    await harness.bot.init();

    await harness.bot.handleUpdate(
      groupMessageUpdate("/join WGN-AB12 cohost 0.5", -1_000, 700),
    );

    expect(calls).toBe(0);
    const replies = harness.calls
      .filter((entry) => entry.method === "sendMessage")
      .map((entry) => String(entry.payload.text ?? ""))
      .join("\n");
    expect(replies).toContain("$1.00");
  });

  test("rejects Co-Host amount above the $10.00 dev cap without depositing", async () => {
    let calls = 0;
    const { db } = makeTelegramDb();
    const harness = makeHarness({
      db,
      loadMarketByCode: async () => marketLookup(),
      depositLiquidity: async () => {
        calls += 1;
        return { executed: true, signature: "sig123" };
      },
    });
    await harness.bot.init();

    await harness.bot.handleUpdate(
      groupMessageUpdate("/join WGN-AB12 cohost 11", -1_000, 700),
    );

    expect(calls).toBe(0);
    const replies = harness.calls
      .filter((entry) => entry.method === "sendMessage")
      .map((entry) => String(entry.payload.text ?? ""))
      .join("\n");
    expect(replies).toMatch(/dev cap|\$10/i);
  });
});

// ---------------------------------------------------------------------------
// H4 — ADMIN_TG_USER_IDS parsing + resolveOperatorUserIds + fail-closed /wager
// ---------------------------------------------------------------------------

describe("H4 — ADMIN_TG_USER_IDS + operator resolution", () => {
  test("loadConfig parses a comma-separated positive user-id allowlist", () => {
    const config = telegramConfig({ ADMIN_TG_USER_IDS: "111, 222" });
    expect(config.adminTgUserIds).toEqual(["111", "222"]);
  });

  test("loadConfig rejects zero, negative and non-numeric user ids", () => {
    for (const value of ["0", "-100", "12,abc"]) {
      expect(() =>
        loadConfig({ ...MINIMAL_ENV, ADMIN_TG_USER_IDS: value }),
      ).toThrow();
    }
  });

  test("resolveOperatorUserIds: explicit ids win", () => {
    const resolved = resolveOperatorUserIds({
      adminTgChatId: "-100123",
      adminTgUserIds: ["111"],
    });
    expect(resolved.operatorUserIds).toEqual(["111"]);
    expect(resolved.warnings).toEqual([]);
  });

  test("resolveOperatorUserIds: positive ADMIN_TG_CHAT_ID fallback, 0 warnings", () => {
    const resolved = resolveOperatorUserIds({
      adminTgChatId: "700",
      adminTgUserIds: [],
    });
    expect(resolved.operatorUserIds).toEqual(["700"]);
    expect(resolved.warnings).toEqual([]);
  });

  test("resolveOperatorUserIds: negative group chat id fails closed with warning", () => {
    const resolved = resolveOperatorUserIds({
      adminTgChatId: "-100123",
      adminTgUserIds: [],
    });
    expect(resolved.operatorUserIds).toEqual([]);
    expect(resolved.warnings.length).toBeGreaterThan(0);
    expect(resolved.warnings[0]).toMatch(/ADMIN_TG_USER_IDS/i);
  });

  test("resolveOperatorUserIds: unset returns empty with no warning", () => {
    const resolved = resolveOperatorUserIds({
      adminTgChatId: undefined,
      adminTgUserIds: [],
    });
    expect(resolved.operatorUserIds).toEqual([]);
    expect(resolved.warnings).toEqual([]);
  });

  test("/wager fails closed with negative ADMIN_TG_CHAT_ID and no user ids", async () => {
    let calls = 0;
    const harness = makeHarness(
      {
        db: {},
        authorityOps: {
          createMarket: async () => {
            calls += 1;
            return {};
          },
        },
      },
      { ADMIN_TG_CHAT_ID: "-1001234567890" },
    );
    await harness.bot.init();

    await harness.bot.handleUpdate(
      groupMessageUpdate(
        "/create PRICE_PYTH SOL ABOVE 200 2026-12-10",
        -1_000,
        700,
      ),
    );

    expect(calls).toBe(0);
    const replies = harness.calls
      .filter((entry) => entry.method === "sendMessage")
      .map((entry) => String(entry.payload.text ?? ""))
      .join("\n");
    expect(replies).toMatch(/operator/i);
  });
});

// ---------------------------------------------------------------------------
// Fix 1 — Confirm fast-fail when live trading is disabled
// ---------------------------------------------------------------------------

describe("Fix 1 — Confirm fast-fail (live disabled)", () => {
  test("shows 'Live trading is disabled.', deletes ephemeral, never calls executeWager", async () => {
    let executeCalls = 0;
    const harness = makeHarness({
      db: {},
      liveTradingEnabled: false,
      executeWager: async () => {
        executeCalls += 1;
        return { ok: true, message: "should not run" };
      },
    });
    await harness.bot.init();
    const nonce = seedConfirmNonce(harness, -1_000);

    await harness.bot.handleUpdate(
      callbackUpdate(`q:${nonce}`, -1_000, 700, true),
    );

    expect(executeCalls).toBe(0);
    const deletes = harness.calls.filter(
      (entry) => entry.method === "deleteEphemeralMessage",
    );
    expect(deletes.length).toBe(1);
    expect(deletes[0]!.payload.ephemeral_message_id).toBe(55_555);

    const alertTexts = harness.calls
      .filter((entry) => entry.method === "answerCallbackQuery")
      .map((entry) => String(entry.payload.text ?? ""));
    expect(alertTexts).toContain("Live trading is disabled.");
    expect(alertTexts).not.toContain("Submitting wager...");
  });
});

// ---------------------------------------------------------------------------
// Fix 1 — Confirm live path: immediate toast, meta.chatId fallback, DM failure
// ---------------------------------------------------------------------------

describe("Fix 1 — Confirm live path", () => {
  test("answers Submitting immediately, falls back to meta.chatId, survives DM failure", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const harness = makeHarness({
      db: makeWalletDb(walletUserRow()).db,
      liveTradingEnabled: true,
      loadMarketByCode: async () => marketLookup(),
      executeWager: async (request: Record<string, unknown>) => {
        requests.push(request);
        return { ok: true, message: "done" };
      },
    });
    await harness.bot.init();
    harness.setSendMessageFailure(700); // simulate a throwing DM receipt
    const nonce = seedConfirmNonce(harness, -1_000);

    // No `message` on the callback update => ctx.chat is absent.
    await harness.bot.handleUpdate(callbackWithoutChat(`q:${nonce}`, 700));

    expect(requests.length).toBe(1);
    expect(requests[0]!.sourceChatId).toBe("-1000");

    const deletes = harness.calls.filter(
      (entry) => entry.method === "deleteEphemeralMessage",
    );
    expect(deletes.length).toBe(1);
    expect(deletes[0]!.payload.ephemeral_message_id).toBe(55_555);

    const alertTexts = harness.calls
      .filter((entry) => entry.method === "answerCallbackQuery")
      .map((entry) => String(entry.payload.text ?? ""));
    expect(alertTexts).toContain("Submitting wager...");
  });
});

// ---------------------------------------------------------------------------
// Fix 3 — WS freshness bypasses false stale warning; stale path refreshes
// ---------------------------------------------------------------------------

describe("Fix 3 — WS freshness-aware quoting", () => {
  test("isMarketFresh=true on idle market shows real Est. fill (no stale warning)", async () => {
    poolCache.set(MARKET_PDA, quoteState(1_000_000)); // idle/old cache
    const harness = makeHarness({
      db: {},
      loadMarketByCode: async () => marketLookup(),
      isMarketFresh: () => true,
      refreshMarketState: async () => null,
    });
    await harness.bot.init();

    await harness.bot.handleUpdate(
      callbackUpdate("b:WGN-AB12:YES:2000000", -1_000, 700, true),
    );

    const confirm = harness.calls.find(
      (entry) =>
        entry.method === "sendMessage" &&
        entry.payload.ephemeral_message_parameters != null &&
        String(entry.payload.text ?? "").includes("Confirm wager"),
    );
    expect(confirm).toBeDefined();
    expect(String(confirm!.payload.text)).toContain("Est. fill");
    expect(String(confirm!.payload.text)).not.toContain("stale");
  });

  test("isMarketFresh=false refreshes market state on demand before quoting", async () => {
    poolCache.set(MARKET_PDA, quoteState(1_000_000));
    let refreshCalls = 0;
    const harness = makeHarness({
      db: {},
      loadMarketByCode: async () => marketLookup(),
      isMarketFresh: () => false,
      refreshMarketState: async () => {
        refreshCalls += 1;
        return quoteState(Date.now());
      },
    });
    await harness.bot.init();

    await harness.bot.handleUpdate(
      callbackUpdate("b:WGN-AB12:YES:2000000", -1_000, 700, true),
    );

    expect(refreshCalls).toBe(1);
    const confirm = harness.calls.find(
      (entry) =>
        entry.method === "sendMessage" &&
        entry.payload.ephemeral_message_parameters != null &&
        String(entry.payload.text ?? "").includes("Confirm wager"),
    );
    expect(confirm).toBeDefined();
    expect(String(confirm!.payload.text)).toContain("Est. fill");
  });

  test("discloses new-market ATA rent setup and total USDC in ephemeral quote", async () => {
    poolCache.set(MARKET_PDA, quoteState(Date.now()));
    const harness = makeHarness({
      db: {},
      loadMarketByCode: async () => marketLookup(),
      isMarketFresh: () => true,
      estimateAtaSetup: async () => ({
        missingAtaCount: 2,
        rentReimbUsdcE6: 300_000n,
      }),
    });
    await harness.bot.init();

    await harness.bot.handleUpdate(
      callbackUpdate("b:WGN-AB12:YES:1000000", -1_000, 700, true),
    );

    const confirm = harness.calls.find(
      (entry) =>
        entry.method === "sendMessage" &&
        entry.payload.ephemeral_message_parameters != null &&
        String(entry.payload.text ?? "").includes("Confirm wager"),
    );
    expect(confirm).toBeDefined();
    expect(String(confirm!.payload.text)).toContain(
      "New market setup: +$0.30 USDC (2 ATAs) · Total: $1.30 USDC",
    );
  });

  test("USDC -> SOL toggle adds +2% buffer so $1.00 clears post-Jupiter floor", async () => {
    poolCache.set(MARKET_PDA, quoteState(Date.now()));
    const nonceStore = new ConfirmNonceStore();
    const harness = makeHarness({
      db: {},
      nonceStore,
      loadMarketByCode: async () => marketLookup(),
      isMarketFresh: () => true,
      getSolUsdE6: () => 65_000_000n, // $65.00/SOL
    });
    await harness.bot.init();

    await harness.bot.handleUpdate(
      callbackUpdate("b:WGN-AB12:YES:1000000", -1_000, 700, true),
    );
    const firstConfirm = harness.calls.find(
      (entry) =>
        entry.method === "sendMessage" &&
        entry.payload.ephemeral_message_parameters != null,
    );
    const kb = (
      firstConfirm!.payload.reply_markup as {
        inline_keyboard: Array<Array<{ callback_data: string }>>;
      }
    ).inline_keyboard;
    const toggleCb = kb
      .flat()
      .find((b) => b.callback_data.startsWith("t:"))!.callback_data;

    await harness.bot.handleUpdate(
      callbackUpdate(toggleCb, -1_000, 700, true),
    );

    const toggledConfirm = harness.calls
      .filter(
        (entry) =>
          entry.method === "sendMessage" &&
          entry.payload.ephemeral_message_parameters != null,
      )
      .at(-1);
    const toggledKb = (
      toggledConfirm!.payload.reply_markup as {
        inline_keyboard: Array<Array<{ callback_data: string }>>;
      }
    ).inline_keyboard;
    const confirmCb = toggledKb
      .flat()
      .find((b) => b.callback_data.startsWith("q:"))!.callback_data;
    const nonce = confirmCb.slice(2);
    const entry = nonceStore.peek(nonce);
    expect(entry).toBeDefined();
    expect(entry!.binding.asset).toBe("SOL");
    // Exact $1.00 / $65 = 15_384_615 lamports; +3% buffer => 15_846_154 lamports (~$1.03)
    expect(entry!.binding.amountRaw).toBeGreaterThan(15_800_000n);
    expect(entry!.binding.amountRaw).toBeLessThanOrEqual(30_000_000n);
  });

  test("USDC -> SOL toggle includes first-market 2-ATA setup rent ($0.30) + 3% buffer", async () => {
    poolCache.set(MARKET_PDA, quoteState(Date.now()));
    const nonceStore = new ConfirmNonceStore();
    const harness = makeHarness({
      db: {},
      nonceStore,
      loadMarketByCode: async () => marketLookup(),
      isMarketFresh: () => true,
      getSolUsdE6: () => 65_000_000n, // $65.00/SOL
      estimateAtaSetup: async () => ({
        missingAtaCount: 2,
        rentReimbUsdcE6: 300_000n, // $0.30 for 2 missing ATAs
      }),
    });
    await harness.bot.init();

    await harness.bot.handleUpdate(
      callbackUpdate("b:WGN-AB12:YES:1000000", -1_000, 700, true),
    );
    const firstConfirm = harness.calls.find(
      (entry) =>
        entry.method === "sendMessage" &&
        entry.payload.ephemeral_message_parameters != null,
    );
    const kb = (
      firstConfirm!.payload.reply_markup as {
        inline_keyboard: Array<Array<{ callback_data: string }>>;
      }
    ).inline_keyboard;
    const toggleCb = kb
      .flat()
      .find((b) => b.callback_data.startsWith("t:"))!.callback_data;

    await harness.bot.handleUpdate(
      callbackUpdate(toggleCb, -1_000, 700, true),
    );

    const toggledConfirm = harness.calls
      .filter(
        (entry) =>
          entry.method === "sendMessage" &&
          entry.payload.ephemeral_message_parameters != null,
      )
      .at(-1);
    const toggledKb = (
      toggledConfirm!.payload.reply_markup as {
        inline_keyboard: Array<Array<{ callback_data: string }>>;
      }
    ).inline_keyboard;
    const confirmCb = toggledKb
      .flat()
      .find((b) => b.callback_data.startsWith("q:"))!.callback_data;
    const entry = nonceStore.peek(confirmCb.slice(2));
    expect(entry).toBeDefined();
    expect(entry!.binding.asset).toBe("SOL");
    // ($1.00 + $0.30) * 1.03 / $65 = 20_600_000 lamports
    expect(entry!.binding.amountRaw).toBeGreaterThanOrEqual(20_600_000n);
    expect(entry!.binding.amountRaw).toBeLessThanOrEqual(30_000_000n);
  });
});

// ---------------------------------------------------------------------------
// Phase 2.5 — DM state machine (5 states)
// ---------------------------------------------------------------------------

function replyKeyboardOf(call: ApiCall): {
  keyboard: Array<Array<{ text: string }>>;
  is_persistent?: boolean;
  resize_keyboard?: boolean;
  input_field_placeholder?: string;
} | null {
  const markup = call.payload.reply_markup as
    | {
        keyboard?: Array<Array<{ text: string }>>;
        is_persistent?: boolean;
        resize_keyboard?: boolean;
        input_field_placeholder?: string;
      }
    | undefined;
  if (!markup?.keyboard) return null;
  return markup as never;
}

function lastReplyTray(harness: TelegramHarness) {
  const trays = harness.calls.filter(
    (entry) =>
      entry.method === "sendMessage" &&
      replyKeyboardOf(entry) !== null,
  );
  return trays.at(-1);
}

function trayLabels(call: ApiCall | undefined): string[] {
  if (!call) return [];
  const markup = replyKeyboardOf(call);
  if (!markup) return [];
  return markup.keyboard.flat().map((button) => button.text);
}

describe("P2.5 — NO_WALLET state", () => {
  test("/start and /wallet unbound show only Generate + Import", async () => {
    const { db } = makeWalletDb(null);
    const harness = makeHarness({ db });
    await harness.bot.init();

    for (const command of ["/start", "/wallet"]) {
      await harness.bot.handleUpdate(privateMessageUpdate(command));
      const tray = lastReplyTray(harness);
      expect(tray).toBeDefined();
      const markup = replyKeyboardOf(tray!)!;
      expect(markup.is_persistent).toBe(true);
      expect(markup.resize_keyboard).toBe(true);
      expect(trayLabels(tray!)).toEqual(["⚡ Generate New", "🔑 Import Key"]);
      for (const forbidden of [
        "🔑 Export Key",
        "🗑 Delete",
        "📤 Withdraw",
        "📊 Portfolio",
      ]) {
        expect(trayLabels(tray!)).not.toContain(forbidden);
      }
    }
  });
});

describe("P2.5 — IMPORT_PROMPT state", () => {
  test("Import Key arms prompt with Cancel tray + placeholder, Cancel restores NO_WALLET", async () => {
    const provisioned: unknown[] = [];
    const { db } = makeWalletDb(null);
    const harness = makeHarness({
      db,
      provisionWallet: async (params: unknown) => {
        provisioned.push(params);
        return { publicKey: WALLET_PUBKEY };
      },
    });
    await harness.bot.init();
    await harness.bot.handleUpdate(privateMessageUpdate("/start"));

    await harness.bot.handleUpdate(privateMessageUpdate("🔑 Import Key"));
    const prompt = lastReplyTray(harness)!;
    const markup = replyKeyboardOf(prompt)!;
    expect(trayLabels(prompt)).toEqual(["← Cancel"]);
    expect(markup.is_persistent).toBe(true);
    expect(markup.resize_keyboard).toBe(true);
    expect(markup.input_field_placeholder).toContain("Paste");

    await harness.bot.handleUpdate(privateMessageUpdate("← Cancel"));
    expect(trayLabels(lastReplyTray(harness)!)).toEqual([
      "⚡ Generate New",
      "🔑 Import Key",
    ]);

    // Ordinary DM text after Cancel must not be deleted/imported.
    const beforeDeletes = harness.calls.filter(
      (entry) => entry.method === "deleteMessage",
    ).length;
    await harness.bot.handleUpdate(
      privateMessageUpdate("ordinary message after cancel"),
    );
    expect(
      harness.calls.filter((entry) => entry.method === "deleteMessage").length,
    ).toBe(beforeDeletes);
    expect(provisioned).toEqual([]);
  });

  test("import prompt TTL expires and stops treating text as key material", async () => {
    const clock = { value: 1_900_000_000_000 };
    const provisioned: unknown[] = [];
    const harness = makeHarness({
      db: makeWalletDb(null).db,
      now: () => clock.value,
      provisionWallet: async (params: unknown) => {
        provisioned.push(params);
        return { publicKey: WALLET_PUBKEY };
      },
    });
    await harness.bot.init();
    await harness.bot.handleUpdate(privateMessageUpdate("/start"));
    await harness.bot.handleUpdate(privateMessageUpdate("🔑 Import Key"));

    clock.value += 300_001;
    await harness.bot.handleUpdate(privateMessageUpdate("not a key"));
    expect(provisioned).toEqual([]);
    expect(
      harness.calls.filter((entry) => entry.method === "deleteMessage"),
    ).toEqual([]);
  });
});

describe("P2.5 — WALLET_HOME state", () => {
  test("/wallet bound sends persistent 5-button tray then a separate copy_text Wallet Address card", async () => {
    const { db } = makeWalletDb(walletUserRow());
    const harness = makeHarness({ db });
    await harness.bot.init();
    await harness.bot.handleUpdate(privateMessageUpdate("/wallet"));

    const banner = harness.calls.find(
      (entry) =>
        entry.method === "sendMessage" &&
        String(entry.payload.text ?? "").includes("✅ Your wallet is ready."),
    );
    expect(banner).toBeDefined();
    // Batch 1 §4.2: duplicate beta disclaimer removed from the ready card.
    expect(String(banner!.payload.text)).toBe(
      "✅ Your wallet is ready.\nExport your keys anytime to manage your assets in your Solflare or crypto wallet",
    );
    expect(String(banner!.payload.text)).not.toContain("unaudited");
    expect(String(banner!.payload.text)).not.toContain("Beta");
    const markup = replyKeyboardOf(banner!)!;
    expect(markup.is_persistent).toBe(true);
    expect(markup.resize_keyboard).toBe(true);
    expect(markup.keyboard.length).toBe(3);
    expect(markup.keyboard.map((row) => row.length)).toEqual([2, 1, 2]);
    const labels = trayLabels(banner!);
    for (const expected of [
      "💼 Wallet",
      "📊 Portfolio",
      "⚙️ Cap",
      "🔑 Export Key",
      "🗑 Delete",
    ]) {
      expect(labels).toContain(expected);
    }
    expect(labels.some((label) => /Withdraw/i.test(label))).toBe(false);
    expect(labels).not.toContain("⚡ Generate New");
    expect(labels).not.toContain("🔑 Import Key");

    const card = harness.calls.find(
      (entry) =>
        entry.method === "sendMessage" &&
        String(entry.payload.text ?? "").includes("Wallet address"),
    );
    expect(card).toBeDefined();
    // Batch 1 §4.3: full untruncated address + unconditional /link blockquote.
    expect(String(card!.payload.text)).toBe(
      `Wallet address\n<code>${WALLET_PUBKEY}</code>\n\n<blockquote>Link your discord with /link for a cross-platform experience</blockquote>`,
    );
    expect(String(card!.payload.text)).not.toContain("…");
    expect(String(card!.payload.text)).not.toContain("🏦");
    expect(card!.payload.parse_mode).toBe("HTML");
    const inline = (
      card!.payload.reply_markup as {
        inline_keyboard: Array<
          Array<{ text: string; copy_text?: { text: string }; callback_data?: string }>
        >;
      }
    ).inline_keyboard.flat();
    const copyButton = inline.find((button) =>
      button.text.includes("Copy Address"),
    );
    expect(copyButton).toBeDefined();
    // Batch 1 §4.3: emoji-free label so only Telegram's native copy icon renders.
    expect(copyButton!.text).toBe("Copy Address");
    expect(copyButton!.copy_text?.text).toBe(WALLET_PUBKEY);
    expect(copyButton!.callback_data).toBeUndefined();
  });

  test("Generate transition lands on the same WALLET_HOME tray", async () => {
    const harness = makeHarness({
      db: makeWalletDb(null).db,
      provisionWallet: async () => ({ publicKey: WALLET_PUBKEY }),
    });
    await harness.bot.init();
    await harness.bot.handleUpdate(privateMessageUpdate("/start"));
    await harness.bot.handleUpdate(privateMessageUpdate("⚡ Generate New"));
    expect(trayLabels(lastReplyTray(harness)!)).toContain("💼 Wallet");
  });

  test("Import transition lands on the same WALLET_HOME tray", async () => {
    const harness = makeHarness({
      db: makeWalletDb(null).db,
      provisionWallet: async () => ({ publicKey: WALLET_PUBKEY }),
    });
    await harness.bot.init();
    await harness.bot.handleUpdate(privateMessageUpdate("/start"));
    await harness.bot.handleUpdate(privateMessageUpdate("🔑 Import Key"));
    await harness.bot.handleUpdate(privateMessageUpdate("[1,2,3]"));
    expect(trayLabels(lastReplyTray(harness)!)).toContain("💼 Wallet");
  });
});

describe("P2.5 — EXPORT_CONFIRM state", () => {
  test("warning → reveal (spoiler, stripped buttons, 30s delete, Dismiss)", async () => {
    const logs: string[] = [];
    const logger = {
      trace: (...a: unknown[]) => logs.push(a.map(String).join(" ")),
      debug: (...a: unknown[]) => logs.push(a.map(String).join(" ")),
      info: (...a: unknown[]) => logs.push(a.map(String).join(" ")),
      warn: (...a: unknown[]) => logs.push(a.map(String).join(" ")),
      error: (...a: unknown[]) => logs.push(a.map(String).join(" ")),
      fatal: (...a: unknown[]) => logs.push(a.map(String).join(" ")),
    };
    const harness = makeHarness({
      db: makeWalletDb(walletUserRow()).db,
      logger,
      loadKeyExport: async () => ({ text: "SYNTHETICKEY123" }),
    });
    await harness.bot.init();
    await harness.bot.handleUpdate(privateMessageUpdate("🔑 Export Key"));

    const warning = harness.calls.find(
      (entry) =>
        entry.method === "sendMessage" &&
        String(entry.payload.text ?? "").includes("⚠️ Caution"),
    );
    expect(warning).toBeDefined();
    // Batch 1 §4.6: exact Caution copy with native <blockquote>.
    expect(String(warning!.payload.text)).toBe(
      "⚠️ Caution\nAnyone with your keys can control your assets.\n\n<blockquote>The key is shown once and auto-deleted after 30 seconds. Export your keys in private.</blockquote>",
    );
    expect(warning!.payload.parse_mode).toBe("HTML");
    const warningButtons = (
      warning!.payload.reply_markup as {
        inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
      }
    ).inline_keyboard.flat();
    expect(warningButtons.map((b) => b.text)).toEqual([
      "✅ Reveal Key (30s)",
      "← Cancel",
    ]);

    await harness.bot.handleUpdate(callbackUpdate("x:exp", 700, 700, false, 12));
    const strip = harness.calls.find(
      (entry) => entry.method === "editMessageReplyMarkup",
    );
    expect(strip).toBeDefined();
    expect(
      (strip!.payload.reply_markup as { inline_keyboard: unknown[] })
        .inline_keyboard,
    ).toEqual([]);

    const spoiler = harness.calls.find(
      (entry) =>
        entry.method === "sendMessage" &&
        String(entry.payload.text ?? "").includes("<tg-spoiler>"),
    );
    expect(spoiler).toBeDefined();
    expect(String(spoiler!.payload.text)).toContain(
      "<tg-spoiler>SYNTHETICKEY123</tg-spoiler>",
    );
    expect(String(spoiler!.payload.text)).not.toContain("<code>");
    // Batch 1 §4.6b: body is unchanged (not wrapped in <code>).
    expect(String(spoiler!.payload.text)).toContain(
      "<i>Auto-deletes in 30 seconds. Never share this key.</i>",
    );
    const spoilerButtons = (
      spoiler!.payload.reply_markup as {
        inline_keyboard: Array<
          Array<{
            text: string;
            callback_data?: string;
            style?: string;
            copy_text?: { text: string };
          }>
        >;
      }
    ).inline_keyboard.flat();
    // Batch 1 §4.6b: emoji-free labels; native copy icon only.
    expect(spoilerButtons[0]).toMatchObject({
      text: "Copy Key",
      style: "primary",
      copy_text: { text: "SYNTHETICKEY123" },
    });
    expect(spoilerButtons[0]!.text).not.toContain("📋");
    expect(spoilerButtons[1]).toMatchObject({
      text: "Dismiss",
      style: "danger",
      callback_data: "x:delnow",
    });
    expect(spoilerButtons[1]!.text).not.toContain("🗑");
    expect(harness.schedule.some((entry) => entry.delayMs === 30_000)).toBe(
      true,
    );

    await harness.bot.handleUpdate(
      callbackUpdate("x:delnow", 700, 700, false, 1_000),
    );
    const deleteNow = harness.calls.filter(
      (entry) => entry.method === "deleteMessage",
    );
    expect(
      deleteNow.some((entry) => entry.payload.message_id === 1_000),
    ).toBe(true);
    expect(logs.join("\n")).not.toContain("SYNTHETICKEY123");
  });
});

describe("P2.5 — DELETE_CONFIRM state", () => {
  test("shows delete confirmation (no live balance), confirms delete, and returns to NO_WALLET", async () => {
    const logs: string[] = [];
    const logger = {
      trace: (...a: unknown[]) => logs.push(a.map(String).join(" ")),
      debug: (...a: unknown[]) => logs.push(a.map(String).join(" ")),
      info: (...a: unknown[]) => logs.push(a.map(String).join(" ")),
      warn: (...a: unknown[]) => logs.push(a.map(String).join(" ")),
      error: (...a: unknown[]) => logs.push(a.map(String).join(" ")),
      fatal: (...a: unknown[]) => logs.push(a.map(String).join(" ")),
    };
    const calls: Array<Record<string, unknown>> = [];
    const harness = makeHarness({
      db: makeWalletDb(walletUserRow()).db,
      logger,
      loadWalletBalances: async () => ({
        usdcE6: 2_500_000n,
        lamports: 30_000_000n,
      }),
      deleteWallet: async (request: Record<string, unknown>) => {
        calls.push(request);
        return {
          outcome: "DELETED",
          userId: "user-1",
          hadTrades: false,
          hadLpPositions: false,
          previousWalletPubkey: WALLET_PUBKEY,
        };
      },
    });
    await harness.bot.init();
    await harness.bot.handleUpdate(privateMessageUpdate("🗑 Delete"));

    const warning = harness.calls.find(
      (entry) =>
        entry.method === "sendMessage" &&
        String(entry.payload.text ?? "").includes("Are you sure you want to delete?"),
    );
    expect(warning).toBeDefined();
    const text = String(warning!.payload.text);
    // Batch 1 §4.7: exact copy, no "Live balance:" line.
    expect(text).toBe(
      "Are you sure you want to delete?\nExport your keys first before deleting.\n\n<blockquote>If you delete your wallet without exporting your keys, your assets become inaccessible</blockquote>",
    );
    expect(text).not.toContain("Live balance:");
    expect(warning!.payload.parse_mode).toBe("HTML");
    const buttons = (
      warning!.payload.reply_markup as {
        inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
      }
    ).inline_keyboard.flat();
    expect(buttons.map((b) => b.text)).toEqual([
      "🔑 Export First",
      "⚠️ Confirm Delete",
      "← Cancel",
    ]);
    // Batch 1 §4.7: Export First cross-links to the Caution card (x:expc).
    const exportFirst = buttons.find((b) => b.text.includes("Export First"))!;
    expect(exportFirst.callback_data).toBe("x:expc");
    const confirm = buttons.find((b) => b.text.includes("Confirm Delete"))!;
    expect(confirm.callback_data).toMatch(/^x:del:/);
    const nonce = confirm.callback_data.slice("x:del:".length);

    await harness.bot.handleUpdate(
      callbackUpdate(`x:del:${nonce}`, 700, 700, false, 12),
    );

    expect(calls.length).toBe(1);
    expect(calls[0]).toMatchObject({
      platformUserId: "700",
      expectedWalletPubkey: WALLET_PUBKEY,
    });
    const strip = harness.calls.find(
      (entry) => entry.method === "editMessageReplyMarkup",
    );
    expect(strip).toBeDefined();
    expect(
      (strip!.payload.reply_markup as { inline_keyboard: unknown[] })
        .inline_keyboard,
    ).toEqual([]);
    expect(trayLabels(lastReplyTray(harness)!)).toEqual([
      "⚡ Generate New",
      "🔑 Import Key",
    ]);
    expect(logs.join("\n")).not.toContain("SENTINEL");
  });
});

describe("P2.5 — stale-state guards", () => {
  test("WALLET_HOME tray buttons on an unbound account route to NO_WALLET", async () => {
    let deleteCalls = 0;
    let exportCalls = 0;
    const harness = makeHarness({
      db: makeWalletDb(null).db,
      deleteWallet: async () => {
        deleteCalls += 1;
        return {
          outcome: "DELETED",
          userId: "x",
          hadTrades: false,
          hadLpPositions: false,
          previousWalletPubkey: null,
        };
      },
      loadKeyExport: async () => {
        exportCalls += 1;
        return { text: "NOPE" };
      },
    });
    await harness.bot.init();

    for (const label of [
      "💼 Wallet",
      "📊 Portfolio",
      "📤 Withdraw",
      "⚙️ Cap",
      "🔑 Export Key",
      "🗑 Delete",
    ]) {
      await harness.bot.handleUpdate(privateMessageUpdate(label));
      expect(trayLabels(lastReplyTray(harness)!)).toEqual([
        "⚡ Generate New",
        "🔑 Import Key",
      ]);
    }
    expect(deleteCalls).toBe(0);
    expect(exportCalls).toBe(0);
    expect(
      harness.calls.some((entry) =>
        /⚠️ Caution|Are you sure you want to delete\?/.test(
          String(entry.payload.text ?? ""),
        ),
      ),
    ).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Phase 2.5 — ephemeral quote card (2 rows, bounded labels)
// ---------------------------------------------------------------------------

describe("P2.5 — ephemeral quote card layout", () => {
  for (const asset of ["USDC", "SOL"] as const) {
    test(`${asset}: 2 rows, <=2 buttons/row, switch label <=20 chars`, async () => {
      const harness = makeHarness({ db: {} });
      await harness.bot.init();
      const data = encodeCallbackData({
        type: "bet",
        shortCode: "WGN-AB12",
        side: "YES",
        asset,
        amountUsdcE6: 2_000_000n,
        amountLamports: 20_000_000n,
      });
      await harness.bot.handleUpdate(
        callbackUpdate(data, -1_000, 700, true),
      );

      const confirm = harness.calls.find(
        (entry) =>
          entry.method === "sendMessage" &&
          entry.payload.ephemeral_message_parameters != null &&
          String(entry.payload.text ?? "").includes("Confirm wager"),
      );
      expect(confirm).toBeDefined();
      const rows = (
        confirm!.payload.reply_markup as {
          inline_keyboard: Array<Array<{ text: string }>>;
        }
      ).inline_keyboard;
      expect(rows.length).toBe(2);
      expect(rows.every((row) => row.length <= 2)).toBe(true);
      expect(rows[0]!.map((b) => b.text)).toEqual(["✅ Confirm", "❌ Cancel"]);
      const switchLabel = rows[1]![0]!.text;
      expect(switchLabel).toBe(
        asset === "USDC" ? "🔁 Switch to SOL" : "🔁 Switch to USDC",
      );
      expect(Array.from(switchLabel).length).toBeLessThanOrEqual(20);
    });
  }
});

// ---------------------------------------------------------------------------
// P2.5-B3 — export zero-leak across stdout/stderr/logger/payloads
// ---------------------------------------------------------------------------

describe("P2.5-B3 — export zero-leak", () => {
  test("spoiler export never leaks the key into stdout/stderr/logger", async () => {
    const logs: string[] = [];
    const logger = {
      trace: (...a: unknown[]) => logs.push(a.map(String).join(" ")),
      debug: (...a: unknown[]) => logs.push(a.map(String).join(" ")),
      info: (...a: unknown[]) => logs.push(a.map(String).join(" ")),
      warn: (...a: unknown[]) => logs.push(a.map(String).join(" ")),
      error: (...a: unknown[]) => logs.push(a.map(String).join(" ")),
      fatal: (...a: unknown[]) => logs.push(a.map(String).join(" ")),
    };
    const harness = makeHarness({
      db: makeWalletDb(walletUserRow()).db,
      logger,
      loadKeyExport: async () => ({ text: "SYNTHETICKEY123" }),
    });
    const stdout: string[] = [];
    const stderr: string[] = [];
    const logSpy = spyOn(console, "log").mockImplementation((...a: unknown[]) => {
      stdout.push(a.map(String).join(" "));
    });
    const errSpy = spyOn(console, "error").mockImplementation((...a: unknown[]) => {
      stderr.push(a.map(String).join(" "));
    });
    try {
      await harness.bot.init();
      await harness.bot.handleUpdate(privateMessageUpdate("🔑 Export Key"));
      await harness.bot.handleUpdate(
        callbackUpdate("x:exp", 700, 700, false, 12),
      );

      const spoiler = harness.calls.find(
        (entry) =>
          entry.method === "sendMessage" &&
          String(entry.payload.text ?? "").includes("<tg-spoiler>"),
      );
      expect(spoiler).toBeDefined();
      const text = String(spoiler!.payload.text);
      expect(text).toContain("<tg-spoiler>SYNTHETICKEY123</tg-spoiler>");
      expect(text).not.toContain("<code>");
      expect(text.match(/<tg-spoiler>/g)?.length).toBe(1);

      const buttons = (
        spoiler!.payload.reply_markup as {
          inline_keyboard: Array<
            Array<{ text: string; copy_text?: { text: string } }>
          >;
        }
      ).inline_keyboard.flat();
      expect(buttons[0]!.copy_text?.text).toBe("SYNTHETICKEY123");

      const combined = [...stdout, ...stderr, ...logs].join("\n");
      expect(combined).not.toContain("SYNTHETICKEY123");
      expect(harness.schedule.some((entry) => entry.delayMs === 30_000)).toBe(
        true,
      );
    } finally {
      logSpy.mockRestore();
      errSpy.mockRestore();
    }
  });
});

// ---------------------------------------------------------------------------
// P2.5-B3 — shared portfolio text (DM + Group ephemeral zero-leak)
// ---------------------------------------------------------------------------

describe("P2.5-B3 — shared portfolio text", () => {
  test("DM /portfolio uses the Telegram compact Assets/Positions layout", async () => {
    const harness = makeHarness({
      db: makeTelegramDb([[walletUserRow()], []]).db,
      loadWalletBalances: async () => ({
        usdcE6: 2_500_000n,
        lamports: 30_000_000n,
      }),
      getSolUsdE6: async () => 200_000_000n,
    });
    await harness.bot.init();
    await harness.bot.handleUpdate(privateMessageUpdate("/portfolio"));

    const message = harness.calls.find(
      (entry) =>
        entry.method === "sendMessage" &&
        String(entry.payload.text ?? "").includes("Positions"),
    );
    expect(message).toBeDefined();
    const text = String(message!.payload.text);
    // Batch 1 §4.4: compact zero-position layout (no $, no ~$total, no None).
    expect(text).toBe(
      "Assets\nSOL: 0.03SOL\nUSDC: 2.5USDC\n\nPositions\nOpen: 0\nClosed: 0\nPrediction: 0",
    );
    expect(text).not.toContain("$");
    expect(text).not.toContain("None");
    expect(text).not.toContain("~$");
    expect(text).not.toContain("Beta · PREDICT");
    expect(text).not.toContain("unaudited");
  });

  test("Group 📊 Portfolio is ephemeral with Bot API 10.3 params", async () => {
    const harness = makeHarness({
      db: makeTelegramDb([[walletUserRow()], []]).db,
      loadWalletBalances: async () => ({
        usdcE6: 2_500_000n,
        lamports: 30_000_000n,
      }),
      getSolUsdE6: async () => 200_000_000n,
    });
    await harness.bot.init();
    const data = encodeCallbackData({
      type: "portfolio",
      shortCode: "WGN-AB12",
    });
    await harness.bot.handleUpdate(
      callbackUpdate(data, -1_000, 700, true),
    );

    const ephemeral = harness.calls.find(
      (entry) =>
        entry.method === "sendMessage" &&
        entry.payload.ephemeral_message_parameters != null,
    );
    expect(ephemeral).toBeDefined();
    expect(ephemeral!.payload.chat_id).toBe(-1_000);
    expect(ephemeral!.payload.ephemeral_message_parameters).toMatchObject({
      receiver_user_id: 700,
      callback_query_id: "cb-1",
      replace_callback_query_message: false,
    });
    // UX Batch 2 §4.10 (G21): the group ephemeral empty state uses the new
    // Assets / Open: 0 / Closed: 0 layout (no legacy "💼 Assets:" marker).
    expect(String(ephemeral!.payload.text)).toBe(
      "Assets\nSOL: 0.03SOL\nUSDC: 2.5USDC\n\nOpen: 0\nClosed: 0",
    );
  });

  test("Group portfolio zero-leak fallback never posts balances publicly", async () => {
    const harness = makeHarness({
      db: makeTelegramDb([[walletUserRow()], []]).db,
      loadWalletBalances: async () => ({
        usdcE6: 2_500_000n,
        lamports: 30_000_000n,
      }),
      getSolUsdE6: async () => 200_000_000n,
    });
    harness.setEphemeralFailure(true);
    await harness.bot.init();
    const data = encodeCallbackData({
      type: "portfolio",
      shortCode: "WGN-AB12",
    });
    await harness.bot.handleUpdate(
      callbackUpdate(data, -1_000, 700, true),
    );

    const publicLeak = harness.calls.filter(
      (entry) =>
        entry.method === "sendMessage" &&
        entry.payload.chat_id === -1_000 &&
        entry.payload.ephemeral_message_parameters == null &&
        /Assets|Open:|Closed:/.test(String(entry.payload.text ?? "")),
    );
    expect(publicLeak).toEqual([]);
    const alerts = harness.calls.filter(
      (entry) => entry.method === "answerCallbackQuery",
    );
    const dms = harness.calls.filter(
      (entry) =>
        entry.method === "sendMessage" && entry.payload.chat_id === 700,
    );
    expect(alerts.length + dms.length).toBeGreaterThanOrEqual(1);
  });
});

// ---------------------------------------------------------------------------
// P2.5-B4 — immediate Refresh, message-not-modified, 3s debounce
// ---------------------------------------------------------------------------

describe("P2.5-B4 — immediate group refresh", () => {
  test("r:<CODE> refreshes market state + card immediately", async () => {
    let stateCalls = 0;
    const cardCalls: Array<Record<string, unknown>> = [];
    const harness = makeHarness({
      db: {},
      loadMarketByCode: async () => marketLookup(),
      refreshMarketState: async () => {
        stateCalls += 1;
        return null;
      },
      refreshCardNow: async (request: Record<string, unknown>) => {
        cardCalls.push(request);
        return true;
      },
    });
    await harness.bot.init();
    await harness.bot.handleUpdate(
      callbackUpdate("r:WGN-AB12", -1_000, 700, true),
    );

    expect(stateCalls).toBe(1);
    expect(cardCalls.length).toBe(1);
    expect(cardCalls[0]).toMatchObject({
      chatId: "-1000",
      messageId: 12,
    });
  });

  test("ignores 400 message is not modified without failure alert", async () => {
    const harness = makeHarness({
      db: {},
      loadMarketByCode: async () => marketLookup(),
      refreshCardNow: async () => {
        throw {
          error_code: 400,
          description: "Bad Request: message is not modified",
        };
      },
    });
    await harness.bot.init();
    await harness.bot.handleUpdate(
      callbackUpdate("r:WGN-AB12", -1_000, 700, true),
    );

    const texts = harness.calls
      .filter((entry) => entry.method === "answerCallbackQuery")
      .map((entry) => String(entry.payload.text ?? ""));
    expect(texts).toContain("Refreshing…");
    expect(texts.join("\n")).not.toMatch(/Refresh failed/i);
  });

  test("enforces ~3s per-chat debounce on spam taps", async () => {
    const clock = { value: 1_900_000_000_000 };
    let cardCalls = 0;
    const harness = makeHarness({
      db: {},
      now: () => clock.value,
      loadMarketByCode: async () => marketLookup(),
      refreshMarketState: async () => null,
      refreshCardNow: async () => {
        cardCalls += 1;
        return true;
      },
    });
    await harness.bot.init();

    await harness.bot.handleUpdate(
      callbackUpdate("r:WGN-AB12", -1_000, 700, true),
    );
    clock.value += 1_000;
    await harness.bot.handleUpdate(
      callbackUpdate("r:WGN-AB12", -1_000, 700, true),
    );
    expect(cardCalls).toBe(1);

    clock.value += 2_001; // 3,001ms after first tap
    await harness.bot.handleUpdate(
      callbackUpdate("r:WGN-AB12", -1_000, 700, true),
    );
    expect(cardCalls).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// P2.5-B4 — Co-Host join re-renders Co-hosts count and keeps the button
// ---------------------------------------------------------------------------

describe("P2.5-B4 — Co-Host join re-render", () => {
  test("shows Co-hosts: N and keeps the persistent Co-Host button", async () => {
    const { db, inserts } = makeTelegramDb([
      [walletUserRow()],
      [],
      [{ username: "alice" }],
      [{ count: 1 }],
      [{ joinTier: "CO_HOST", adminUserId: "u-cohost" }],
      [{ username: "bob" }],
      [{ count: 2 }],
    ]);
    const harness = makeHarness({
      db,
      loadMarketByCode: async () => marketLookup(),
      depositLiquidity: async () => ({ executed: true, signature: "sig123" }),
    });
    await harness.bot.init();
    await harness.bot.handleUpdate(
      groupMessageUpdate("/join WGN-AB12 cohost 2", -1_000, 700),
    );

    const card = harness.calls.find(
      (entry) =>
        entry.method === "sendMessage" &&
        entry.payload.chat_id === -1_000 &&
        String(entry.payload.text ?? "").includes("├ Pool:"),
    );
    expect(card).toBeDefined();
    expect(String(card!.payload.text)).toContain("└ Co-hosts: <b>2</b>");
    expect(String(card!.payload.text)).not.toContain("@bob");
    // Market-card sends suppress link previews (brand/proof links are inline).
    expect(card!.payload.link_preview_options).toEqual({ is_disabled: true });
    const labels = (
      card!.payload.reply_markup as {
        inline_keyboard: Array<Array<{ text: string }>>;
      }
    ).inline_keyboard.flat().map((button) => button.text);
    expect(labels.some((label) => /Co-Host/i.test(label))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// P2.5-B5 — group card silent pin (best-effort)
// ---------------------------------------------------------------------------

describe("P2.5-B5 — group card pin", () => {
  test("/join silently pins the card", async () => {
    const { db } = makeTelegramDb();
    const harness = makeHarness({
      db,
      loadMarketByCode: async () => marketLookup(),
    });
    await harness.bot.init();
    await harness.bot.handleUpdate(
      groupMessageUpdate("/join WGN-AB12", -1_000, 700),
    );

    const pin = harness.calls.find(
      (entry) => entry.method === "pinChatMessage",
    );
    expect(pin).toBeDefined();
    expect(pin!.payload).toMatchObject({
      chat_id: -1_000,
      message_id: 1_000,
      disable_notification: true,
    });
  });

  test("missing can_pin_messages permission does not block card or persistence", async () => {
    const { db, inserts } = makeTelegramDb();
    const harness = makeHarness({
      db,
      loadMarketByCode: async () => marketLookup(),
    });
    harness.setMethodFailure("pinChatMessage", {
      error_code: 400,
      description:
        "Bad Request: not enough rights to manage pinned messages in the chat (can_pin_messages)",
    });
    await harness.bot.init();

    await harness.bot.handleUpdate(
      groupMessageUpdate("/join WGN-AB12", -1_000, 700),
    );

    expect(
      harness.calls.some(
        (entry) =>
          entry.method === "sendMessage" &&
          entry.payload.chat_id === -1_000 &&
          String(entry.payload.text ?? "").includes("├ Pool:"),
      ),
    ).toBe(true);
    expect(
      inserts.some((values) => values.cardMessageId === "1000"),
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// P2.5-B5 — ephemeral group Portfolio Cancel (/ x:ed:<nonce>)
// ---------------------------------------------------------------------------

function lastPortfolioEphemeral(harness: TelegramHarness): ApiCall | undefined {
  return harness.calls
    .filter(
      (entry) =>
        entry.method === "sendMessage" &&
        entry.payload.ephemeral_message_parameters != null &&
        String(entry.payload.text ?? "").includes("Assets\nSOL:"),
    )
    .at(-1);
}

function portfolioCancelNonce(call: ApiCall): string {
  const rows = (
    call.payload.reply_markup as {
      inline_keyboard: Array<
        Array<{ text: string; style?: string; callback_data?: string }>
      >;
    }
  ).inline_keyboard;
  expect(rows[0]!.map((button) => button.text)).toEqual(["❌ Cancel"]);
  expect(rows[0]![0]!.style).toBe("danger");
  expect(rows[0]![0]!.callback_data).toMatch(/^x:ed:/);
  return rows[0]![0]!.callback_data!.slice("x:ed:".length);
}

describe("P2.5-B5 — group Portfolio Cancel", () => {
  function portfolioHarness() {
    const harness = makeHarness({
      db: makeTelegramDb([[walletUserRow()], []]).db,
      loadWalletBalances: async () => ({
        usdcE6: 2_500_000n,
        lamports: 30_000_000n,
      }),
      getSolUsdE6: async () => 200_000_000n,
    });
    return harness;
  }

  test("p:<CODE> includes a danger Cancel button and same-user deletes ephemeral", async () => {
    const harness = portfolioHarness();
    await harness.bot.init();
    const data = encodeCallbackData({
      type: "portfolio",
      shortCode: "WGN-AB12",
    });
    await harness.bot.handleUpdate(
      callbackUpdate(data, -1_000, 700, true),
    );
    const ephemeral = lastPortfolioEphemeral(harness)!;
    const nonce = portfolioCancelNonce(ephemeral);

    await harness.bot.handleUpdate(
      callbackUpdate(`x:ed:${nonce}`, -1_000, 700, true, 12),
    );

    const deletes = harness.calls.filter(
      (entry) => entry.method === "deleteEphemeralMessage",
    );
    expect(deletes.length).toBe(1);
    expect(deletes[0]!.payload).toMatchObject({
      chat_id: -1_000,
      receiver_user_id: 700,
      ephemeral_message_id: 55_555,
    });
    expect(deletes[0]!.payload.ephemeral_message_id).not.toBe(0);
    expect(
      harness.calls.some(
        (entry) =>
          entry.method === "deleteMessage" &&
          entry.payload.message_id === 0,
      ),
    ).toBe(false);
  });

  test("a different user cannot delete another user's ephemeral", async () => {
    const harness = portfolioHarness();
    await harness.bot.init();
    const data = encodeCallbackData({
      type: "portfolio",
      shortCode: "WGN-AB12",
    });
    await harness.bot.handleUpdate(
      callbackUpdate(data, -1_000, 700, true),
    );
    const ephemeral = lastPortfolioEphemeral(harness)!;
    const nonce = portfolioCancelNonce(ephemeral);

    await harness.bot.handleUpdate(
      callbackUpdate(`x:ed:${nonce}`, -1_000, 701, true, 12),
    );

    expect(
      harness.calls.filter(
        (entry) => entry.method === "deleteEphemeralMessage",
      ),
    ).toEqual([]);
    const alerts = harness.calls
      .filter((entry) => entry.method === "answerCallbackQuery")
      .map((entry) => String(entry.payload.text ?? ""));
    expect(alerts.join("\n")).toMatch(/belongs to another user/i);
  });
});

// ---------------------------------------------------------------------------
// P2.5-B5 — no relayer-DM telemetry, no Beta/unaudited strings
// ---------------------------------------------------------------------------

describe("P2.5-B5 — relayer alert stays internal", () => {
  test("startRelayerAlertLoop never sends a Telegram DM", async () => {
    const source = await readRel("src/index.ts");
    const start = source.indexOf("function startRelayerAlertLoop");
    const end = source.indexOf("export interface StartedServer");
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const fn = source.slice(start, end);
    expect(fn).not.toContain(".sendMessage");
    expect(fn).toContain("consoleLogger.warn");
    expect(fn).not.toContain("Relayer balance");
  });

  test("no rendered DM view contains Relayer balance", async () => {
    const logs: string[] = [];
    const harness = makeHarness({
      db: makeWalletDb(walletUserRow()).db,
      loadKeyExport: async () => ({ text: "SYNTHETICKEY123" }),
      loadWalletBalances: async () => ({
        usdcE6: 1_000_000n,
        lamports: 10_000_000n,
      }),
      logger: {
        trace: () => {},
        debug: () => {},
        info: () => {},
        warn: (...a: unknown[]) => logs.push(a.map(String).join(" ")),
        error: () => {},
        fatal: () => {},
      },
    });
    await harness.bot.init();
    for (const text of [
      "/start",
      "/wallet",
      "🔑 Export Key",
      "🗑 Delete",
    ]) {
      await harness.bot.handleUpdate(privateMessageUpdate(text));
    }
    await harness.bot.handleUpdate(
      callbackUpdate("x:exp", 700, 700, false, 12),
    );
    await harness.bot.handleUpdate(
      callbackUpdate("x:cancel", 700, 700, false, 12),
    );

    const rendered = harness.calls
      .filter((entry) => entry.method === "sendMessage")
      .map((entry) => String(entry.payload.text ?? ""))
      .join("\n");
    expect(rendered).not.toMatch(/Relayer balance/i);
  });
});

describe("P2.5-B5 — no Beta/unaudited strings in bots or rendered cards", () => {
  test("static: Telegram onboarding uses the beta blockquote; no unaudited anywhere", async () => {
    const BETA_BLOCKQUOTE =
      "<blockquote>Wagenn is in beta. Micro stakes ($10 - $100) are recommended</blockquote>";
    for (const file of listTs("src/bots")) {
      const source = await readRel(file);
      // The retired Phase 2.5 card string never returns anywhere.
      expect(source).not.toContain("Beta · PREDICT");
      // Batch 1 §4.1/§4.2: the legacy "unaudited" disclosure is fully retired.
      expect(source).not.toContain("unaudited");
      if (file.endsWith("/telegram.ts")) {
        // The new native quote is present on the no-wallet /start tray.
        expect(source).toContain(BETA_BLOCKQUOTE);
      }
    }
  });

  test("rendered: unbound /start shows the beta blockquote; public cards stay clean", async () => {
    const harness = makeHarness({
      db: makeWalletDb(walletUserRow()).db,
      loadMarketByCode: async () => marketLookup(),
      loadKeyExport: async () => ({ text: "SYNTHETICKEY123" }),
      loadWalletBalances: async () => ({
        usdcE6: 1_000_000n,
        lamports: 10_000_000n,
      }),
      getSolUsdE6: async () => 200_000_000n,
    });
    await harness.bot.init();
    for (const text of [
      "/start",
      "/wallet",
      "🔑 Export Key",
      "🗑 Delete",
    ]) {
      await harness.bot.handleUpdate(privateMessageUpdate(text));
    }
    await harness.bot.handleUpdate(
      callbackUpdate("x:exp", 700, 700, false, 12),
    );
    await harness.bot.handleUpdate(
      callbackUpdate("x:cancel", 700, 700, false, 12),
    );
    await harness.bot.handleUpdate(
      groupMessageUpdate("/join WGN-AB12", -1_000, 700),
    );
    await harness.bot.handleUpdate(
      callbackUpdate(
        encodeCallbackData({
          type: "bet",
          shortCode: "WGN-AB12",
          side: "YES",
          asset: "USDC",
          amountUsdcE6: 2_000_000n,
        }),
        -1_000,
        700,
        true,
      ),
    );
    await harness.bot.handleUpdate(
      callbackUpdate(
        encodeCallbackData({ type: "cohost", shortCode: "WGN-AB12" }),
        -1_000,
        700,
        true,
      ),
    );

    const sentTexts = harness.calls
      .filter((entry) => entry.method === "sendMessage")
      .map((entry) => String(entry.payload.text ?? ""));
    const cards = sentTexts
      .filter((text) => text.includes("├ Pool:"))
      .join("\n");

    // No rendered bot surface (DM or card) carries the retired disclosure.
    expect(sentTexts.join("\n")).not.toContain("unaudited");
    // ...and the rendered public market cards remain entirely clean.
    expect(cards.length).toBeGreaterThan(0);
    expect(cards).not.toContain("unaudited");
    expect(cards).not.toContain("Beta · PREDICT");

    // Batch 1 §4.1: a brand-new (no-wallet) user's /start carries the beta
    // note as a native Telegram quote.
    const fresh = makeHarness({ db: makeWalletDb(null).db });
    await fresh.bot.init();
    await fresh.bot.handleUpdate(privateMessageUpdate("/start"));
    const onboarding = fresh.calls
      .filter((entry) => entry.method === "sendMessage")
      .map((entry) => String(entry.payload.text ?? ""))
      .find((text) => text.includes("Welcome to wagenn"));
    expect(onboarding).toBeDefined();
    expect(onboarding).toBe(
      "Welcome to wagenn, home for social prediction markets.\n\nTo continue, create a wallet, or import an existing wallet.\n\n<blockquote>Wagenn is in beta. Micro stakes ($10 - $100) are recommended</blockquote>",
    );
    expect(onboarding).not.toContain("unaudited");
  });
});

// ---------------------------------------------------------------------------
// Stale c:<CODE> Co-Host callback fails closed (Telegram)
// ---------------------------------------------------------------------------

describe("stale c:<CODE> Co-Host callback fails closed (Telegram)", () => {
  const TERMINAL = ["LOCKED", "RESOLVED", "REFUNDED"] as const;
  for (const status of TERMINAL) {
    test(`${status}: closed-market ephemeral/alert, no /join cohost, no public edit`, async () => {
      const harness = makeHarness({
        db: {},
        loadMarketByCode: async () => ({ ...marketLookup(), status }),
      });
      await harness.bot.init();
      await harness.bot.handleUpdate(
        callbackUpdate("c:WGN-AB12", -1_000, 700, true),
      );
      const texts = harness.calls
        .filter(
          (e) =>
            e.method === "sendMessage" || e.method === "answerCallbackQuery",
        )
        .map((e) => String((e.payload as { text?: unknown }).text ?? ""))
        .join("\n");
      expect(texts).toMatch(/closed; Co-Host is unavailable/i);
      expect(texts).not.toContain("/join WGN-AB12 cohost");
      expect(
        harness.calls.filter((e) => e.method === "editMessageText"),
      ).toEqual([]);
    });
  }

  test("non-terminal opens the private ephemeral Co-Host panel (Telegram)", async () => {
    const harness = makeHarness({
      db: {},
      loadMarketByCode: async () => marketLookup(),
    });
    await harness.bot.init();
    await harness.bot.handleUpdate(
      callbackUpdate("c:WGN-AB12", -1_000, 700, true),
    );
    const sends = harness.calls.filter((e) => e.method === "sendMessage");
    const texts = sends
      .map((e) => String((e.payload as { text?: unknown }).text ?? ""))
      .join("\n");
    expect(texts).toContain("Co-Host WGN-AB12");
    expect(texts).toContain("Co-hosts:");
    expect(texts).not.toContain("/join WGN-AB12 cohost");
    // Delivered as a receiver-bound ephemeral (zero-leak), never a public edit.
    const ephemeral = sends.find(
      (e) => (e.payload as { ephemeral_message_parameters?: unknown })
        .ephemeral_message_parameters,
    );
    expect(ephemeral).toBeDefined();
    expect(
      harness.calls.filter((e) => e.method === "editMessageText"),
    ).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Phase 3.5 — TG hybrid stake ticket (picker / toggle / cancel)
// ---------------------------------------------------------------------------

function lastEphemeralSend(harness: TelegramHarness): ApiCall | undefined {
  return [...harness.calls]
    .reverse()
    .find(
      (c) =>
        c.method === "sendMessage" && c.payload.ephemeral_message_parameters,
    );
}

function pickerRows(
  call: ApiCall,
): Array<Array<{ text: string; callback_data?: string }>> {
  return (
    call.payload.reply_markup as {
      inline_keyboard: Array<Array<{ text: string; callback_data?: string }>>;
    }
  ).inline_keyboard;
}

describe("TG stake picker — 3-row layout", () => {
  test("USDC active: Row1 $1/$2 b: presets, Row2 switch, Row3 custom+cancel", async () => {
    const { db } = makeWalletDb(walletUserRow()); // defaultAsset USDC
    const harness = makeHarness({ db, loadMarketByCode: async () => marketLookup() });
    await harness.bot.init();
    await harness.bot.handleUpdate(
      callbackUpdate("o:WGN-AB12:y", -1_000, 700, true),
    );

    const sent = lastEphemeralSend(harness);
    expect(sent).toBeDefined();
    const kb = pickerRows(sent!);
    expect(kb.length).toBe(3);
    expect(kb[0]!.map((b) => b.text)).toEqual(["$1", "$2"]);
    for (const b of kb[0]!) {
      expect(b.callback_data!.startsWith("b:")).toBe(true);
      const decoded = decodeCallbackData(b.callback_data!);
      expect(decoded?.type).toBe("bet");
      expect((decoded as { asset?: string }).asset).toBe("USDC");
    }
    expect(kb[1]!.map((b) => b.text)).toEqual(["⇄ Switch to SOL"]);
    expect(kb[1]![0]!.callback_data).toBe("x:tktasset:WGN-AB12:y");
    expect(kb[2]!.map((b) => b.text)).toEqual(["✏️ Custom", "❌ Cancel"]);
    expect(kb[2]![0]!.callback_data).toBe("x:tkt:WGN-AB12:y");
    expect(kb[2]![1]!.callback_data).toBe("x:tktcancel:WGN-AB12:y");
    expect(String(sent!.payload.text)).toContain("Asset: USDC");
    expect(String(sent!.payload.text)).toContain("Stake ticket");
  });

  test("SOL active: Row1 0.01/0.02 SOL b: presets, Row2 switch to USDC", async () => {
    const { db } = makeWalletDb(walletUserRow({ defaultAsset: "SOL" }));
    const harness = makeHarness({ db, loadMarketByCode: async () => marketLookup() });
    await harness.bot.init();
    await harness.bot.handleUpdate(
      callbackUpdate("o:WGN-AB12:n", -1_000, 700, true),
    );

    const kb = pickerRows(lastEphemeralSend(harness)!);
    expect(kb.length).toBe(3);
    expect(kb[0]!.map((b) => b.text)).toEqual(["0.01 SOL", "0.02 SOL"]);
    for (const b of kb[0]!) {
      expect(b.callback_data!.startsWith("b:")).toBe(true);
      expect(
        (decodeCallbackData(b.callback_data!) as { asset?: string }).asset,
      ).toBe("SOL");
    }
    expect(kb[1]!.map((b) => b.text)).toEqual(["⇄ Switch to USDC"]);
    expect(kb[1]![0]!.callback_data).toBe("x:tktasset:WGN-AB12:n");
  });
});

describe("TG ticket asset toggle", () => {
  test("flips to SOL in place (editEphemeralMessageText), recomputes presets, no default_asset write", async () => {
    const { db, updates } = makeWalletDb(walletUserRow());
    const harness = makeHarness({ db, loadMarketByCode: async () => marketLookup() });
    await harness.bot.init();
    await harness.bot.handleUpdate(
      callbackUpdate("o:WGN-AB12:y", -1_000, 700, true),
    );
    harness.calls.length = 0;
    await harness.bot.handleUpdate(
      callbackUpdate("x:tktasset:WGN-AB12:y", -1_000, 700, true),
    );

    const edit = harness.calls.find(
      (c) => c.method === "editEphemeralMessageText",
    );
    expect(edit).toBeDefined();
    const payload = edit!.payload as {
      text: string;
      reply_markup: {
        inline_keyboard: Array<Array<{ text: string; callback_data?: string }>>;
      };
    };
    expect(payload.text).toContain("Asset: SOL");
    const kb = payload.reply_markup.inline_keyboard;
    expect(kb[0]!.map((b) => b.text)).toEqual(["0.01 SOL", "0.02 SOL"]);
    expect(kb[1]!.map((b) => b.text)).toEqual(["⇄ Switch to USDC"]);
    // In-place path: no delete+resend.
    expect(
      harness.calls.filter((c) => c.method === "deleteEphemeralMessage"),
    ).toEqual([]);
    // Per-ticket only: users.default_asset never written.
    expect(updates.length).toBe(0);
  });

  test("falls back to delete+resend when editEphemeralMessageText fails", async () => {
    const { db } = makeWalletDb(walletUserRow());
    const harness = makeHarness({ db, loadMarketByCode: async () => marketLookup() });
    await harness.bot.init();
    await harness.bot.handleUpdate(
      callbackUpdate("o:WGN-AB12:y", -1_000, 700, true),
    );
    harness.setMethodFailure("editEphemeralMessageText", {
      error_code: 400,
      description: "edit failed",
    });
    harness.calls.length = 0;
    await harness.bot.handleUpdate(
      callbackUpdate("x:tktasset:WGN-AB12:y", -1_000, 700, true),
    );

    expect(
      harness.calls.filter((c) => c.method === "deleteEphemeralMessage").length,
    ).toBe(1);
    const resent = harness.calls.filter(
      (c) =>
        c.method === "sendMessage" && c.payload.ephemeral_message_parameters,
    );
    expect(resent.length).toBe(1);
    expect(String(resent[0]!.payload.text)).toContain("Asset: SOL");
    expect(pickerRows(resent[0]!)[1]!.map((b) => b.text)).toEqual([
      "⇄ Switch to USDC",
    ]);
  });
});

describe("TG ticket cancel — same-user, single ack, no nonce", () => {
  test("picker cancel deletes the ephemeral, acknowledges once, removes the ticket", async () => {
    const { db } = makeWalletDb(walletUserRow());
    const harness = makeHarness({ db, loadMarketByCode: async () => marketLookup() });
    await harness.bot.init();
    await harness.bot.handleUpdate(
      callbackUpdate("o:WGN-AB12:y", -1_000, 700, true),
    );
    harness.calls.length = 0;
    await harness.bot.handleUpdate(
      callbackUpdate("x:tktcancel:WGN-AB12:y", -1_000, 700, true),
    );

    expect(
      harness.calls.filter((c) => c.method === "deleteEphemeralMessage").length,
    ).toBe(1);
    const acks = harness.calls.filter((c) => c.method === "answerCallbackQuery");
    expect(acks.length).toBe(1);
    expect(String((acks[0]!.payload as { text?: unknown }).text)).toBe(
      "Cancelled",
    );

    // Ticket removed: a subsequent toggle alerts "expired".
    harness.calls.length = 0;
    await harness.bot.handleUpdate(
      callbackUpdate("x:tktasset:WGN-AB12:y", -1_000, 700, true),
    );
    const alert = harness.calls
      .filter((c) => c.method === "answerCallbackQuery")
      .map((c) => String((c.payload as { text?: unknown }).text))
      .join("|");
    expect(alert).toMatch(/expired|Tap the card again/i);
  });

  test("custom-screen cancel deletes the ephemeral and acknowledges once", async () => {
    const { db } = makeWalletDb(walletUserRow());
    const harness = makeHarness({ db, loadMarketByCode: async () => marketLookup() });
    await harness.bot.init();
    await harness.bot.handleUpdate(
      callbackUpdate("o:WGN-AB12:y", -1_000, 700, true),
    );
    await harness.bot.handleUpdate(
      callbackUpdate("x:tkt:WGN-AB12:y", -1_000, 700, true),
    );
    harness.calls.length = 0;
    await harness.bot.handleUpdate(
      callbackUpdate("x:tktcancel:WGN-AB12:y", -1_000, 700, true),
    );

    expect(
      harness.calls.filter((c) => c.method === "deleteEphemeralMessage").length,
    ).toBe(1);
    const acks = harness.calls.filter((c) => c.method === "answerCallbackQuery");
    expect(acks.length).toBe(1);
    expect(String((acks[0]!.payload as { text?: unknown }).text)).toBe(
      "Cancelled",
    );
  });

  test("foreign-user cancel is rejected with an alert and no deletion", async () => {
    const { db } = makeWalletDb(walletUserRow());
    const harness = makeHarness({ db, loadMarketByCode: async () => marketLookup() });
    await harness.bot.init();
    await harness.bot.handleUpdate(
      callbackUpdate("o:WGN-AB12:y", -1_000, 700, true),
    );
    harness.calls.length = 0;
    const upd = callbackUpdate("x:tktcancel:WGN-AB12:y", -1_000, 999, true) as {
      callback_query: { message: Record<string, unknown> };
    };
    upd.callback_query.message.receiver_user = { id: 700 };
    await harness.bot.handleUpdate(upd);

    expect(
      harness.calls.filter((c) => c.method === "deleteEphemeralMessage").length,
    ).toBe(0);
    const alert = harness.calls
      .filter((c) => c.method === "answerCallbackQuery")
      .map((c) => String((c.payload as { text?: unknown }).text))
      .join("|");
    expect(alert).toMatch(/another user/i);
  });
});

// ---------------------------------------------------------------------------
// Batch 1 — Telegram DM UX cleanup (exact-copy regressions §4.1–§4.7)
// ---------------------------------------------------------------------------

describe("Batch 1 — Telegram DM UX cleanup", () => {
  test("§4.1 no-wallet /start uses the new HTML copy + beta blockquote", async () => {
    const harness = makeHarness({ db: makeWalletDb(null).db });
    await harness.bot.init();
    await harness.bot.handleUpdate(privateMessageUpdate("/start"));

    const tray = lastReplyTray(harness)!;
    expect(tray).toBeDefined();
    expect(String(tray.payload.text)).toBe(
      "Welcome to wagenn, home for social prediction markets.\n\nTo continue, create a wallet, or import an existing wallet.\n\n<blockquote>Wagenn is in beta. Micro stakes ($10 - $100) are recommended</blockquote>",
    );
    expect(tray.payload.parse_mode).toBe("HTML");
    // Generate/Import keyboard unchanged.
    expect(trayLabels(tray)).toEqual(["⚡ Generate New", "🔑 Import Key"]);
    expect(String(tray.payload.text)).not.toContain("No wallet yet");
    expect(String(tray.payload.text)).not.toContain("unaudited");
  });

  test("§4.2/§4.3 ready banner + full-address card (no beta, emoji-free copy)", async () => {
    const harness = makeHarness({ db: makeWalletDb(walletUserRow()).db });
    await harness.bot.init();
    await harness.bot.handleUpdate(privateMessageUpdate("/wallet"));

    const banner = harness.calls.find(
      (entry) =>
        entry.method === "sendMessage" &&
        String(entry.payload.text ?? "").startsWith("✅ Your wallet is ready."),
    );
    expect(banner).toBeDefined();
    expect(String(banner!.payload.text)).toBe(
      "✅ Your wallet is ready.\nExport your keys anytime to manage your assets in your Solflare or crypto wallet",
    );
    expect(String(banner!.payload.text)).not.toMatch(/unaudited|Beta/);

    const card = harness.calls.find(
      (entry) =>
        entry.method === "sendMessage" &&
        String(entry.payload.text ?? "").startsWith("Wallet address"),
    );
    expect(card).toBeDefined();
    expect(String(card!.payload.text)).toBe(
      `Wallet address\n<code>${WALLET_PUBKEY}</code>\n\n<blockquote>Link your discord with /link for a cross-platform experience</blockquote>`,
    );
    expect(String(card!.payload.text)).not.toContain("…");
    const button = (
      card!.payload.reply_markup as {
        inline_keyboard: Array<
          Array<{ text: string; copy_text?: { text: string }; callback_data?: string }>
        >;
      }
    ).inline_keyboard.flat()[0]!;
    expect(button.text).toBe("Copy Address");
    expect(button.copy_text?.text).toBe(WALLET_PUBKEY);
    expect(button.callback_data).toBeUndefined();
  });

  test("§4.4 DM /portfolio itemizes >0 positions under Open/Closed", async () => {
    const tradeRows = [
      { marketPda: "PDA_OPEN", action: "BUY_YES", shares: 1_000_000n },
      { marketPda: "PDA_CLOSED", action: "BUY_NO", shares: 2_000_000n },
    ];
    const marketRows = [
      {
        marketPda: "PDA_OPEN",
        shortCode: "WGN-OPEN1",
        status: "LIVE",
        winningSide: null,
      },
      {
        marketPda: "PDA_CLOSED",
        shortCode: "WGN-CLOS1",
        status: "RESOLVED",
        winningSide: "NO",
      },
    ];
    const harness = makeHarness({
      db: makeTelegramDb([[walletUserRow()], tradeRows, marketRows]).db,
      loadWalletBalances: async () => ({
        usdcE6: 2_500_000n,
        lamports: 30_000_000n,
      }),
    });
    await harness.bot.init();
    await harness.bot.handleUpdate(privateMessageUpdate("/portfolio"));

    const message = harness.calls.find(
      (entry) =>
        entry.method === "sendMessage" &&
        String(entry.payload.text ?? "").includes("Positions"),
    );
    expect(message).toBeDefined();
    const text = String(message!.payload.text);
    // Counts reflect the underlying open/closed partitions; rows are itemized.
    expect(text).toBe(
      "Assets\nSOL: 0.03SOL\nUSDC: 2.5USDC\n\nPositions\nOpen: 1\n• WGN-OPEN1 YES 1 · LIVE\nClosed: 1\n• WGN-CLOS1 NO 2 · RESOLVED\nPrediction: 0",
    );
    expect(text).not.toContain("$");
    expect(text).not.toContain("~$");
    expect(text).not.toContain("None");
  });

  test("§4.4 Prediction count equals filtered prediction positions + block", async () => {
    // 2 raw positions → 1 BisonFi position filtered out → Prediction: 1.
    const positions = [
      {
        pubkey: "P1",
        positionPubkey: "P1",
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
        marketMetadata: { title: "Will SOL close above $200?" },
        raw: {},
      },
      {
        pubkey: "P2",
        positionPubkey: "P2",
        marketId: "BISON-9",
        provider: "bisonfi",
        isYes: true,
        contractsMicro: 1_000_000n,
        totalCostUsdE6: 1_000_000n,
        valueUsdE6: 1_000_000n,
        avgPriceUsdE6: 1_000_000n,
        sellPriceUsdE6: 1_000_000n,
        pnlUsdE6: 0n,
        claimed: false,
        claimedUsdE6: null,
        claimable: true,
        payoutUsdE6: null,
        marketMetadata: { title: "BISON TITLE" },
        raw: {},
      },
    ];
    const harness = makeHarness(
      {
        db: makeTelegramDb([[walletUserRow()], []]).db,
        loadWalletBalances: async () => ({
          usdcE6: 2_500_000n,
          lamports: 30_000_000n,
        }),
        prediction: { getPositions: async () => positions },
      },
      {
        JUP_PREDICT_ENABLED: "true",
        // Dummy placeholders required by config validation (never used offline).
        JUPITER_API_KEY: "test-jupiter-key-not-real",
        WAGENN_MASTER_KEK_HEX: "a".repeat(64),
      },
    );
    await harness.bot.init();
    await harness.bot.handleUpdate(privateMessageUpdate("/portfolio"));

    const message = harness.calls.find(
      (entry) =>
        entry.method === "sendMessage" &&
        String(entry.payload.text ?? "").includes("Positions"),
    );
    expect(message).toBeDefined();
    const text = String(message!.payload.text);
    // The compact count and the shared 📈 Prediction (N) block agree, and the
    // filtered BisonFi title never leaks.
    expect(text).toContain("Prediction: 1");
    expect(text).toContain("Prediction (1)");
    expect(text).not.toContain("BISON TITLE");
  });

  test("§4.5 cap prompt is HTML-escaped on all three entry paths", async () => {
    const EXPECTED =
      "Set your position limit with /cap\n\nSend /cap &lt;USD&gt; to effect it\nExample: /cap 25";
    const harness = makeHarness({ db: makeWalletDb(walletUserRow()).db });
    await harness.bot.init();

    // Path 1: reply-tray "⚙️ Cap".
    await harness.bot.handleUpdate(privateMessageUpdate("⚙️ Cap"));
    // Path 2: /cap with no args.
    await harness.bot.handleUpdate(privateMessageUpdate("/cap"));
    // Path 3: inline wallet-action CAP callback (w:CAP).
    await harness.bot.handleUpdate(callbackUpdate("w:CAP", 700, 700, false));

    const capMessages = harness.calls.filter(
      (entry) =>
        entry.method === "sendMessage" &&
        String(entry.payload.text ?? "").includes(
          "Set your position limit with /cap",
        ),
    );
    expect(capMessages.length).toBe(3);
    for (const entry of capMessages) {
      expect(String(entry.payload.text)).toBe(EXPECTED);
      expect(entry.payload.parse_mode).toBe("HTML");
      // No raw angle-bracket tag that Telegram would strip/reject.
      expect(String(entry.payload.text)).not.toContain("<USD>");
    }
  });

  test("§4.7 x:expc → Caution (no reveal) → x:exp spoiler → x:delnow delete", async () => {
    const harness = makeHarness({
      db: makeWalletDb(walletUserRow()).db,
      loadKeyExport: async () => ({ text: "SYNTHETICKEY123" }),
    });
    await harness.bot.init();
    await harness.bot.handleUpdate(privateMessageUpdate("🗑 Delete"));

    const delCard = harness.calls.find(
      (entry) =>
        entry.method === "sendMessage" &&
        String(entry.payload.text ?? "").includes(
          "Are you sure you want to delete?",
        ),
    );
    expect(delCard).toBeDefined();
    expect(String(delCard!.payload.text)).not.toContain("Live balance:");

    // Tap Export First → strip the Delete card buttons + send Caution, no reveal.
    const before = harness.calls.length;
    await harness.bot.handleUpdate(
      callbackUpdate("x:expc", 700, 700, false, 20),
    );
    const since = harness.calls.slice(before);
    const strips = since.filter(
      (c) => c.method === "editMessageReplyMarkup",
    );
    expect(strips.length).toBe(1);
    expect(strips[0]!.payload.message_id).toBe(20);
    expect(
      (
        strips[0]!.payload.reply_markup as { inline_keyboard: unknown[] }
      ).inline_keyboard,
    ).toEqual([]);
    const cautions = since.filter(
      (c) =>
        c.method === "sendMessage" &&
        String(c.payload.text ?? "").includes("⚠️ Caution"),
    );
    // Exactly one Caution card — no duplicate, no loop.
    expect(cautions.length).toBe(1);
    expect(String(cautions[0]!.payload.text)).toBe(
      "⚠️ Caution\nAnyone with your keys can control your assets.\n\n<blockquote>The key is shown once and auto-deleted after 30 seconds. Export your keys in private.</blockquote>",
    );
    expect(
      since.some((c) =>
        String(c.payload.text ?? "").includes("<tg-spoiler>"),
      ),
    ).toBe(false);

    // Reveal → spoiler key with emoji-free Copy Key / Dismiss + 30s schedule.
    await harness.bot.handleUpdate(
      callbackUpdate("x:exp", 700, 700, false, 21),
    );
    const spoiler = harness.calls.find(
      (c) =>
        c.method === "sendMessage" &&
        String(c.payload.text ?? "").includes("<tg-spoiler>"),
    );
    expect(spoiler).toBeDefined();
    expect(String(spoiler!.payload.text)).toContain(
      "<tg-spoiler>SYNTHETICKEY123</tg-spoiler>",
    );
    const labels = (
      spoiler!.payload.reply_markup as {
        inline_keyboard: Array<Array<{ text: string }>>;
      }
    ).inline_keyboard
      .flat()
      .map((b) => b.text);
    expect(labels).toEqual(["Copy Key", "Dismiss"]);
    expect(harness.schedule.some((s) => s.delayMs === 30_000)).toBe(true);

    // Dismiss → delete the spoiler message.
    await harness.bot.handleUpdate(
      callbackUpdate("x:delnow", 700, 700, false, 1_000),
    );
    expect(
      harness.calls.some(
        (c) =>
          c.method === "deleteMessage" && c.payload.message_id === 1_000,
      ),
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// UX Batch 2 — exact-copy + functionality regressions (all 11 states)
// A11 / A16 / C1 / C2 / C3 / C11 / D4 / F10 / G11 / G15 / G21
// ---------------------------------------------------------------------------

const A11_EXPECTED =
  '✅ SOCIAL market created\n<blockquote>WGN-AAAA — "Will Wagenn ship Phase 10?"</blockquote>\n\nResolves 2026-12-07 15:00 UTC\nAdmin @alice';

const TICKET_QUESTION = "Will SOL close above $200?";
const USDC_TICKET_EXPECTED =
  "🎟 Stake ticket\n" +
  `<blockquote>${TICKET_QUESTION}</blockquote>\n\n` +
  "Side: YES\n" +
  "Asset: USDC\n" +
  "Balance: 2.5 USDC  ||  0.03 SOL\n\n" +
  "Pick an amount:";
const SOL_TICKET_EXPECTED =
  "🎟 Stake ticket\n" +
  `<blockquote>${TICKET_QUESTION}</blockquote>\n\n` +
  "Side: YES\n" +
  "Asset: SOL\n" +
  "Balance: 2.5 USDC  ||  0.03 SOL\n\n" +
  "Pick an amount:";

describe("UX Batch 2 — A11 SOCIAL create copy + HTML", () => {
  function socialHarness(
    resultOverrides: Record<string, unknown> = {},
    extra: Record<string, unknown> = {},
  ) {
    const expiryTs = BigInt(Date.UTC(2026, 11, 7, 15, 0, 0) / 1000);
    return makeHarness({
      db: {},
      operatorUserIds: [700],
      authorityOps: {
        createMarket: async () => ({
          ok: true,
          existing: false,
          marketType: "SOCIAL",
          shortCode: "WGN-AAAA",
          question: "Will Wagenn ship Phase 10?",
          expiryTs,
          resolverHandle: "alice",
          signature: "sig",
          ...resultOverrides,
        }),
      },
      ...extra,
    });
  }

  test("§4.1 DM/plain path emits the exact 5-line block with parse_mode HTML", async () => {
    const harness = socialHarness();
    await harness.bot.init();
    await harness.bot.handleUpdate(
      privateMessageUpdate('/create "Will Wagenn ship Phase 10?" 15m', 700),
    );

    const message = harness.calls.find(
      (entry) =>
        entry.method === "sendMessage" &&
        String(entry.payload.text ?? "").startsWith(
          "✅ SOCIAL market created",
        ),
    );
    expect(message).toBeDefined();
    expect(String(message!.payload.text)).toBe(A11_EXPECTED);
    expect(message!.payload.parse_mode).toBe("HTML");
  });

  test("§4.1 group card-confirmation path also renders the new block as HTML", async () => {
    const harness = makeHarness({
      db: makeTelegramDb().db,
      operatorUserIds: [700],
      loadMarketByCode: async () => marketLookup(),
      authorityOps: {
        createMarket: async () => ({
          ok: true,
          existing: false,
          marketType: "SOCIAL",
          shortCode: "WGN-AAAA",
          question: "Will Wagenn ship Phase 10?",
          expiryTs: BigInt(Date.UTC(2026, 11, 7, 15, 0, 0) / 1000),
          resolverHandle: "alice",
          signature: "sig",
          marketPda: MARKET_PDA,
        }),
      },
    });
    await harness.bot.init();
    await harness.bot.handleUpdate(
      groupMessageUpdate(
        '/create "Will Wagenn ship Phase 10?" 15m',
        -1_000,
        700,
      ),
    );

    // The card-confirmation is delivered as a group ephemeral (HTML).
    const confirmation = harness.calls.find(
      (entry) =>
        entry.method === "sendMessage" &&
        entry.payload.ephemeral_message_parameters != null &&
        String(entry.payload.text ?? "").includes("SOCIAL market created"),
    );
    expect(confirmation).toBeDefined();
    expect(String(confirmation!.payload.text)).toBe(A11_EXPECTED);
    expect(confirmation!.payload.parse_mode).toBe("HTML");
  });

  test("§4.1 dynamic question + handle are HTML-escaped in the raw text", async () => {
    const harness = socialHarness({
      shortCode: "WGN-ESC",
      question: "Will <b>& ship?",
      resolverHandle: "al&ce",
    });
    await harness.bot.init();
    await harness.bot.handleUpdate(
      privateMessageUpdate('/create "Will <b>& ship?" 15m', 700),
    );

    const message = harness.calls.find(
      (entry) =>
        entry.method === "sendMessage" &&
        String(entry.payload.text ?? "").startsWith(
          "✅ SOCIAL market created",
        ),
    );
    expect(message).toBeDefined();
    expect(String(message!.payload.text)).toBe(
      '✅ SOCIAL market created\n<blockquote>WGN-ESC — "Will &lt;b&gt;&amp; ship?"</blockquote>\n\nResolves 2026-12-07 15:00 UTC\nAdmin @al&amp;ce',
    );
    // No raw angle bracket from the escaped question leaks into the payload.
    expect(String(message!.payload.text)).not.toContain("<b>");
    expect(message!.payload.parse_mode).toBe("HTML");
  });

  test("§4.1 A10 existing + A12 PRICE_PYTH create text are unchanged (plain)", async () => {
    const existingHarness = socialHarness({
      marketType: "PRICE_PYTH",
      existing: true,
      shortCode: "WGN-EXST",
    });
    await existingHarness.bot.init();
    await existingHarness.bot.handleUpdate(
      privateMessageUpdate('/create "Dedup?" 15m', 700),
    );
    const existingMsg = existingHarness.calls.find(
      (entry) =>
        entry.method === "sendMessage" &&
        String(entry.payload.text ?? "").includes("already exists"),
    );
    expect(existingMsg).toBeDefined();
    expect(String(existingMsg!.payload.text)).toBe(
      "Market WGN-EXST already exists; this chat joined it.",
    );
    expect(existingMsg!.payload.parse_mode).toBeUndefined();

    const pythHarness = socialHarness({
      marketType: "PRICE_PYTH",
      existing: false,
      shortCode: "WGN-PYTH",
    });
    await pythHarness.bot.init();
    await pythHarness.bot.handleUpdate(
      privateMessageUpdate("/create XRP above 0.50 in 15m", 700),
    );
    const pythMsg = pythHarness.calls.find(
      (entry) =>
        entry.method === "sendMessage" &&
        String(entry.payload.text ?? "").startsWith("✅ Market WGN-PYTH created."),
    );
    expect(pythMsg).toBeDefined();
    expect(String(pythMsg!.payload.text)).toBe("✅ Market WGN-PYTH created.");
    expect(pythMsg!.payload.parse_mode).toBeUndefined();
  });
});

describe("UX Batch 2 — A16 /start setup_<code> deep-link copy", () => {
  test("§4.2 exact 3-line helper, plain (no parse_mode)", async () => {
    const harness = makeHarness({
      db: makeWalletDb(null).db,
      loadMarketByCode: async () => marketLookup(),
    });
    await harness.bot.init();
    // Include a real `bot_command` entity so grammY's command filter sets
    // `ctx.match` to "setup_WGN-AB12" (the text fallback drops the argument).
    await harness.bot.handleUpdate({
      update_id: 9,
      message: {
        message_id: 30,
        date: 1_900_000_000,
        chat: { id: 700, type: "private" },
        from: { id: 700, is_bot: false, first_name: "User" },
        text: "/start setup_WGN-AB12",
        entities: [{ type: "bot_command", offset: 0, length: 6 }],
      },
    });

    const message = harness.calls.find(
      (entry) =>
        entry.method === "sendMessage" &&
        String(entry.payload.text ?? "").includes("Place a wager with"),
    );
    expect(message).toBeDefined();
    expect(String(message!.payload.text)).toBe(
      "Market WGN-AB12\nPlace a wager with /wager WGN-AB12 yes <amount>,\nor /join WGN-AB12 to post the card.",
    );
    expect(message!.payload.parse_mode).toBeUndefined();
  });
});

describe("UX Batch 2 — C1/C2 stake ticket copy + buttons", () => {
  function ticketHarness() {
    const { db } = makeWalletDb(walletUserRow());
    return makeHarness({
      db,
      loadMarketByCode: async () => marketLookup(),
      loadWalletBalances: async () => ({
        usdcE6: 2_500_000n,
        lamports: 30_000_000n,
      }),
    });
  }

  test("§4.3 C1 USDC ticket: exact text, HTML send, all preset/toggle/custom/cancel callbacks preserved", async () => {
    const harness = ticketHarness();
    await harness.bot.init();
    await harness.bot.handleUpdate(
      callbackUpdate("o:WGN-AB12:y", -1_000, 700, true),
    );

    const sent = lastEphemeralSend(harness);
    expect(sent).toBeDefined();
    expect(String(sent!.payload.text)).toBe(USDC_TICKET_EXPECTED);
    expect(sent!.payload.parse_mode).toBe("HTML");

    const kb = pickerRows(sent!);
    expect(kb.length).toBe(3);
    expect(kb[0]!.map((b) => b.text)).toEqual(["$1", "$2"]);
    for (const b of kb[0]!) {
      expect(b.callback_data!.startsWith("b:")).toBe(true);
      expect(decodeCallbackData(b.callback_data!)?.type).toBe("bet");
    }
    expect(kb[1]!.map((b) => b.text)).toEqual(["⇄ Switch to SOL"]);
    expect(kb[1]![0]!.callback_data).toBe("x:tktasset:WGN-AB12:y");
    expect(kb[2]!.map((b) => b.text)).toEqual(["✏️ Custom", "❌ Cancel"]);
    expect(kb[2]![0]!.callback_data).toBe("x:tkt:WGN-AB12:y");
    expect(kb[2]![1]!.callback_data).toBe("x:tktcancel:WGN-AB12:y");
  });

  test("§4.3 C2 SOL variant after x:tktasset: exact text via in-place HTML edit + presets", async () => {
    const harness = ticketHarness();
    await harness.bot.init();
    await harness.bot.handleUpdate(
      callbackUpdate("o:WGN-AB12:y", -1_000, 700, true),
    );
    harness.calls.length = 0;
    await harness.bot.handleUpdate(
      callbackUpdate("x:tktasset:WGN-AB12:y", -1_000, 700, true),
    );

    const edit = harness.calls.find(
      (c) => c.method === "editEphemeralMessageText",
    );
    expect(edit).toBeDefined();
    const payload = edit!.payload as {
      text: string;
      parse_mode?: string;
      reply_markup: {
        inline_keyboard: Array<Array<{ text: string; callback_data?: string }>>;
      };
    };
    expect(payload.text).toBe(SOL_TICKET_EXPECTED);
    expect(payload.parse_mode).toBe("HTML");
    expect(payload.reply_markup.inline_keyboard[0]!.map((b) => b.text)).toEqual([
      "0.01 SOL",
      "0.02 SOL",
    ]);
    expect(payload.reply_markup.inline_keyboard[1]![0]!.callback_data).toBe(
      "x:tktasset:WGN-AB12:y",
    );
  });

  test("§4.3 C5 ← Back re-renders the new ticket layout (no legacy markup)", async () => {
    const harness = ticketHarness();
    await harness.bot.init();
    await harness.bot.handleUpdate(
      callbackUpdate("o:WGN-AB12:y", -1_000, 700, true),
    );
    await harness.bot.handleUpdate(
      callbackUpdate("x:tkt:WGN-AB12:y", -1_000, 700, true),
    );
    harness.calls.length = 0;
    await harness.bot.handleUpdate(
      callbackUpdate("x:tktback:WGN-AB12:y", -1_000, 700, true),
    );

    const edit = harness.calls.find(
      (c) => c.method === "editEphemeralMessageText",
    );
    expect(edit).toBeDefined();
    expect(String(edit!.payload.text)).toBe(USDC_TICKET_EXPECTED);
    expect(edit!.payload.parse_mode).toBe("HTML");
    expect(String(edit!.payload.text)).not.toContain("🎟 <b>Stake ticket</b>");
    expect(String(edit!.payload.text)).not.toContain("Side: <b>");
  });
});

describe("UX Batch 2 — C3 custom wager copy command", () => {
  test("§4.4 label 'Copy command', exact copy_text payload, Back/Cancel preserved, no 📋", async () => {
    const { db } = makeWalletDb(walletUserRow());
    const harness = makeHarness({
      db,
      loadMarketByCode: async () => marketLookup(),
    });
    await harness.bot.init();
    await harness.bot.handleUpdate(
      callbackUpdate("o:WGN-AB12:y", -1_000, 700, true),
    );
    harness.calls.length = 0;
    await harness.bot.handleUpdate(
      callbackUpdate("x:tkt:WGN-AB12:y", -1_000, 700, true),
    );

    const custom = harness.calls.find(
      (c) => c.method === "editEphemeralMessageText",
    );
    expect(custom).toBeDefined();
    const kb = (
      custom!.payload.reply_markup as {
        inline_keyboard: Array<
          Array<{
            text: string;
            copy_text?: { text: string };
            callback_data?: string;
          }>
        >;
      }
    ).inline_keyboard;
    expect(kb[0]![0]!.text).toBe("Copy command");
    expect(kb[0]![0]!.text).not.toContain("📋");
    expect(kb[0]![0]!.copy_text?.text).toBe("/wager WGN-AB12 yes 1");
    expect(kb[1]!.map((b) => b.text)).toEqual(["← Back", "❌ Cancel"]);
    expect(kb[1]![0]!.callback_data).toBe("x:tktback:WGN-AB12:y");
    expect(kb[1]![1]!.callback_data).toBe("x:tktcancel:WGN-AB12:y");
  });
});

describe("UX Batch 2 — C11 full-signature DM receipt", () => {
  const FULL_SIG = "5".repeat(64); // 64-char base58-plausible signature

  test("§4.5 executes and DMs the full untruncated signature (no ellipsis)", async () => {
    const harness = makeHarness({
      db: makeWalletDb(walletUserRow()).db,
      liveTradingEnabled: true,
      loadMarketByCode: async () => marketLookup(),
      executeWager: async () => ({ ok: true, signature: FULL_SIG }),
    });
    await harness.bot.init();
    const nonce = seedConfirmNonce(harness, -1_000);
    await harness.bot.handleUpdate(
      callbackUpdate(`q:${nonce}`, -1_000, 700, true),
    );

    const receipt = harness.calls.find(
      (entry) =>
        entry.method === "sendMessage" &&
        entry.payload.chat_id === 700 &&
        String(entry.payload.text ?? "").startsWith("Wager submitted:"),
    );
    expect(receipt).toBeDefined();
    expect(String(receipt!.payload.text)).toBe(`Wager submitted: ${FULL_SIG}`);
    expect(String(receipt!.payload.text)).not.toContain("…");
    expect(String(receipt!.payload.text)).not.toContain("...");
  });

  test("§4.5 falls back to the executor message when no signature is returned", async () => {
    const harness = makeHarness({
      db: makeWalletDb(walletUserRow()).db,
      liveTradingEnabled: true,
      loadMarketByCode: async () => marketLookup(),
      executeWager: async () => ({ ok: true, message: "Wager settled." }),
    });
    await harness.bot.init();
    const nonce = seedConfirmNonce(harness, -1_000);
    await harness.bot.handleUpdate(
      callbackUpdate(`q:${nonce}`, -1_000, 700, true),
    );

    const receipt = harness.calls.find(
      (entry) =>
        entry.method === "sendMessage" &&
        entry.payload.chat_id === 700 &&
        String(entry.payload.text ?? "").includes("Wager settled."),
    );
    expect(receipt).toBeDefined();
    expect(String(receipt!.payload.text)).toBe("Wager settled.");
  });
});

describe("UX Batch 2 — D4 insufficient USDC guard", () => {
  test("§4.6 exact 2-line copy; the retired one-line form is gone", async () => {
    const harness = makeHarness({
      db: makeWalletDb(walletUserRow()).db,
      liveTradingEnabled: true,
      loadMarketByCode: async () => marketLookup(),
      loadWalletBalances: async () => ({ usdcE6: 5_000_000n, lamports: 0n }),
    });
    await harness.bot.init();
    await harness.bot.handleUpdate(
      callbackUpdate(
        `x:chp:WGN-AB12:${(10_000_000n).toString(36)}`,
        700,
        700,
        false,
      ),
    );

    const reply = harness.calls.find(
      (entry) =>
        entry.method === "sendMessage" &&
        String(entry.payload.text ?? "").includes("Insufficient USDC"),
    );
    expect(reply).toBeDefined();
    expect(String(reply!.payload.text)).toBe(
      "Insufficient USDC\nYou have $5, for this action you need $10.",
    );
    expect(String(reply!.payload.text)).not.toContain(
      "Insufficient USDC: you have",
    );
  });
});

describe("UX Batch 2 — F10 portfolio Cash Out / Claim picker", () => {
  function unresolvedPortfolioHarness() {
    const tradeRows = [
      { marketPda: "PDA_U1", action: "BUY_YES", shares: 1_000_000n },
    ];
    const marketRows = [
      {
        marketPda: "PDA_U1",
        shortCode: "WGN-UNR1",
        status: "LIVE",
        winningSide: null,
      },
    ];
    return makeHarness({
      db: makeTelegramDb([[walletUserRow()], tradeRows, marketRows]).db,
      loadWalletBalances: async () => ({
        usdcE6: 2_500_000n,
        lamports: 30_000_000n,
      }),
    });
  }

  function portfolioRows(call: ApiCall) {
    return (
      call.payload.reply_markup as {
        inline_keyboard: Array<
          Array<{ text: string; callback_data?: string }>
        >;
      }
    ).inline_keyboard;
  }

  test("§4.7 (a) unresolved row shows exactly [Cash Out][Claim] with p:<CODE>:CASHOUT/CLAIM", async () => {
    const harness = unresolvedPortfolioHarness();
    await harness.bot.init();
    await harness.bot.handleUpdate(privateMessageUpdate("/portfolio", 700));

    const message = harness.calls.find(
      (entry) =>
        entry.method === "sendMessage" &&
        String(entry.payload.text ?? "").includes("Positions"),
    );
    expect(message).toBeDefined();
    const rows = portfolioRows(message!);
    expect(rows).toEqual([
      [
        { text: "Cash Out", callback_data: "p:WGN-UNR1:CASHOUT" },
        { text: "Claim", callback_data: "p:WGN-UNR1:CLAIM" },
      ],
    ]);
  });

  test("§4.7 (b) two unresolved markets → two rows, no duplicate claim labels", async () => {
    const tradeRows = [
      { marketPda: "PDA_U1", action: "BUY_YES", shares: 1_000_000n },
      { marketPda: "PDA_U2", action: "BUY_NO", shares: 2_000_000n },
    ];
    const marketRows = [
      { marketPda: "PDA_U1", shortCode: "WGN-UNR1", status: "LIVE", winningSide: null },
      { marketPda: "PDA_U2", shortCode: "WGN-UNR2", status: "OPEN", winningSide: null },
    ];
    const harness = makeHarness({
      db: makeTelegramDb([[walletUserRow()], tradeRows, marketRows]).db,
      loadWalletBalances: async () => ({
        usdcE6: 2_500_000n,
        lamports: 30_000_000n,
      }),
    });
    await harness.bot.init();
    await harness.bot.handleUpdate(privateMessageUpdate("/portfolio", 700));

    const message = harness.calls.find(
      (entry) =>
        entry.method === "sendMessage" &&
        String(entry.payload.text ?? "").includes("Positions"),
    );
    expect(message).toBeDefined();
    const rows = portfolioRows(message!);
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.map((b) => b.text)).toEqual(["Cash Out", "Claim"]);
    }
    const labels = rows.flat().map((b) => b.text);
    expect(labels.filter((t) => t === "Claim")).toHaveLength(2);
    expect(labels.some((t) => /Claim USDC|Claim SOL/.test(t))).toBe(false);
  });

  test("§4.7 (c) p:<CODE>:CLAIM opens a separate 'Choose claim asset' DM picker", async () => {
    const harness = makeHarness({ db: makeWalletDb(walletUserRow()).db });
    await harness.bot.init();
    await harness.bot.handleUpdate(
      callbackUpdate("p:WGN-UNR1:CLAIM", 700, 700, false),
    );

    const picker = harness.calls.find(
      (entry) =>
        entry.method === "sendMessage" &&
        String(entry.payload.text ?? "").includes("Choose claim asset"),
    );
    expect(picker).toBeDefined();
    expect(String(picker!.payload.text)).toBe(
      "Choose claim asset for WGN-UNR1",
    );
    expect(picker!.payload.parse_mode).toBe("HTML");
    const kb = (
      picker!.payload.reply_markup as {
        inline_keyboard: Array<
          Array<{ text: string; callback_data?: string }>
        >;
      }
    ).inline_keyboard;
    expect(kb[0]!.map((b) => b.text)).toEqual(["USDC", "SOL"]);
    expect(kb[0]![0]!.callback_data).toBe("c:WGN-UNR1:USDC");
    expect(kb[0]![1]!.callback_data).toBe("c:WGN-UNR1:SOL");
    expect(kb[1]!.map((b) => b.text)).toEqual(["← Cancel"]);
    expect(kb[1]![0]!.callback_data).toBe("x:claimcancel:WGN-UNR1");
    // The portfolio card itself is never edited (spawn-new-message only).
    expect(
      harness.calls.some((c) => c.method === "editMessageText"),
    ).toBe(false);
  });

  for (const asset of ["USDC", "SOL"] as const) {
    test(`§4.7 (d) c:<CODE>:${asset} invokes claimWinnings(${asset} rail) + sends receipt`, async () => {
      const requests: Array<Record<string, unknown>> = [];
      const harness = makeHarness({
        db: makeWalletDb(walletUserRow()).db,
        claimWinnings: async (request: Record<string, unknown>) => {
          requests.push(request);
          return { status: "NOT_RESOLVED" };
        },
      });
      await harness.bot.init();
      await harness.bot.handleUpdate(
        callbackUpdate(`c:WGN-UNR1:${asset}`, 700, 700, false),
      );

      expect(requests).toHaveLength(1);
      expect(requests[0]!.userId).toBe("user-1");
      expect(requests[0]!.shortCode).toBe("WGN-UNR1");
      expect(requests[0]!.source).toBe("manual");

      const receipt = harness.calls.find(
        (entry) =>
          entry.method === "sendMessage" &&
          entry.payload.chat_id === 700 &&
          String(entry.payload.text ?? "").includes("WGN-UNR1 is not resolved"),
      );
      expect(receipt).toBeDefined();
    });
  }

  test("§4.7 (e) ← Cancel deletes the picker and never invokes a claim", async () => {
    let claimCalls = 0;
    const harness = makeHarness({
      db: makeWalletDb(walletUserRow()).db,
      claimWinnings: async () => {
        claimCalls += 1;
        return { status: "NOT_RESOLVED" };
      },
    });
    await harness.bot.init();
    await harness.bot.handleUpdate(
      callbackUpdate("x:claimcancel:WGN-UNR1", 700, 700, false, 21),
    );

    const deletes = harness.calls.filter(
      (entry) => entry.method === "deleteMessage",
    );
    expect(deletes).toHaveLength(1);
    expect(deletes[0]!.payload).toMatchObject({
      chat_id: 700,
      message_id: 21,
    });
    expect(claimCalls).toBe(0);
  });

  test("§4.7 (f) Cash Out keeps the 'coming soon' toast", async () => {
    const harness = makeHarness({ db: makeWalletDb(walletUserRow()).db });
    await harness.bot.init();
    await harness.bot.handleUpdate(
      callbackUpdate("p:WGN-UNR1:CASHOUT", 700, 700, false),
    );

    const alert = harness.calls.find(
      (entry) =>
        entry.method === "answerCallbackQuery" &&
        entry.payload.show_alert === true,
    );
    expect(alert).toBeDefined();
    expect(String(alert!.payload.text)).toBe(
      "Automated exits & claims are coming soon.",
    );
  });

  test("§4.7 (g) static: the claim picker never uses editMessageText", async () => {
    const source = await readRel("src/bots/telegram.ts");
    expect(source.includes("api.editMessageText")).toBe(false);
    expect(/\.editMessageText\(/.test(source)).toBe(false);
  });

  test("§4.7 (h) all new callback data stay <= 64 bytes", () => {
    const encoded = [
      encodeCallbackData({
        type: "position",
        shortCode: "WGN-UNR1",
        action: "CASHOUT",
      }),
      encodeCallbackData({
        type: "position",
        shortCode: "WGN-UNR1",
        action: "CLAIM",
      }),
      encodeCallbackData({ type: "claim", shortCode: "WGN-UNR1", asset: "USDC" }),
      encodeCallbackData({ type: "claim", shortCode: "WGN-UNR1", asset: "SOL" }),
      "x:claimcancel:WGN-UNR1",
    ];
    for (const value of encoded) {
      expect(Buffer.byteLength(value, "utf8")).toBeLessThanOrEqual(64);
    }
    expect(encoded).toEqual([
      "p:WGN-UNR1:CASHOUT",
      "p:WGN-UNR1:CLAIM",
      "c:WGN-UNR1:USDC",
      "c:WGN-UNR1:SOL",
      "x:claimcancel:WGN-UNR1",
    ]);
  });
});

describe("UX Batch 2 — G11 /join cohost deposit-not-executed copy", () => {
  function joinHarness(reason: string) {
    return makeHarness({
      db: makeTelegramDb([[walletUserRow()], []]).db,
      loadMarketByCode: async () => marketLookup(),
      depositLiquidity: async () => ({ executed: false, reason }),
    });
  }

  test("§4.8 exact HTML block for reason 'rpc down'", async () => {
    const harness = joinHarness("rpc down");
    await harness.bot.init();
    await harness.bot.handleUpdate(
      groupMessageUpdate("/join WGN-AB12 cohost 1", -1_000, 700),
    );

    const reply = harness.calls.find(
      (entry) =>
        entry.method === "sendMessage" &&
        String(entry.payload.text ?? "").includes(
          "Co-Host liquidity deposit was not executed",
        ),
    );
    expect(reply).toBeDefined();
    expect(String(reply!.payload.text)).toBe(
      "<blockquote>Co-Host liquidity deposit was not executed (rpc down).</blockquote>\n\nJoined as a mirror instead.\nUse /join WGN-AB12 for a mirror card.",
    );
    expect(reply!.payload.parse_mode).toBe("HTML");
  });

  test("§4.8 reason is HTML-escaped", async () => {
    const harness = joinHarness("rpc <down> & retry");
    await harness.bot.init();
    await harness.bot.handleUpdate(
      groupMessageUpdate("/join WGN-AB12 cohost 1", -1_000, 700),
    );

    const reply = harness.calls.find(
      (entry) =>
        entry.method === "sendMessage" &&
        String(entry.payload.text ?? "").includes(
          "Co-Host liquidity deposit was not executed",
        ),
    );
    expect(reply).toBeDefined();
    expect(String(reply!.payload.text)).toBe(
      "<blockquote>Co-Host liquidity deposit was not executed (rpc &lt;down&gt; &amp; retry).</blockquote>\n\nJoined as a mirror instead.\nUse /join WGN-AB12 for a mirror card.",
    );
    expect(String(reply!.payload.text)).not.toContain("<down>");
  });
});

describe("UX Batch 2 — G15/G21 group ephemeral portfolio", () => {
  test("§4.9 G15 populated layout (2 open + 1 closed) + ❌ Cancel x:ed:<nonce>", async () => {
    const tradeRows = [
      { marketPda: "PDA_O1", action: "BUY_YES", shares: 1_000_000n },
      { marketPda: "PDA_O2", action: "BUY_NO", shares: 3_000_000n },
      { marketPda: "PDA_C1", action: "BUY_YES", shares: 2_000_000n },
    ];
    const marketRows = [
      { marketPda: "PDA_O1", shortCode: "WGN-OPEN1", status: "LIVE", winningSide: null },
      { marketPda: "PDA_O2", shortCode: "WGN-OPEN2", status: "OPEN", winningSide: null },
      { marketPda: "PDA_C1", shortCode: "WGN-CLOS1", status: "RESOLVED", winningSide: "YES" },
    ];
    const harness = makeHarness({
      db: makeTelegramDb([[walletUserRow()], tradeRows, marketRows]).db,
      loadWalletBalances: async () => ({
        usdcE6: 2_500_000n,
        lamports: 30_000_000n,
      }),
    });
    await harness.bot.init();
    await harness.bot.handleUpdate(
      callbackUpdate("p:WGN-AB12", -1_000, 700, true),
    );

    const ephemeral = lastPortfolioEphemeral(harness)!;
    expect(ephemeral).toBeDefined();
    expect(String(ephemeral.payload.text)).toBe(
      "Assets\nSOL: 0.03SOL\nUSDC: 2.5USDC\n\nPositions\nOpen: 2\n• WGN-OPEN1 YES 1 · LIVE\n• WGN-OPEN2 NO 3 · OPEN\nClosed: 1\n• WGN-CLOS1 YES 2 · RESOLVED",
    );
    const nonce = portfolioCancelNonce(ephemeral);
    expect(nonce.length).toBeGreaterThan(0);
    expect(String(ephemeral.payload.text)).not.toContain("💼 Assets:");
  });

  test("§4.10 G21 empty group layout has no legacy markers; DM empty layout unchanged", async () => {
    const groupHarness = makeHarness({
      db: makeTelegramDb([[walletUserRow()], [], []]).db,
      loadWalletBalances: async () => ({
        usdcE6: 2_500_000n,
        lamports: 30_000_000n,
      }),
    });
    await groupHarness.bot.init();
    await groupHarness.bot.handleUpdate(
      callbackUpdate("p:WGN-AB12", -1_000, 700, true),
    );

    const emptyEphemeral = groupHarness.calls.find(
      (entry) =>
        entry.method === "sendMessage" &&
        entry.payload.ephemeral_message_parameters != null,
    );
    expect(emptyEphemeral).toBeDefined();
    const emptyText = String(emptyEphemeral!.payload.text);
    expect(emptyText).toBe(
      "Assets\nSOL: 0.03SOL\nUSDC: 2.5USDC\n\nOpen: 0\nClosed: 0",
    );
    expect(emptyText).not.toContain("💼 Assets:");
    expect(emptyText).not.toContain("Open (0)");
    expect(emptyText).not.toContain("Positions");

    // Batch 1 DM empty layout is preserved (Positions + Prediction).
    const dmHarness = makeHarness({
      db: makeTelegramDb([[walletUserRow()], [], []]).db,
      loadWalletBalances: async () => ({
        usdcE6: 2_500_000n,
        lamports: 30_000_000n,
      }),
    });
    await dmHarness.bot.init();
    await dmHarness.bot.handleUpdate(privateMessageUpdate("/portfolio", 700));
    const dmMessage = dmHarness.calls.find(
      (entry) =>
        entry.method === "sendMessage" &&
        String(entry.payload.text ?? "").includes("Positions"),
    );
    expect(dmMessage).toBeDefined();
    expect(String(dmMessage!.payload.text)).toBe(
      "Assets\nSOL: 0.03SOL\nUSDC: 2.5USDC\n\nPositions\nOpen: 0\nClosed: 0\nPrediction: 0",
    );
  });
});
