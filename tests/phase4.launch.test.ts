/**
 * Phase 4 Stage 1 (`P4-T1`) — offline launch-readiness verification.
 *
 * Covers the production-config contract that only matters with
 * `DEV_SAFETY_CAPS=false` and the Phase-4 operational seams:
 *   - prod config: default $25 cap, $10/$25/$50/$100 ladder + $10 floor,
 *     `RELAYER_LOW_BALANCE_LAMPORTS` default 250M / env override + `.env.example`.
 *   - velocity: 5/min + 40/day on the live guarded send path; dry-run consumes
 *     nothing; SOL wager consumes 2 tokens; authority limiter is separate.
 *   - Telegram webhook: boot-time `setWebhook` in webhook mode only; token never
 *     logged; `scripts/set-webhook.ts` contract.
 *   - Discord registration: global vs guild-scoped; `purge-guild-commands.ts`;
 *     9-command surface.
 *   - disclosure: `/metrics` beta notice now `$10–$100`; DM onboarding only.
 *   - claim script: dry-run default, live gating, idempotent proof append, no
 *     secret logging (static; requires a DB/chain to run for real).
 *
 * Strictly `$0` / offline: fake RPC connection, no network, no `.env`.
 */
import { afterEach, describe, expect, test } from "bun:test";

import { Keypair, ComputeBudgetProgram } from "@solana/web3.js";
import { REST } from "discord.js";
import { Routes } from "discord-api-types/v10";

import {
  DEV_SAFETY_CAPS,
  EnvSchema,
  MARKET_CREATION_MAX_SOL_LAMPORTS,
  MAX_AUTHORITY_SOL_LAMPORTS_PROD,
  MIN_PRODUCTION_WAGER_USDC_E6,
  PRODUCTION_USDC_PRESETS_E6,
  SAFETY_LIMITS,
  loadConfig,
  type AppConfig,
} from "../src/config";
import { getQuickBetPresets } from "../src/core/canonical";
import {
  VelocityLimiter,
  checkRelayerBalance,
  sendGuardedTransaction,
  type GuardedTransactionResult,
} from "../src/wallet/manager";
import {
  buildDiscordSlashCommands,
  registerDiscordCommands,
} from "../src/bots/discord";
import { BETA_DISCLOSURE } from "../src/web/server";

const ROOT = `${import.meta.dir}/..`;

const MINIMAL_ENV = {
  DATABASE_URL: "postgresql://user:pass@localhost:5432/wagenn",
  HELIUS_RPC_URL: "https://mainnet.helius-rpc.com/?api_key=test-key",
  HELIUS_WS_URL: "wss://mainnet.helius-rpc.com/?api_key=test-key",
} as const;

function cfg(overrides: Record<string, string | undefined> = {}): AppConfig {
  return loadConfig({ ...MINIMAL_ENV, ...overrides });
}

/** Live-mode config (needs only relayer key + fee-router pubkey + KEK). */
function liveCfg(overrides: Record<string, string | undefined> = {}): AppConfig {
  const relayer = Keypair.generate();
  const feeRouter = Keypair.generate();
  return loadConfig({
    ...MINIMAL_ENV,
    LIVE_TRADING_ENABLED: "true",
    RELAYER_PRIVATE_KEY: JSON.stringify(Array.from(relayer.secretKey)),
    FEE_ROUTER_PUBKEY: feeRouter.publicKey.toBase58(),
    WAGENN_MASTER_KEK_HEX: "a".repeat(64),
    ...overrides,
  });
}

const VALID_BLOCKHASH = "11111111111111111111111111111111";

function mockConnection(partial: Record<string, unknown>): never {
  return partial as never;
}

/** Full RPC surface for a successful live guarded send (no network). */
function liveSendConnection() {
  return mockConnection({
    getLatestBlockhash: async () => ({
      blockhash: VALID_BLOCKHASH,
      lastValidBlockHeight: 100,
    }),
    simulateTransaction: async () => ({
      value: { err: null, logs: [], unitsConsumed: 1_000 },
    }),
    sendRawTransaction: async () => "MockSig",
    getSignatureStatuses: async () => ({
      value: [{ confirmationStatus: "confirmed", slot: 1, err: null }],
    }),
    getBlockHeight: async () => 50,
    confirmTransaction: async () => ({ value: { err: null } }),
  });
}

async function read(relPath: string): Promise<string> {
  return Bun.file(`${ROOT}/${relPath}`).text();
}

afterEach(() => {
  // The per-user limiter is keyed by actor id; each test uses a unique id so
  // no explicit reset is required (it is module-private by design).
});

// ---------------------------------------------------------------------------
// Production config
// ---------------------------------------------------------------------------

describe("P4-T1 production config", () => {
  test("DEV_SAFETY_CAPS=false loads cleanly", () => {
    const config = cfg({ DEV_SAFETY_CAPS: "false" });
    expect(config.devSafetyCaps).toBe(false);
  });

  test("default per-transaction cap is $25", () => {
    expect(SAFETY_LIMITS.DEFAULT_MAX_TX_USDC_E6).toBe(25_000_000n);
  });

  test("production ladder is $10/$25/$50/$100 with a $10 floor", () => {
    expect(PRODUCTION_USDC_PRESETS_E6).toEqual([
      10_000_000n,
      25_000_000n,
      50_000_000n,
      100_000_000n,
    ]);
    expect(MIN_PRODUCTION_WAGER_USDC_E6).toBe(10_000_000n);

    // Deep pool → the full ladder.
    expect(getQuickBetPresets(1_000_000_000n, false).map((p) => p.label)).toEqual(
      ["$10", "$25", "$50", "$100"],
    );
    // 25% pool cap hides anything above the cap (pool 30M → cap 7.5M keeps $10).
    expect(getQuickBetPresets(30_000_000n, false).map((p) => p.label)).toEqual([
      "$10",
    ]);
    // $100 pool → cap $25 keeps only the first two rungs.
    expect(getQuickBetPresets(100_000_000n, false).map((p) => p.label)).toEqual([
      "$10",
      "$25",
    ]);
    // Thin pool (cap 1M) → the $10 floor always remains.
    const floor = getQuickBetPresets(4_000_000n, false);
    expect(floor).toEqual([{ label: "$10", amountUsdcE6: 10_000_000n }]);
  });

  test("relayer low-balance threshold defaults to 250M and honors an env override", () => {
    expect(cfg().relayerLowBalanceLamports).toBe(250_000_000n);
    expect(
      cfg({ RELAYER_LOW_BALANCE_LAMPORTS: "50000000" }).relayerLowBalanceLamports,
    ).toBe(50_000_000n);
    // Non-digit values are rejected by the schema.
    expect(() => cfg({ RELAYER_LOW_BALANCE_LAMPORTS: "0.5SOL" })).toThrow();
  });

  test("checkRelayerBalance honors a custom threshold", async () => {
    const low = mockConnection({ getBalance: async () => 49_999_999 });
    const alert = { fired: false };
    const info = await checkRelayerBalance(
      low,
      Keypair.generate().publicKey,
      () => {
        alert.fired = true;
      },
      50_000_000n,
    );
    expect(info.isLow).toBe(true);
    expect(alert.fired).toBe(true);

    const ok = mockConnection({ getBalance: async () => 50_000_000 });
    expect(
      (await checkRelayerBalance(ok, Keypair.generate().publicKey, undefined, 50_000_000n))
        .isLow,
    ).toBe(false);
  });

  test(".env.example carries the relayer threshold contract", async () => {
    const env = await read(".env.example");
    expect(env).toContain("RELAYER_LOW_BALANCE_LAMPORTS=250000000");
    const shape = (EnvSchema as unknown as { shape: Record<string, unknown> })
      .shape;
    expect(Object.keys(shape ?? {})).toContain("RELAYER_LOW_BALANCE_LAMPORTS");
  });

  test("authority ceilings are exposed as documented constants", () => {
    expect(MAX_AUTHORITY_SOL_LAMPORTS_PROD).toBe(50_000_000n);
    expect(MARKET_CREATION_MAX_SOL_LAMPORTS).toBe(40_000_000n);
    expect(DEV_SAFETY_CAPS.MAX_WAGER_LAMPORTS_E9).toBe(30_000_000n);
  });
});

// ---------------------------------------------------------------------------
// Velocity on the live guarded send path
// ---------------------------------------------------------------------------

describe("P4-T1 velocity limits", () => {
  let seq = 0;
  function uniq(prefix: string): string {
    seq += 1;
    return `${prefix}:${Date.now()}:${seq}`;
  }

  const cuLimit = () =>
    ComputeBudgetProgram.setComputeUnitLimit({ units: 100_000 });

  test("dry-run does not consume velocity tokens; 5/min trips on the 6th live send", async () => {
    const config = liveCfg();
    const connection = liveSendConnection();
    const relayer = Keypair.generate();
    const userId = uniq("vel-user");

    // 10 dry-runs must NOT consume any token.
    for (let i = 0; i < 10; i += 1) {
      const result: GuardedTransactionResult = await sendGuardedTransaction({
        connection,
        feePayer: relayer.publicKey,
        signers: [relayer],
        instructions: [cuLimit()],
        config,
        userId,
        idempotencyKey: uniq("dry"),
        dryRunOnly: true,
      });
      expect(result.sent).toBe(false);
      expect(result.signature).toBeNull();
    }

    // 5 live sends succeed; the 6th is blocked by the per-user limiter.
    for (let i = 0; i < 5; i += 1) {
      const result = await sendGuardedTransaction({
        connection,
        feePayer: relayer.publicKey,
        signers: [relayer],
        instructions: [cuLimit()],
        config,
        userId,
        idempotencyKey: uniq("live"),
      });
      expect(result.sent).toBe(true);
    }

    await expect(
      sendGuardedTransaction({
        connection,
        feePayer: relayer.publicKey,
        signers: [relayer],
        instructions: [cuLimit()],
        config,
        userId,
        idempotencyKey: uniq("live"),
      }),
    ).rejects.toThrow(/Velocity limit exceeded: max 5 transactions\/minute/);
  });

  test("VelocityLimiter enforces 5/min and 40/day with remaining() accounting", () => {
    // Defaults come straight from SAFETY_LIMITS.
    const limiter = new VelocityLimiter();
    const t0 = 1_000_000_000_000;
    for (let i = 0; i < 5; i += 1) limiter.consume("a", t0 + i);
    expect(limiter.remaining("a", t0 + 5)).toEqual({ perMinute: 0, perDay: 35 });
    expect(() => limiter.consume("a", t0 + 5)).toThrow(/5 transactions\/minute/);

    const daily = new VelocityLimiter();
    for (let i = 0; i < 40; i += 1) daily.consume("b", t0 + i * 60_000);
    expect(() => daily.consume("b", t0 + 40 * 60_000)).toThrow(
      /40 transactions\/day/,
    );

    // Explicit constructor overrides remain supported.
    const custom = new VelocityLimiter(2, 3);
    custom.consume("c", t0);
    custom.consume("c", t0 + 1);
    expect(() => custom.consume("c", t0 + 2)).toThrow(/2 transactions\/minute/);
  });

  test("SOL wager routes 2 guarded sends (2 tokens) — both pass userId", async () => {
    const src = await read("src/core/pmamm.ts");
    const start = src.indexOf("export async function executeSolWager");
    expect(start).toBeGreaterThanOrEqual(0);
    const next = src.indexOf("export async function", start + 10);
    const body = src.slice(start, next > start ? next : src.length);
    expect((body.match(/sendGuardedTransaction/g) ?? []).length).toBe(2);
    expect((body.match(/userId: params\.user\.userId/g) ?? []).length).toBeGreaterThanOrEqual(2);
  });

  test("trades/withdrawals/deposits pass userId into the guarded send", async () => {
    const pmamm = await read("src/core/pmamm.ts");
    for (const fn of ["executeUsdcWager", "executeDepositLiquidity"]) {
      const start = pmamm.indexOf(`export async function ${fn}`);
      expect(start).toBeGreaterThanOrEqual(0);
      const next = pmamm.indexOf("export async function", start + 10);
      const body = pmamm.slice(start, next > start ? next : pmamm.length);
      expect(body).toContain("userId: params.user.userId");
    }
    const manager = await read("src/wallet/manager.ts");
    // Both withdrawal executors thread `userId` into sendGuardedTransaction.
    expect((manager.match(/userId: params\.userId/g) ?? []).length).toBeGreaterThanOrEqual(2);
  });

  test("authority limiter is a distinct instance from the per-user limiter", async () => {
    const auth = await read("src/wallet/authoritySigner.ts");
    const mgr = await read("src/wallet/manager.ts");
    expect(auth).toContain("const authorityVelocityLimiter = new VelocityLimiter()");
    expect(mgr).toContain("const userVelocityLimiter = new VelocityLimiter()");
  });
});

// ---------------------------------------------------------------------------
// Telegram webhook boot wiring + set-webhook script
// ---------------------------------------------------------------------------

describe("P4-T1 Telegram webhook", () => {
  test("index.ts registers the webhook at boot only in webhook mode, token-free log", async () => {
    const src = await read("src/index.ts");
    expect(src).toContain('config.tgMode === "webhook"');
    expect(src).toContain("setWebhook(webhookUrl");
    expect(src).toContain("config.PUBLIC_BASE_URL.replace");
    expect(src).toContain("secret_token: config.TG_WEBHOOK_SECRET");
    expect(src).toContain("drop_pending_updates: false");
    // Exactly one setWebhook call site ⇒ it cannot also fire in polling mode.
    expect((src.match(/\.setWebhook\(/g) ?? []).length).toBe(1);
    // Webhook registration lives in the webhook branch; polling uses bot.start.
    expect(src).toContain('config.tgMode === "polling"');
    expect(src).toMatch(/telegram\.bot\s*\.start\(/);
    // Success log shows host only; never the token/secret.
    expect(src).toContain("telegram webhook registered (host=${host})");
    expect(src).not.toMatch(
      /telegram webhook registered[^\n]*TG_BOT_TOKEN/,
    );
    expect(src).not.toMatch(/telegram webhook registered[^\n]*secret/);
  });

  test("scripts/set-webhook.ts is webhook-mode-gated and never logs the token", async () => {
    const src = await read("scripts/set-webhook.ts");
    expect(src).toContain('config.tgMode !== "webhook"');
    expect(src).toContain("setWebhook(url");
    expect(src).toContain("secret_token: config.TG_WEBHOOK_SECRET");
    expect(src).toContain("registered (host=${host})");
    // The token/secret VALUE is never interpolated into any log.
    expect(src).not.toContain("${config.TG_BOT_TOKEN}");
    expect(src).not.toContain("${config.TG_WEBHOOK_SECRET}");
  });
});

// ---------------------------------------------------------------------------
// Discord command registration + purge script
// ---------------------------------------------------------------------------

describe("P4-T1 Discord registration", () => {
  test("registerDiscordCommands is guild-scoped when guildId set, global otherwise", async () => {
    const captured: Array<{ route: string; body: unknown }> = [];
    const proto = REST.prototype as unknown as {
      put: (route: string, opts: unknown) => Promise<unknown>;
    };
    const original = proto.put;
    proto.put = async (route: string, opts: unknown) => {
      captured.push({ route, body: (opts as { body?: unknown })?.body });
      return [];
    };
    try {
      await registerDiscordCommands({ token: "t", appId: "app", guildId: "guild" });
      await registerDiscordCommands({ token: "t", appId: "app" });
    } finally {
      proto.put = original;
    }
    expect(captured[0]!.route).toBe(Routes.applicationGuildCommands("app", "guild"));
    expect(captured[1]!.route).toBe(Routes.applicationCommands("app"));
    expect((captured[0]!.body as unknown[]).length).toBe(9);
  });

  test("the slash-command surface is exactly 9 (link included)", () => {
    const names = buildDiscordSlashCommands().map((c) => c.name).sort();
    expect(names).toEqual([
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
  });

  test("purge-guild-commands uses an empty guild PUT and logs only the guild id", async () => {
    const src = await read("scripts/purge-guild-commands.ts");
    expect(src).toContain("Routes.applicationGuildCommands(");
    expect(src).toContain("{ body: [] }");
    expect(src).toContain('"--guild"');
    expect(src).toContain("config.DISCORD_GUILD_ID");
    // The token VALUE is never interpolated into a log line.
    expect(src).not.toContain("${config.DISCORD_BOT_TOKEN}");
  });
});

// ---------------------------------------------------------------------------
// Disclosure
// ---------------------------------------------------------------------------

describe("P4-T1 disclosure", () => {
  test("/metrics beta disclosure moves to the $10–$100 range", () => {
    expect(BETA_DISCLOSURE).toContain("unaudited");
    expect(BETA_DISCLOSURE).toContain("$10–$100");
    expect(BETA_DISCLOSURE).not.toContain("$1–$25");
  });

  test("DM onboarding carries the beta blockquote but cardRenderer stays clean (static)", async () => {
    const tg = await read("src/bots/telegram.ts");
    // Batch 1 §4.1: native Telegram quote; the old "unaudited" line is retired.
    expect(tg).toContain(
      "<blockquote>Wagenn is in beta. Micro stakes ($10 - $100) are recommended</blockquote>",
    );
    expect(tg).not.toContain("unaudited");
    const card = await read("src/bots/cardRenderer.ts");
    expect(card).not.toContain("unaudited");
    expect(card).not.toContain("Beta · PREDICT");
  });
});

// ---------------------------------------------------------------------------
// Claim-payout script (static — needs DB/chain to run for real)
// ---------------------------------------------------------------------------

describe("P4-T1 claim-payout script", () => {
  test("dry-run by default; live requires --live + --i-authorize-mainnet-spend + LIVE_TRADING_ENABLED", async () => {
    const src = await read("scripts/claim-payout.ts");
    expect(src).toContain("--i-authorize-mainnet-spend");
    expect(src).toContain("--live");
    expect(src).toContain(
      "const dryRun = !(args.live && args.authorized && config.liveTradingEnabled);",
    );
    expect(src).toContain("dryRunOnly: dryRun");
    // Requires a --market selector.
    expect(src).toContain("--market");
  });

  test("appends the claim proof idempotently and never logs secrets", async () => {
    const src = await read("scripts/claim-payout.ts");
    // Idempotent append guard + combined-proof separator the loader/cards parse.
    expect(src).toContain("const already =");
    expect(src).toContain("| claim: ");
    expect(src).toContain("current.includes(proof)");
    // Secret hygiene: relayer key zeroed, errors sanitized.
    expect(src).toContain("relayer.secretKey.fill(0)");
    expect(src).toContain("sanitize(");
    expect(src).not.toMatch(/console\.(log|warn|error)\([^;]*PRIVATE_KEY/);
  });
});
