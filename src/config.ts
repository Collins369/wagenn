/**
 * Wagenn configuration — Mainnet-First v2.2.
 *
 * This module is intentionally side-effect free at import time: importing the
 * locked constants (or `loadConfig` for tests) must never crash because the
 * process environment is empty. `getConfig()` is the lazy, cached accessor
 * used by runtime entry points.
 */
import { z } from "zod";

// ---------------------------------------------------------------------------
// Locked mainnet constants (never override from env).
// ---------------------------------------------------------------------------

/** Solana Mainnet-Beta genesis hash. Any mismatch is fatal at startup. */
export const MAINNET_GENESIS_HASH =
  "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";

/** PREDICT dynamic pm-AMM program (mainnet). */
export const PREDICT_PROGRAM_ID =
  "GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y";

/** Mainnet USDC mint (6 decimals). */
export const MAINNET_USDC_MINT =
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

/** Wrapped SOL mint. */
export const MAINNET_SOL_MINT =
  "So11111111111111111111111111111111111111112";

/** Jupiter 0-bps Swap API (V2 build endpoint base). */
export const JUPITER_SWAP_V2_BASE_URL = "https://api.jup.ag/swap/v2";

/** Default Jupiter Prediction (Phase 8) API base URL. */
export const JUPITER_PREDICT_BASE_URL_DEFAULT =
  "https://api.jup.ag/prediction/v1";

/** Default Pyth Hermes v2 endpoint. */
export const PYTH_HERMES_URL_DEFAULT = "https://hermes.pyth.network";

/** Pyth SOL/USD price feed id (mainnet). */
export const PYTH_SOL_USD_FEED_ID =
  "0xef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d";

/** Pyth BTC/USD price feed id (mainnet). */
export const PYTH_BTC_USD_FEED_ID =
  "0xe62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43";

// ---------------------------------------------------------------------------
// Locked safety caps (integer minor units only — never floats).
// ---------------------------------------------------------------------------

/** Hard development caps applied while `DEV_SAFETY_CAPS=true`. */
export const DEV_SAFETY_CAPS = Object.freeze({
  /** $2.00 USDC per wager (micro-USDC). */
  MAX_WAGER_USDC_E6: 2_000_000n,
  /** 0.03 SOL per wager (lamports). */
  MAX_WAGER_LAMPORTS_E9: 30_000_000n,
  /** $10.00 USDC max vault / seed (micro-USDC). */
  MAX_SEED_USDC_E6: 10_000_000n,
} as const);

/**
 * Measured SOL budget for creating a market via `initializeMarket`.
 *
 * A Mainnet-Beta canary measured the `initializeMarket` transaction consuming
 * ~33,995,320 lamports (≈0.034 SOL, including the Metaplex metadata account
 * rent). This budget adds ~6M lamports of headroom (40,000,000n total) so the
 * declared pre-flight spend is a truthful cap for market creation.
 *
 * This is an AUTHORITY-OP budget only; it never relaxes the wager/seed caps in
 * `DEV_SAFETY_CAPS` or the relayer spend guards.
 */
export const MARKET_CREATION_MAX_SOL_LAMPORTS = 40_000_000n;

/**
 * Conservative PRODUCTION authority-op SOL ceiling (0.05 SOL) used when
 * `DEV_SAFETY_CAPS=false`. It is larger than the measured market-creation cost
 * (~0.034 SOL) with headroom, but still bounds any single authority signature.
 * The dev ceiling (`DEV_SAFETY_CAPS.MAX_WAGER_LAMPORTS_E9`) still applies while
 * dev caps are on.
 */
export const MAX_AUTHORITY_SOL_LAMPORTS_PROD = 50_000_000n;

/** Non-negotiable limits enforced regardless of `DEV_SAFETY_CAPS`. */
export const SAFETY_LIMITS = Object.freeze({
  /** $1.00 USDC minimum wager floor (micro-USDC). */
  MIN_WAGER_USDC_E6: 1_000_000n,
  /** 0.01 SOL minimum wager floor (lamports). */
  MIN_WAGER_LAMPORTS: 10_000_000n,
  /** Default per-user transaction cap: $25.00 USDC (micro-USDC). */
  DEFAULT_MAX_TX_USDC_E6: 25_000_000n,
  /** Maximum market expiry horizon: 30 days. */
  MAX_EXPIRY_HORIZON_SECS: 30 * 86_400,
  /** Private confirmation when quoted price drifts more than 2¢ (200 bps). */
  DRIFT_CONFIRM_BPS: 200,
  /** Private confirmation when price impact exceeds 10% (1_000 bps). */
  IMPACT_CONFIRM_BPS: 1_000,
  /** Alert threshold for the relayer's SOL balance: 0.25 SOL. */
  RELAYER_LOW_BALANCE_LAMPORTS: 250_000_000n,
  /** Per-user velocity cap: 5 transactions per minute. */
  VELOCITY_MAX_TX_PER_MIN: 5,
  /** Per-user velocity cap: 40 transactions per day. */
  VELOCITY_MAX_TX_PER_DAY: 40,
  /** Minimum ATA rent reimbursement: $0.15 USDC (micro-USDC). */
  RENT_REIMB_MIN_USDC_E6: 150_000n,
  /** Rent reimbursement multiplier: 1.25x live rent (12_500 bps). */
  RENT_REIMB_MULTIPLIER_BPS: 12_500,
} as const);

/** Creator-fee waterfall in basis points (LP + creator + admin + Wagenn = 10_000). */
export const CREATOR_FEE_SPLIT_BPS = Object.freeze({
  LP_PRO_RATA: 3_000,
  CREATOR: 1_000,
  GROUP_ADMIN: 2_000,
  WAGENN: 4_000,
} as const);

/**
 * Production minimum wager floor ($10.00 USDC, micro-USDC).
 *
 * When `DEV_SAFETY_CAPS=false` the hybrid stake ticket enforces a $10 minimum
 * and $10/$25/$50/$100 presets. Dev/canary mode keeps the $1.00 floor from
 * `SAFETY_LIMITS.MIN_WAGER_USDC_E6` so existing canary behavior is preserved.
 */
export const MIN_PRODUCTION_WAGER_USDC_E6 = 10_000_000n;

/**
 * Phase 13 — minimum upfront `/create <pool>` seed ($2.00 USDC, micro-USDC).
 *
 * `/create` accepts an optional leading pool seed between this floor and
 * `DEV_SAFETY_CAPS.MAX_SEED_USDC_E6` ($10.00) **regardless of dev-cap mode**.
 * This is a create-time seed range, not a relaxation of any wager/seed cap:
 * the existing `MAX_SEED_USDC_E6` ($10) and user `maxTxUsdcE6` caps still apply.
 * Amounts like `50` remain unsupported and reject before any create/seed.
 */
export const MIN_POOL_SEED_USDC_E6 = 2_000_000n;

/**
 * USD preset ladder for the production stake ticket. Filtered by pool depth
 * (≤25%) at render time; the $10 floor always remains available.
 */
export const PRODUCTION_USDC_PRESETS_E6: readonly bigint[] = Object.freeze([
  10_000_000n,
  25_000_000n,
  50_000_000n,
  100_000_000n,
]);

// ---------------------------------------------------------------------------
// Transaction / account limits (locked).
// ---------------------------------------------------------------------------

/**
 * Hard priority-fee cap (micro-lamports per compute unit) while
 * `DEV_SAFETY_CAPS=true`. Helius can return multi-million µLamport bids during
 * congestion; Wagenn never pays more than this during development.
 */
export const MAX_PRIORITY_FEE_MICRO_LAMPORTS_DEV = 200_000;

/**
 * Absolute priority-fee ceiling (micro-lamports per CU) once the development
 * caps are lifted. Even in production Wagenn clamps provider spikiness here.
 */
export const MAX_PRIORITY_FEE_MICRO_LAMPORTS_CEILING = 1_000_000;

/**
 * Solana's serialized packet limit. Every Wagenn v0 transaction (including the
 * Jupiter leg) MUST serialize to at most this many bytes.
 */
export const MAX_TX_BYTES = 1_232;

/** On-chain `Market` account data size (measured live; IDL says 429). */
export const MARKET_ACCOUNT_DATA_SIZE = 443;

// ---------------------------------------------------------------------------
// Environment schema.
// ---------------------------------------------------------------------------

type EnvSource = Record<string, string | undefined>;

/** Treat empty `.env` values (`KEY=`) as unset so optional keys stay clean. */
const emptyToUndefined = (value: unknown): unknown =>
  typeof value === "string" && value.trim() === "" ? undefined : value;

const optionalStr = (schema: z.ZodString) =>
  z.preprocess(emptyToUndefined, schema.optional());

const booleanEnv = (defaultValue: boolean) =>
  z.preprocess(emptyToUndefined, z.stringbool().default(defaultValue));

const looksLikeTestnet = (value: string): boolean => /devnet|testnet/i.test(value);

const httpsUrl = (label: string) =>
  z
    .string()
    .min(1, `${label} is required`)
    .refine((value) => /^https:\/\//i.test(value), `${label} must use https://`)
    .refine(
      (value) => !looksLikeTestnet(value),
      `${label} must target mainnet-beta (devnet/testnet URLs are refused)`,
    );

const wssUrl = (label: string) =>
  z
    .string()
    .min(1, `${label} is required`)
    .refine((value) => /^wss:\/\//i.test(value), `${label} must use wss://`)
    .refine(
      (value) => !looksLikeTestnet(value),
      `${label} must target mainnet-beta (devnet/testnet URLs are refused)`,
    );

const postgresUrl = z
  .string()
  .min(1, "DATABASE_URL is required")
  .refine(
    (value) => /^postgres(ql)?:\/\//i.test(value),
    "DATABASE_URL must start with postgres:// or postgresql://",
  )
  .refine(
    (value) => !value.includes("${{"),
    "DATABASE_URL must be a concrete connection string (unresolved Railway template variables are not accepted)",
  );

const hexKey64 = z
  .string()
  .regex(/^[0-9a-fA-F]{64}$/, "must be 64 hexadecimal characters (32 bytes)");

const optionalHttps = (label: string) =>
  optionalStr(
    z
      .string()
      .refine((value) => /^https:\/\//i.test(value), `${label} must use https://`)
      .refine(
        (value) => !looksLikeTestnet(value),
        `${label} must target mainnet-beta (devnet/testnet URLs are refused)`,
      ),
  );

/** Optional absolute URL that must use TLS (no mainnet/testnet semantics). */
const optionalHttpsUrl = (label: string) =>
  optionalStr(
    z
      .string()
      .url(`${label} must be a URL`)
      .refine(
        (value) => /^https:\/\//i.test(value),
        `${label} must use https://`,
      ),
  );

export const EnvSchema = z
  .object({
    // Runtime ---------------------------------------------------------------
    NODE_ENV: z
      .enum(["development", "production", "test"])
      .default("development"),
    PORT: z.preprocess(
      emptyToUndefined,
      z.coerce.number().int().min(1).max(65_535).default(3_000),
    ),
    LOG_LEVEL: z
      .enum(["trace", "debug", "info", "warn", "error", "fatal"])
      .default("info"),
    DEV_SAFETY_CAPS: booleanEnv(true),

    // Phase 0 required (mainnet only) ---------------------------------------
    DATABASE_URL: postgresUrl,
    HELIUS_RPC_URL: httpsUrl("HELIUS_RPC_URL"),
    HELIUS_WS_URL: wssUrl("HELIUS_WS_URL"),

    // Phase 0 optional / failover -------------------------------------------
    ORBITFLARE_RPC_URL: optionalHttps("ORBITFLARE_RPC_URL"),
    ORBITFLARE_API_KEY: optionalStr(z.string().min(1)),
    JUPITER_API_KEY: optionalStr(z.string().min(1)),

    // Phase 8 optional (Jupiter Prediction markets) -------------------------
    /**
     * Master gate for Jupiter Prediction discovery / quote / trade. Off by
     * default; buy/sell/claim additionally require `LIVE_TRADING_ENABLED`.
     */
    JUP_PREDICT_ENABLED: booleanEnv(false),
    /** Prediction API base URL (https only; never carries key material). */
    JUPITER_PREDICT_BASE_URL: optionalHttpsUrl(
      "JUPITER_PREDICT_BASE_URL",
    ).transform((value) => value ?? JUPITER_PREDICT_BASE_URL_DEFAULT),

    // Phase 1 optional (live trading / wallet custody) ----------------------
    WAGENN_MASTER_KEK_HEX: optionalStr(hexKey64),
    RELAYER_PRIVATE_KEY: optionalStr(z.string().min(1)),
    FEE_ROUTER_PRIVATE_KEY: optionalStr(z.string().min(1)),
    FEE_ROUTER_PUBKEY: optionalStr(z.string().min(1)),
    PRIVATE_TEST_MARKET_PDA: optionalStr(z.string().min(1)),
    LIVE_TRADING_ENABLED: booleanEnv(false),
    /**
     * Optional relayer low-balance alert threshold in lamports (digit string).
     * Defaults to `SAFETY_LIMITS.RELAYER_LOW_BALANCE_LAMPORTS` (0.25 SOL).
     */
    RELAYER_LOW_BALANCE_LAMPORTS: optionalStr(z.string().regex(/^\d+$/, "RELAYER_LOW_BALANCE_LAMPORTS must be a digit string")),
    /**
     * Gate for authority-only signing (`initializeMarket`, `initializeVault`,
     * `resolveMarket`). Off by default so no hot code path can ever load the
     * fee-router private key unless an operator explicitly opts in.
     */
    AUTHORITY_OPS_ENABLED: booleanEnv(false),

    // Phase 2 optional (Telegram) -------------------------------------------
    TG_BOT_TOKEN: optionalStr(z.string().min(1)),
    /**
     * Delivery mode for the Telegram bot. `webhook` (default) requires
     * `TG_WEBHOOK_SECRET` + `PUBLIC_BASE_URL`; `polling` requires neither and
     * is used for local VPS testing before the Railway deploy.
     */
    TG_MODE: z.preprocess(
      emptyToUndefined,
      z.enum(["webhook", "polling"]).default("webhook"),
    ),
    TG_WEBHOOK_SECRET: optionalStr(z.string().min(1)),
    PUBLIC_BASE_URL: optionalHttpsUrl("PUBLIC_BASE_URL"),
    /** Optional Telegram chat id for relayer low-balance operator alerts. */
    ADMIN_TG_CHAT_ID: optionalStr(
      z
        .string()
        .regex(
          /^-?\d{1,20}$/,
          "ADMIN_TG_CHAT_ID must be a numeric chat id",
        ),
    ),
    /**
     * Optional comma-separated list of positive Telegram **user** ids that may
     * run operator commands (`/wager`). This is the safe way to authorize
     * operators when `ADMIN_TG_CHAT_ID` holds a negative group id.
     */
    ADMIN_TG_USER_IDS: optionalStr(
      z
        .string()
        .trim()
        .regex(
          /^[1-9]\d*(?:\s*,\s*[1-9]\d*)*$/,
          "ADMIN_TG_USER_IDS must be a comma-separated list of positive numeric Telegram user IDs",
        ),
    ),

    /**
     * Optional comma-separated list of positive numeric **Discord** user ids
     * that may run operator commands (`/resolve`). Mirrors
     * `ADMIN_TG_USER_IDS`; it is the only way to authorize Discord operators.
     */
    ADMIN_DISCORD_USER_IDS: optionalStr(
      z
        .string()
        .trim()
        .regex(
          /^[1-9]\d*(?:\s*,\s*[1-9]\d*)*$/,
          "ADMIN_DISCORD_USER_IDS must be a comma-separated list of positive numeric Discord user IDs",
        ),
    ),

    // Phase 3 optional (Pyth resolver + Discord) ----------------------------
    PYTH_RESOLVER_ENABLED: booleanEnv(false),
    PYTH_API_KEY: optionalStr(z.string().min(1)),
    /** Auto-resolver poll cadence in milliseconds (1s..300s, default 15s). */
    PYTH_POLL_INTERVAL_MS: z.preprocess(
      emptyToUndefined,
      z.coerce.number().int().min(1_000).max(300_000).default(15_000),
    ),
    PYTH_HERMES_URL: optionalHttpsUrl("PYTH_HERMES_URL").transform(
      (value) => value ?? PYTH_HERMES_URL_DEFAULT,
    ),
    PYTH_SOL_USD_FEED_ID: optionalStr(z.string().min(1)).transform(
      (value) => value ?? PYTH_SOL_USD_FEED_ID,
    ),
    PYTH_BTC_USD_FEED_ID: optionalStr(z.string().min(1)).transform(
      (value) => value ?? PYTH_BTC_USD_FEED_ID,
    ),
    DISCORD_BOT_TOKEN: optionalStr(z.string().min(1)),
    DISCORD_APP_ID: optionalStr(z.string().min(1)),
    DISCORD_GUILD_ID: optionalStr(z.string().min(1)),
  })
  .superRefine((env, ctx) => {
    // OrbitFlare: key must be present either in the URL or as a separate env.
    if (
      env.ORBITFLARE_RPC_URL &&
      !hasQueryParam(env.ORBITFLARE_RPC_URL, "api_key") &&
      !env.ORBITFLARE_API_KEY
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["ORBITFLARE_API_KEY"],
        message:
          "ORBITFLARE_API_KEY is required when ORBITFLARE_RPC_URL has no api_key query parameter",
      });
    }

    // Hot live trading only needs the relayer key + the fee-router PUBLIC key.
    // It intentionally does NOT require FEE_ROUTER_PRIVATE_KEY: the hot trade
    // path must never be able to load the authority private key (Check #2).
    if (env.LIVE_TRADING_ENABLED) {
      const required = [
        "RELAYER_PRIVATE_KEY",
        "FEE_ROUTER_PUBKEY",
        "WAGENN_MASTER_KEK_HEX",
      ] as const;
      for (const key of required) {
        if (!env[key]) {
          ctx.addIssue({
            code: "custom",
            path: [key],
            message: `${key} is required when LIVE_TRADING_ENABLED=true`,
          });
        }
      }
    }

    // Authority ops (initializeMarket / initializeVault / resolveMarket) need
    // the fee-router private key. They are isolated in authoritySigner.ts and
    // gated by their own flag so hot trading never depends on them.
    if (env.AUTHORITY_OPS_ENABLED) {
      const required = ["FEE_ROUTER_PRIVATE_KEY", "FEE_ROUTER_PUBKEY"] as const;
      for (const key of required) {
        if (!env[key]) {
          ctx.addIssue({
            code: "custom",
            path: [key],
            message: `${key} is required when AUTHORITY_OPS_ENABLED=true`,
          });
        }
      }
    }

    // Pyth auto-resolver requires an API key on Hermes v2.
    if (env.PYTH_RESOLVER_ENABLED && !env.PYTH_API_KEY) {
      ctx.addIssue({
        code: "custom",
        path: ["PYTH_API_KEY"],
        message: "PYTH_API_KEY is required when PYTH_RESOLVER_ENABLED=true",
      });
    }

    // Jupiter Prediction needs its API key plus the wallet KEK used to decrypt
    // the user's DM wallet for signing. Validation errors carry paths only.
    if (env.JUP_PREDICT_ENABLED) {
      if (!env.JUPITER_API_KEY) {
        ctx.addIssue({
          code: "custom",
          path: ["JUPITER_API_KEY"],
          message: "JUPITER_API_KEY is required when JUP_PREDICT_ENABLED=true",
        });
      }
      if (!env.WAGENN_MASTER_KEK_HEX) {
        ctx.addIssue({
          code: "custom",
          path: ["WAGENN_MASTER_KEK_HEX"],
          message:
            "WAGENN_MASTER_KEK_HEX is required when JUP_PREDICT_ENABLED=true (user wallet signing)",
        });
      }
    }

    // Telegram webhook configuration is required only in webhook mode. Polling
    // mode deliberately needs neither a public HTTPS URL nor a webhook secret.
    if (env.TG_BOT_TOKEN && env.TG_MODE === "webhook") {
      if (!env.TG_WEBHOOK_SECRET) {
        ctx.addIssue({
          code: "custom",
          path: ["TG_WEBHOOK_SECRET"],
          message:
            "TG_WEBHOOK_SECRET is required when TG_BOT_TOKEN is set in webhook mode",
        });
      }
      if (!env.PUBLIC_BASE_URL) {
        ctx.addIssue({
          code: "custom",
          path: ["PUBLIC_BASE_URL"],
          message:
            "PUBLIC_BASE_URL is required when TG_BOT_TOKEN is set in webhook mode",
        });
      }
    }

    // Discord bot requires its application id.
    if (env.DISCORD_BOT_TOKEN && !env.DISCORD_APP_ID) {
      ctx.addIssue({
        code: "custom",
        path: ["DISCORD_APP_ID"],
        message: "DISCORD_APP_ID is required when DISCORD_BOT_TOKEN is set",
      });
    }
  });

export type Env = z.output<typeof EnvSchema>;

/** Normalized runtime configuration derived from a validated environment. */
export interface AppConfig extends Env {
  readonly port: number;
  readonly nodeEnv: Env["NODE_ENV"];
  readonly logLevel: Env["LOG_LEVEL"];
  readonly devSafetyCaps: boolean;
  readonly databaseUrl: string;
  readonly heliusRpcUrl: string;
  readonly heliusWsUrl: string;
  readonly orbitflareRpcUrl?: string;
  readonly liveTradingEnabled: boolean;
  readonly authorityOpsEnabled: boolean;
  /** Optional Phase 1 custody / signer material (never logged). */
  readonly relayerPrivateKey?: string;
  readonly wagennMasterKekHex?: string;
  /** Fee-router PUBLIC key only — safe for hot trading paths. */
  readonly feeRouterPubkey?: string;
  /**
   * Fee-router PRIVATE key. Only `src/wallet/authoritySigner.ts` may read this
   * field; every hot path must use `feeRouterPubkey` instead (Check #2).
   */
  readonly feeRouterPrivateKey?: string;
  readonly privateTestMarketPda?: string;
  readonly jupiterApiKey?: string;
  /** Jupiter Prediction feature gate (Phase 8). */
  readonly jupPredictEnabled: boolean;
  /** Validated Jupiter Prediction base URL (https only). */
  readonly jupiterPredictBaseUrl: string;
  /** Telegram delivery mode (`webhook` requires secret + public URL). */
  readonly tgMode: Env["TG_MODE"];
  /** Optional operator alert chat id for the relayer low-balance loop. */
  readonly adminTgChatId?: string;
  /** Parsed `ADMIN_TG_USER_IDS` allowlist (`[]` when unset). */
  readonly adminTgUserIds: readonly string[];
  /** Parsed `ADMIN_DISCORD_USER_IDS` operator allowlist (`[]` when unset). */
  readonly adminDiscordUserIds: readonly string[];
  /** Pyth auto-resolver poll cadence in milliseconds (default 15s). */
  readonly pythPollIntervalMs: number;
  /** Relayer low-balance alert threshold in lamports (default 0.25 SOL). */
  readonly relayerLowBalanceLamports: bigint;
}

const hasQueryParam = (rawUrl: string, param: string): boolean => {
  try {
    return new URL(rawUrl).searchParams.has(param);
  } catch {
    return false;
  }
};

/**
 * Format Zod issues as `PATH: message` lines only.
 * Never interpolate environment *values* into the error text.
 */
export function formatEnvError(error: z.ZodError): string {
  const lines = error.issues.map((issue) => {
    const path = issue.path.length > 0 ? issue.path.join(".") : "(root)";
    return `- ${path}: ${issue.message}`;
  });
  return ["Invalid environment configuration:", ...lines].join("\n");
}

/** Validate an explicit environment source. Throws with a redacted message. */
export function loadConfig(source: EnvSource = process.env): AppConfig {
  const result = EnvSchema.safeParse(source);
  if (!result.success) {
    throw new Error(formatEnvError(result.error));
  }

  const env = result.data;
  return {
    ...env,
    port: env.PORT,
    nodeEnv: env.NODE_ENV,
    logLevel: env.LOG_LEVEL,
    devSafetyCaps: env.DEV_SAFETY_CAPS,
    databaseUrl: env.DATABASE_URL,
    heliusRpcUrl: env.HELIUS_RPC_URL,
    heliusWsUrl: env.HELIUS_WS_URL,
    orbitflareRpcUrl: env.ORBITFLARE_RPC_URL,
    liveTradingEnabled: env.LIVE_TRADING_ENABLED,
    authorityOpsEnabled: env.AUTHORITY_OPS_ENABLED,
    relayerPrivateKey: env.RELAYER_PRIVATE_KEY,
    wagennMasterKekHex: env.WAGENN_MASTER_KEK_HEX,
    feeRouterPubkey: env.FEE_ROUTER_PUBKEY,
    feeRouterPrivateKey: env.FEE_ROUTER_PRIVATE_KEY,
    privateTestMarketPda: env.PRIVATE_TEST_MARKET_PDA,
    jupiterApiKey: env.JUPITER_API_KEY,
    jupPredictEnabled: env.JUP_PREDICT_ENABLED,
    jupiterPredictBaseUrl: env.JUPITER_PREDICT_BASE_URL,
    tgMode: env.TG_MODE,
    adminTgChatId: env.ADMIN_TG_CHAT_ID,
    adminTgUserIds: (env.ADMIN_TG_USER_IDS ?? "")
      .split(",")
      .map((value) => value.trim())
      .filter((value) => value.length > 0),
    adminDiscordUserIds: (env.ADMIN_DISCORD_USER_IDS ?? "")
      .split(",")
      .map((value) => value.trim())
      .filter((value) => value.length > 0),
    pythPollIntervalMs: env.PYTH_POLL_INTERVAL_MS,
    relayerLowBalanceLamports:
      env.RELAYER_LOW_BALANCE_LAMPORTS !== undefined
        ? BigInt(env.RELAYER_LOW_BALANCE_LAMPORTS)
        : SAFETY_LIMITS.RELAYER_LOW_BALANCE_LAMPORTS,
  };
}

/**
 * Resolve the operator allowlist for `/wager`.
 *
 * `ADMIN_TG_USER_IDS` wins when present. Otherwise a positive numeric
 * `ADMIN_TG_CHAT_ID` (a Telegram user id) authorizes that user. A negative
 * group/supergroup chat id is NEVER treated as an operator identity; it fails
 * closed with a warning until `ADMIN_TG_USER_IDS` is set.
 */
export function resolveOperatorUserIds(
  config: Pick<AppConfig, "adminTgChatId" | "adminTgUserIds">,
): { operatorUserIds: string[]; warnings: string[] } {
  if (config.adminTgUserIds.length > 0) {
    return { operatorUserIds: [...config.adminTgUserIds], warnings: [] };
  }
  if (config.adminTgChatId) {
    if (/^[1-9]\d*$/.test(config.adminTgChatId)) {
      return { operatorUserIds: [config.adminTgChatId], warnings: [] };
    }
    return {
      operatorUserIds: [],
      warnings: [
        "ADMIN_TG_CHAT_ID is a negative group chat ID and ADMIN_TG_USER_IDS is unset; /wager operator authorization is fail-closed. Set ADMIN_TG_USER_IDS to authorize operators.",
      ],
    };
  }
  return { operatorUserIds: [], warnings: [] };
}

let cachedConfig: AppConfig | undefined;

/** Lazily validate and cache the process environment (runtime entry points). */
export function getConfig(): AppConfig {
  cachedConfig ??= loadConfig(process.env);
  return cachedConfig;
}

/** Test helper: clear the cached config so a new environment can be loaded. */
export function resetConfigCache(): void {
  cachedConfig = undefined;
}

/**
 * Inject an API key into a URL as a query parameter when it is absent.
 * OrbitFlare accepts `?api_key=` on the RPC URL.
 */
export function applyApiKeyQuery(
  rawUrl: string,
  apiKey?: string,
  param = "api_key",
): string {
  if (!apiKey) {
    return rawUrl;
  }

  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return rawUrl;
  }

  if (!url.searchParams.has(param)) {
    url.searchParams.set(param, apiKey);
  }
  return url.toString();
}

/**
 * Assert that the live connection is Solana Mainnet-Beta.
 * Throws (fatal) on any mismatch so the process cannot start on the wrong chain.
 */
export async function assertMainnetGenesis(connection: {
  getGenesisHash(): Promise<string>;
}): Promise<string> {
  const actual = await connection.getGenesisHash();

  if (actual !== MAINNET_GENESIS_HASH) {
    throw new Error(
      `FATAL: genesis hash mismatch. Expected Mainnet-Beta ${MAINNET_GENESIS_HASH}, received ${String(
        actual,
      )}. Refusing to start.`,
    );
  }

  return actual;
}
