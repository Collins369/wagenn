/**
 * Phase 15 — shared redaction + critical-catch logging.
 *
 * Proves:
 *   - `safeErrorMessage` redacts PEM, DB/RPC URLs, credential assignments,
 *     Bearer tokens, long integer arrays, 64+ hex, 80+ base64, 43–90 base58,
 *     and caps at 200 characters;
 *   - `logSafeError`/`logSafeWarn` never throw (even if the logger does);
 *   - the Telegram Co-Host deposit catch logs a redacted reason and preserves
 *     the user-facing message (real handler execution);
 *   - a static guard keeps every audited catch wired to the shared helper.
 */
import { describe, expect, test } from "bun:test";

import { loadConfig } from "../src/config";
import { createTelegramBot, type TelegramBotDeps } from "../src/bots/telegram";
import {
  logSafeError,
  logSafeWarn,
  redactErrorText,
  safeErrorMessage,
} from "../src/core/safeError";
import { groupSyndications, lpPositions, users } from "../src/db/schema";

const ROOT = "/home/xion/wagenn";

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

// ---------------------------------------------------------------------------
// Redaction matrix
// ---------------------------------------------------------------------------

describe("safeErrorMessage — redaction matrix", () => {
  test("redacts PEM private-key blocks", () => {
    const raw =
      "failed with -----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBg\n-----END PRIVATE KEY----- trailing";
    const out = safeErrorMessage(new Error(raw));
    expect(out).toContain("[redacted-pem]");
    expect(out).not.toContain("MIIEvQIBADANBg");
  });

  test("redacts Postgres and RPC/HTTP/WS URLs (embedded API keys)", () => {
    const out = safeErrorMessage(
      "db postgresql://u:p@host:5432/wagenn rpc https://mainnet.helius-rpc.com/?api_key=KEY wss://ws.example.test/KEY",
    );
    expect(out).toContain("[redacted-db]");
    expect(out).toContain("[redacted-url]");
    expect(out).not.toContain("api_key=KEY");
    expect(out).not.toContain("ws.example.test");
  });

  test("redacts credential assignments, Bearer tokens, arrays and blobs", () => {
    for (const [raw, secret] of [
      ["api_key=AKIA123", "AKIA123"],
      ["token: tok_123", "tok_123"],
      ["secret=topsecret", "topsecret"],
      ["private_key=deadbeef", "deadbeef"],
      ["Authorization: Bearer abc.def.ghi", "abc.def.ghi"],
    ] as const) {
      const out = redactErrorText(raw);
      expect(out).not.toContain(secret);
      expect(out).toContain("[redacted]");
    }
    expect(redactErrorText("arr=[1,2,3,4,5,6,7,8,9,10]")).toContain(
      "[redacted-array]",
    );
    expect(redactErrorText(`hex=${"a".repeat(64)}`)).toContain("[redacted-hex]");
    expect(redactErrorText(`b64=${"QUJD".repeat(30)}`)).toContain(
      "[redacted-b64]",
    );
    expect(redactErrorText(`b58=${"1".repeat(44)}`)).toContain("[redacted-b58]");
  });

  test("redacts labeled integer arrays without leaking any key bytes", () => {
    const key = `[${Array.from({ length: 64 }, (_, i) => i + 1).join(",")}]`;
    const labeled = [
      `secretKey=${key}`,
      `privateKey: ${key}`,
      `secret_key = ${key}`,
      `key=${key}`,
      `token:${key}`,
    ];
    for (const raw of labeled) {
      const out = redactErrorText(raw);
      // The full array must be gone; no digit may survive anywhere.
      expect(out).not.toMatch(/[0-9]/);
      expect(out).not.toContain("secretKey=[1,");
      expect(out).not.toContain("1,2,3");
      expect(out).toContain("[redacted]");
    }
    // Bracketed labeled payloads in any form must not leak their contents.
    expect(redactErrorText("secretKey=[0x1,0x2,0x3,0x4,0x5,0x6,0x7,0x8]")).not.toMatch(
      /[0-9]/,
    );
    expect(redactErrorText("privateKey={a:1,b:2}")).not.toMatch(/[0-9]/);
  });

  test("extracts object.message and caps at 200 characters", () => {
    expect(safeErrorMessage({ message: "plain object message" })).toBe(
      "plain object message",
    );
    const long = "word ".repeat(100);
    expect(safeErrorMessage(long)).toHaveLength(200);
  });
});

// ---------------------------------------------------------------------------
// Logger safety
// ---------------------------------------------------------------------------

describe("logSafeError / logSafeWarn", () => {
  test("forwards a redacted reason and never throws when the logger throws", () => {
    const seen: Array<{ message: string; meta?: unknown }> = [];
    const logger = {
      error: (message: string, meta?: unknown) => {
        seen.push({ message, meta });
        throw new Error("logger exploded");
      },
      warn: () => {
        throw new Error("warn exploded");
      },
    };
    expect(() =>
      logSafeError(logger, "boom", new Error("https://x.test/?api_key=LEAK")),
    ).not.toThrow();
    expect(() =>
      logSafeWarn(logger, "boom-warn", new Error("secret=LEAK")),
    ).not.toThrow();
    expect(seen).toHaveLength(1);
    expect(seen[0]!.message).toBe("boom");
    const meta = seen[0]!.meta as Record<string, unknown>;
    expect(JSON.stringify(meta)).toContain("[redacted-url]");
    expect(JSON.stringify(meta)).not.toContain("LEAK");
  });

  test("does not throw without a logger", () => {
    expect(() => logSafeError(undefined, "no logger", new Error("x"))).not.toThrow();
    expect(() => logSafeWarn(undefined, "no logger", new Error("x"))).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// Telegram Co-Host catch — real handler execution
// ---------------------------------------------------------------------------

const WALLET = "WalletPubkey11111111111111111111111111111111";
const MARKET_PDA = "MarketPda1111111111111111111111111111111111";
const SHORT_CODE = "WGN-AB12";

interface ApiCall {
  method: string;
  payload: Record<string, unknown>;
}

function makeTelegramHarness(deposit: () => Promise<never>) {
  const errors: Array<{ message: string; meta?: unknown }> = [];
  const calls: ApiCall[] = [];
  const logger = {
    trace: () => undefined,
    debug: () => undefined,
    info: () => undefined,
    warn: (...args: unknown[]) => {
      errors.push({ message: String(args[0]), meta: args[1] });
    },
    error: (...args: unknown[]) => {
      errors.push({ message: String(args[0]), meta: args[1] });
    },
    fatal: () => undefined,
  };

  const user = {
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
  };

  const db = {
    select() {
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
        const rows =
          table === users
            ? [user]
            : table === lpPositions
              ? [{ count: 1 }]
              : table === groupSyndications
                ? [{ count: 0 }]
                : [];
        return Promise.resolve(rows).then(resolve, reject);
      };
      return builder;
    },
    update() {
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

  const deps: TelegramBotDeps = {
    mode: "polling",
    db: db as never,
    logger,
    now: () => 1_900_000_000_000,
    liveTradingEnabled: true,
    loadMarketByCode: async () => ({
      marketPda: MARKET_PDA,
      shortCode: SHORT_CODE,
      question: "Will SOL close above $200?",
      poolUsdcE6: 6_000_000n,
      status: "LIVE",
      volumeUsdcE6: 0n,
      uniqueTraders: 2,
      expiryTs: 2_000_000_000n,
      winningSide: null,
      resolver: { kind: "AUTO" },
      resolutionProofUrl: null,
    }),
    depositLiquidity: deposit,
    loadWalletBalances: async () => ({ usdcE6: 20_000_000n, lamports: 0n }),
  };

  const created = createTelegramBot(config(), deps);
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
      return { ok: true, result: true };
    },
  );
  return { bot, calls, errors };
}

function groupCallback(data: string) {
  return {
    update_id: 3,
    callback_query: {
      id: "cb-1",
      from: { id: 700, is_bot: false, first_name: "User" },
      chat_instance: "ci",
      data,
      message: {
        message_id: 12,
        date: 1_900_000_000,
        chat: { id: -1_000, type: "supergroup", title: "Traders" },
      },
    },
  };
}

describe("telegram Co-Host deposit catch", () => {
  test("logs a redacted error and preserves the user-facing message", async () => {
    const harness = makeTelegramHarness(async () => {
      throw new Error(
        "deposit failed: insufficient lamports https://rpc.example.test/?api_key=LEAK",
      );
    });
    await harness.bot.init();
    // Open the panel, then tap the $5 preset.
    await harness.bot.handleUpdate(groupCallback(`c:${SHORT_CODE}`));
    await harness.bot.handleUpdate(
      groupCallback(`x:chp:${SHORT_CODE}:${(5_000_000n).toString(36)}`),
    );

    const logged = harness.errors.filter(
      (entry) => entry.message === "telegram: cohost deposit failed",
    );
    expect(logged).toHaveLength(1);
    const meta = logged[0]!.meta as Record<string, unknown>;
    expect(String(meta.reason)).toContain("insufficient lamports");
    expect(JSON.stringify(meta)).toContain("[redacted-url]");
    expect(JSON.stringify(meta)).not.toContain("LEAK");

    const texts = harness.calls
      .filter((call) => call.method === "sendMessage")
      .map((call) => String(call.payload.text ?? ""));
    expect(
      texts.some(
        (text) =>
          text.includes("Co-Host deposit was not executed") &&
          text.includes("deposit failed"),
      ),
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Static guard — every audited catch stays wired to the shared helper
// ---------------------------------------------------------------------------

interface CatchGuard {
  readonly file: string;
  readonly logToken: string;
  readonly nearToken: string;
}

const CATCH_GUARDS: readonly CatchGuard[] = [
  // Telegram
  { file: "src/bots/telegram.ts", logToken: "telegram: cohost deposit failed", nearToken: 'reason: "deposit failed"' },
  { file: "src/bots/telegram.ts", logToken: "telegram: join cohost deposit failed", nearToken: 'reason: "deposit failed"' },
  { file: "src/bots/telegram.ts", logToken: "telegram: resolve failed", nearToken: "Resolution failed. Please try again." },
  { file: "src/bots/telegram.ts", logToken: "telegram: create market failed", nearToken: "Market creation is unavailable right now." },
  { file: "src/bots/telegram.ts", logToken: "telegram: cohost balance read failed", nearToken: "return null;" },
  // Discord
  { file: "src/bots/discord.ts", logToken: "discord: cohost deposit failed", nearToken: 'reason: "deposit failed"' },
  { file: "src/bots/discord.ts", logToken: "discord: join cohost deposit failed", nearToken: 'reason: "deposit failed"' },
  { file: "src/bots/discord.ts", logToken: "discord: resolve failed", nearToken: "Resolution failed. Please try again." },
  { file: "src/bots/discord.ts", logToken: "discord: create market failed", nearToken: "Market creation is unavailable right now." },
  { file: "src/bots/discord.ts", logToken: "discord: cohost balance read failed", nearToken: "return null;" },
  // index.ts
  { file: "src/index.ts", logToken: "cohost: wallet lookup failed", nearToken: "Wallet lookup failed" },
  { file: "src/index.ts", logToken: "cohost: relayer key load failed", nearToken: "Relayer is unavailable" },
  { file: "src/index.ts", logToken: "cohost: deposit execution failed", nearToken: "DEPOSIT_EXECUTION_FAILED" },
  // authorityOps.ts
  { file: "src/bots/authorityOps.ts", logToken: "authorityOps: pool seed failed", nearToken: "safeErrorMessage(error)" },
  { file: "src/bots/authorityOps.ts", logToken: "authorityOps: syndication upsert failed", nearToken: "logSafeError(" },
];

describe("static logging guard", () => {
  test("every audited catch calls the shared logger near its outcome", async () => {
    const sources = new Map<string, string>();
    for (const guard of CATCH_GUARDS) {
      if (!sources.has(guard.file)) {
        sources.set(guard.file, await Bun.file(`${ROOT}/${guard.file}`).text());
      }
    }
    const offenders: string[] = [];
    for (const guard of CATCH_GUARDS) {
      const source = sources.get(guard.file)!;
      const index = source.indexOf(guard.logToken);
      if (index < 0) {
        offenders.push(`${guard.file}: missing log token "${guard.logToken}"`);
        continue;
      }
      const window = source.slice(Math.max(0, index - 300), index + 600);
      if (!window.includes(guard.nearToken)) {
        offenders.push(
          `${guard.file}: "${guard.logToken}" not adjacent to "${guard.nearToken}"`,
        );
      }
    }
    expect(offenders).toEqual([]);
  });

  test("autoClaim no longer carries a private safeErrorMessage duplicate", async () => {
    const source = await Bun.file(`${ROOT}/src/core/autoClaim.ts`).text();
    expect(source).not.toContain("function safeErrorMessage");
    expect(source).toContain('from "./safeError"');
  });
});
