/**
 * grammY Telegram bot (Bot API 10.3).
 *
 * Safety invariants enforced here:
 *   - User-specific quotes/confirmations use `ephemeral_message_parameters`
 *     inside the 15s callback window; a failure NEVER falls back to the public
 *     group (only `answerCallbackQuery({ show_alert })` or a private DM).
 *   - `deleteEphemeralMessage` is called on confirm AND cancel whenever the
 *     ephemeral id is known.
 *   - DM-only key import deletes the message immediately (even on invalid
 *     input) and never logs raw payloads; key export is DM-only and auto-deletes
 *     after 30 seconds.
 *   - Trade handlers only mark `group_syndications.is_dirty` + activity; they
 *     NEVER edit a card message directly.
 *
 * This module never reads a private key or the master custody key; wallet
 * operations are delegated to `src/wallet/manager.ts`.
 */
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { Bot, type Context } from "grammy";
import type {
  BotCommand,
  InlineKeyboardButton,
  InlineKeyboardMarkup,
  KeyboardButton,
  ReplyKeyboardMarkup,
} from "grammy/types";
import type { PmAmmClient } from "@pm-amm/sdk";
import type { Connection } from "@solana/web3.js";

import {
  DEV_SAFETY_CAPS,
  MIN_POOL_SEED_USDC_E6,
  SAFETY_LIMITS,
  resolveOperatorUserIds,
  type AppConfig,
} from "../config";
import type { Database } from "../db";
import { getQuickBetPresets } from "../core/canonical";
import { checkPredictSolBalance } from "../core/predictSolPreflight";
import { logSafeError, logSafeWarn } from "../core/safeError";
import {
  computeSolPresets,
  convertAmountPure,
  minWagerFloorUsdcE6,
  validateWagerFloor,
} from "./assetConvert";
import {
  groupSyndications,
  lpPositions,
  markets,
  trades,
  users,
} from "../db/schema";
import {
  MAX_IMPORT_BYTES,
  WalletDeletionError,
  exportUserSecretKeyBase58,
  getUserByPlatformIdentity,
  provisionWallet as defaultProvisionWallet,
  type DeleteOrUnbindWalletResult,
  type PlatformIdentity,
} from "../wallet/manager";
import {
  getPoolState,
  isPoolStale,
  priceBpsFromPoolState,
  quotePool,
  type PoolState,
} from "../core/poolCache";
import {
  claimResultMessage,
  formatClaimUsdc,
  withdrawLpResultMessage,
  type ClaimWinningsFn,
  type ClaimWinningsResult,
  type WithdrawLpResult,
} from "../core/autoClaim";
import {
  decodeCallbackData,
  encodeCallbackData,
  formatUsdc,
  renderCard,
  resolveCreatorName,
  resolveUsernameHandle,
  type CallbackPayload,
  type CardButton,
  type CardResolver,
  type MarketCardModel,
  type PortfolioPositionLine,
  type PortfolioTextInput,
} from "./cardRenderer";
import {
  ConfirmNonceStore,
  type ConfirmBinding,
  type ConfirmNonceMeta,
} from "./confirmNonce";
import { LinkCodeStore } from "./linkCodes";
import { OperatorDisabledError } from "./authorityOps";
import { persistCardMessage } from "./syndicationCard";
import { formatExpiryMinuteUtc } from "../core/pythCreateSpec";
import {
  resolveSocialMarket as defaultResolveSocialMarket,
  type ResolveSocialMarketResult,
} from "./authorityOps";
import {
  JupPredictError,
  assertBuyGuards,
  isBisonfiProviderOrId,
  type JupPredictBotPort,
  type JupPredictEvent,
  type JupPredictMarket,
  type JupPredictPosition,
} from "../core/jupPredict";
import {
  PredictTokenStore,
  encodePredictCallback,
  parsePredictCallback,
  type PredictTokenEntry,
} from "./predictTokens";
import {
  renderEventList,
  renderMarketCard,
  renderMarketList,
  renderPortfolioBlock,
  renderTicket,
  type PredictEventListItem,
  type PredictMarketListItem,
  type PredictPortfolioLineView,
} from "./predictUi";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface TelegramLogger {
  trace?: (...args: unknown[]) => void;
  debug?: (...args: unknown[]) => void;
  info?: (...args: unknown[]) => void;
  warn?: (...args: unknown[]) => void;
  error?: (...args: unknown[]) => void;
  fatal?: (...args: unknown[]) => void;
}

export interface MarketLookup {
  readonly marketPda: string;
  readonly shortCode: string;
  readonly question: string;
  readonly poolUsdcE6: bigint;
  readonly status: string;
  readonly volumeUsdcE6?: bigint;
  readonly uniqueTraders?: number;
  readonly expiryTs?: bigint;
  readonly winningSide?: "YES" | "NO" | null;
  readonly resolver?: CardResolver;
  readonly chatCount?: number;
  readonly resolutionProofUrl?: string | null;
}

export interface TelegramWagerRequest {
  readonly userId: string;
  readonly marketPda: string | undefined;
  readonly side: "YES" | "NO";
  readonly asset: "USDC" | "SOL";
  readonly amountRaw: bigint;
  readonly sourceChatId?: string;
}

/** Injected `/resolve` request (index.ts binds db/config/connection). */
export interface TelegramResolveRequest {
  readonly platformUserId: string;
  readonly shortCode: string;
  readonly winningSide: "YES" | "NO";
  readonly operatorIds: readonly string[];
}

export interface TelegramBotDeps {
  readonly mode?: "webhook" | "polling";
  readonly db?: Database;
  readonly logger?: TelegramLogger;
  readonly now?: () => number;
  readonly scheduleDelete?: (fn: () => void, delayMs: number) => void;
  readonly provisionWallet?: (params: unknown) => Promise<unknown>;
  readonly loadKeyExport?: () => Promise<{ text: string }>;
  readonly authorityOps?: {
    createMarket: (params: unknown) => Promise<unknown>;
  };
  /** Optional live RPC connection for the standalone `/resolve` fallback. */
  readonly connection?: Connection;
  /** Optional pm-AMM client for the standalone `/resolve` fallback. */
  readonly pmammClient?: PmAmmClient;
  readonly loadMarketByCode?: (shortCode: string) => Promise<MarketLookup | null>;
  readonly executeWager?: (
    request: TelegramWagerRequest,
  ) => Promise<{ ok: boolean; message?: string; signature?: string | null }>;
  /** Shared SOCIAL `/resolve` implementation (index-wired or default). */
  readonly resolveSocialMarket?: (
    request: TelegramResolveRequest,
  ) => Promise<ResolveSocialMarketResult>;
  /** Explicit live-trading flag (index passes `config.liveTradingEnabled`). */
  readonly liveTradingEnabled?: boolean;
  /** Optional live-trading predicate (takes precedence over the boolean). */
  readonly isLiveTradingEnabled?: () => boolean;
  /** WS-backed market freshness (connected + heartbeat + synced). */
  readonly isMarketFresh?: (marketPda: string) => boolean;
  /** On-demand on-chain refresh into `poolCache` when the cache is stale. */
  readonly refreshMarketState?: (
    marketPda: string,
  ) => Promise<PoolState | null>;
  /**
   * Phase 11: one-shot hydrate + subscribe a freshly created market so its live
   * card is correct immediately and WS-live without a restart (index-wired to
   * `HeliusMarketListener.subscribeMarket`).
   */
  readonly hydrateMarket?: (marketPda: string) => Promise<PoolState | null>;
  /** Estimate missing outcome ATAs + dynamic USDC rent reimbursement for quotes. */
  readonly estimateAtaSetup?: (
    userId: string,
    marketPda: string,
  ) => Promise<{ missingAtaCount: number; rentReimbUsdcE6: bigint }>;
  readonly nonceStore?: ConfirmNonceStore;
  /** Shared Telegram→Discord link-code store (index passes one shared instance). */
  readonly linkCodes?: LinkCodeStore;
  /** Explicit operator allowlist for /wager (in addition to ADMIN_TG_CHAT_ID). */
  readonly operatorUserIds?: Array<string | number | bigint>;
  /** Live SOL/USD (micro-USD) used to convert USDC↔SOL quote previews. */
  readonly getSolUsdE6?: () => Promise<bigint> | bigint;
  /** Flag-gated USDC/SOL self-withdrawal executor (wired in index.ts). */
  readonly executeWithdrawal?: (request: {
    userId: string;
    asset: "USDC" | "SOL";
    amountRaw: bigint;
    destination: string;
    idempotencyKey?: string;
  }) => Promise<{
    executed: boolean;
    signature?: string | null;
    reason?: string;
  }>;
  /** Flag-gated Tier 1 Co-Host liquidity deposit (wired in index.ts). */
  readonly depositLiquidity?: (request: {
    userId: string;
    marketPda: string;
    shortCode: string;
    chatId: string;
    amountUsdcE6: bigint;
    idempotencyKey?: string;
  }) => Promise<{
    executed: boolean;
    signature?: string | null;
    reason?: string;
    /** Phase 14 — `false` when the on-chain deposit landed but the ledger row did not. */
    ledgerPersisted?: boolean;
  }>;
  /** Read-only live USDC + SOL balances for the delete warning (index-wired). */
  readonly loadWalletBalances?: (walletPubkey: string) => Promise<{
    usdcE6: bigint;
    lamports: bigint;
  }>;
  /** Safe delete/unbind executor (index-wired to `deleteOrUnbindUserWallet`). */
  readonly deleteWallet?: (request: {
    platformUserId: string;
    expectedWalletPubkey: string;
    unbindIdentity?: boolean;
  }) => Promise<DeleteOrUnbindWalletResult>;
  /** Immediate group-card refresh via the broadcaster adapter (index-wired). */
  readonly refreshCardNow?: (request: {
    marketPda: string;
    chatId: string;
    messageId: number;
    rendered: { text: string; buttons: CardButton[][] };
  }) => Promise<unknown>;
  /**
   * Injected Jupiter Prediction service (Phase 8). Receives no key material.
   * Present only when `JUP_PREDICT_ENABLED=true`.
   */
  readonly prediction?: JupPredictBotPort;
  /**
   * Phase 9: shared DM claim service. Server derives the user from
   * `ctx.from.id`; the callback never carries a user id.
   */
  readonly claimWinnings?: ClaimWinningsFn;
  /**
   * Phase 13: shared DM LP-withdraw service (same autoClaim deps as claims).
   * The user is derived from `ctx.from.id`; the callback never carries a user id.
   */
  readonly withdrawLiquidity?: (request: {
    userId: string;
    marketPda?: string;
    shortCode: string;
    source: "manual";
  }) => Promise<WithdrawLpResult>;
}

export interface TelegramBotHandle {
  readonly bot: Bot;
  readonly nonceStore: ConfirmNonceStore;
  /**
   * Idempotent, retryable command registration. Safe to call repeatedly; a
   * failed attempt leaves the bot unregistered so a later call retries.
   */
  readonly registerCommands: () => Promise<void>;
  /**
   * Boot-time command registration with a bounded wait. Never throws and never
   * hangs startup on a Telegram API outage.
   */
  readonly start: () => Promise<void>;
}

// ---------------------------------------------------------------------------
// Ephemeral availability + safe logging
// ---------------------------------------------------------------------------

/** True for Telegram 400s that mean ephemeral delivery is unsupported/too old. */
export function isEphemeralUnavailable(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as {
    error_code?: number;
    status?: number;
    description?: string;
    message?: string;
  };
  const code = candidate.error_code ?? candidate.status;
  if (code !== 400) return false;
  const description = `${candidate.description ?? ""} ${
    candidate.message ?? ""
  }`.toLowerCase();
  if (!/(ephemeral|too old)/.test(description)) return false;
  return /(not supported|not allowed|too old|can't be sent|cannot be sent|is too old)/.test(
    description,
  );
}

/**
 * True ONLY for a PERMANENT ephemeral rejection ("not supported" / "not
 * allowed"). A 15-second-window "too old" rejection is transient and must never
 * trip the process-wide breaker.
 */
export function isEphemeralPermanentlyUnsupported(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as {
    error_code?: number;
    status?: number;
    description?: string;
    message?: string;
  };
  const code = candidate.error_code ?? candidate.status;
  if (code !== 400) return false;
  const description = `${candidate.description ?? ""} ${
    candidate.message ?? ""
  }`.toLowerCase();
  if (/too old/.test(description)) return false;
  if (!/ephemeral/.test(description)) return false;
  return /(not supported|not allowed)/.test(description);
}

function sanitizeDescription(value: string): string {
  return value
    .slice(0, 160)
    .replace(/https?:\/\/\S+/g, "[url]")
    .replace(/[A-Za-z0-9+/=_-]{20,}/g, "[redacted]");
}

function describeTelegramError(error: unknown): Record<string, unknown> {
  const candidate = error as {
    name?: string;
    error_code?: number;
    status?: number;
    method?: string;
    description?: string;
    ctx?: { update?: { update_id?: number } };
  };
  return {
    update_id: candidate?.ctx?.update?.update_id,
    name:
      error instanceof Error
        ? error.name
        : typeof candidate?.name === "string"
          ? candidate.name
          : typeof error,
    error_code: candidate?.error_code ?? candidate?.status,
    method: candidate?.method,
    description: sanitizeDescription(String(candidate?.description ?? "")),
  };
}

// ---------------------------------------------------------------------------
// Small DB capability guards (tests inject `{}` / partial fakes)
// ---------------------------------------------------------------------------

function hasSelect(db: unknown): db is Database {
  return typeof (db as { select?: unknown } | undefined)?.select === "function";
}

function hasUpdate(db: unknown): db is Database {
  return typeof (db as { update?: unknown } | undefined)?.update === "function";
}

function hasInsert(db: unknown): db is Database {
  return typeof (db as { insert?: unknown } | undefined)?.insert === "function";
}

// ---------------------------------------------------------------------------
// Bot factory
// ---------------------------------------------------------------------------

const PREDICT_DISMISS_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

/** 8-char base62 nonce → `x:ped:<nonce>` is 14 UTF-8 bytes (≤64). */
function predictDismissNonce(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  let nonce = "";
  for (let i = 0; i < bytes.length; i++) {
    nonce +=
      PREDICT_DISMISS_ALPHABET[bytes[i]! % PREDICT_DISMISS_ALPHABET.length];
  }
  return nonce;
}

export function createTelegramBot(
  config: AppConfig,
  deps: TelegramBotDeps = {},
): TelegramBotHandle {
  const token = config.TG_BOT_TOKEN;
  if (!token) {
    throw new Error("TG_BOT_TOKEN is required to create the Telegram bot");
  }

  const bot = new Bot(token);
  const now = deps.now ?? Date.now;
  const nonceStore = deps.nonceStore ?? new ConfirmNonceStore();
  const linkCodes = deps.linkCodes ?? new LinkCodeStore();
  const logger = deps.logger;
  const predictEnabled =
    config.JUP_PREDICT_ENABLED === true && deps.prediction !== undefined;
  const predictTokens = new PredictTokenStore({ now });

  let ephemeralUnsupportedStreak = 0;
  let ephemeralBreakerTripped = false;

  /** Import intent with a 5-minute TTL (userId -> armedAtMs). */
  const IMPORT_PROMPT_TTL_MS = 300_000;
  const pendingImport = new Map<number, number>();

  /**
   * Phase 14 — Co-Host custom-amount prompt (userId -> pending intent).
   * Mutually exclusive with `pendingImport`: a numeric reply here is consumed
   * as a USDC amount and can never be parsed as key material.
   */
  const COHOST_AMOUNT_TTL_MS = 300_000;
  interface PendingCohostAmount {
    readonly shortCode: string;
    readonly originChatId: string;
    readonly armedAtMs: number;
  }
  const pendingCohostAmount = new Map<number, PendingCohostAmount>();

  function armImportPrompt(userId: number): void {
    pendingCohostAmount.delete(userId);
    pendingImport.set(userId, now());
  }
  function clearImportPrompt(userId?: number): void {
    if (userId == null) pendingImport.clear();
    else pendingImport.delete(userId);
  }
  function isImportPromptArmed(userId: number): boolean {
    const armedAt = pendingImport.get(userId);
    if (armedAt === undefined) return false;
    if (now() - armedAt > IMPORT_PROMPT_TTL_MS) {
      pendingImport.delete(userId);
      return false;
    }
    return true;
  }

  // ---- delivery helpers ---------------------------------------------------

  function mapInlineButton(button: CardButton): InlineKeyboardButton {
    const common = {
      text: button.text,
      ...(button.style !== undefined ? { style: button.style } : {}),
    };
    if (button.copyText !== undefined) {
      return { ...common, copy_text: { text: button.copyText.text } };
    }
    if (button.callbackData !== undefined) {
      return { ...common, callback_data: button.callbackData };
    }
    throw new Error("card button requires callbackData or copyText");
  }

  const toInlineKeyboard = (buttons: CardButton[][]): InlineKeyboardMarkup => ({
    inline_keyboard: buttons.map((row) => row.map(mapInlineButton)),
  });

  type ReplyButton = KeyboardButton;
  function replyKeyboard(
    rows: ReplyButton[][],
    extra: { placeholder?: string; persistent?: boolean } = {},
  ): ReplyKeyboardMarkup {
    return {
      keyboard: rows,
      resize_keyboard: true,
      is_persistent: extra.persistent ?? true,
      ...(extra.placeholder !== undefined
        ? { input_field_placeholder: extra.placeholder }
        : {}),
    };
  }

  async function sendDm(
    ctx: Context,
    text: string,
    options?: { parseMode?: "HTML"; buttons?: CardButton[][] },
  ): Promise<void> {
    const userId = ctx.from?.id;
    if (userId == null) return;
    const parseMode = options?.parseMode;
    const buttons = options?.buttons;
    try {
      if (
        parseMode === undefined &&
        (buttons === undefined || buttons.length === 0)
      ) {
        // Plain-text path: byte-identical to the original 2-arg call.
        await ctx.api.sendMessage(userId, text);
      } else {
        await ctx.api.sendMessage(userId, text, {
          ...(parseMode !== undefined ? { parse_mode: parseMode } : {}),
          ...(buttons !== undefined && buttons.length > 0
            ? { reply_markup: toInlineKeyboard(buttons) }
            : {}),
        });
      }
    } catch {
      // DM delivery is best-effort; never fall back to the public chat.
    }
  }

  async function answerQuiet(ctx: Context): Promise<void> {
    try {
      await ctx.answerCallbackQuery();
    } catch {
      // Already answered / expired.
    }
  }

  async function showAlert(ctx: Context, text: string): Promise<void> {
    try {
      await ctx.answerCallbackQuery({ text, show_alert: true });
    } catch {
      await sendDm(ctx, text);
    }
  }

  async function sendEphemeral(
    ctx: Context,
    text: string,
    buttons?: CardButton[][],
  ): Promise<{ ephemeralMessageId?: number } | null> {
    const callback = ctx.callbackQuery;
    const chatId = ctx.chat?.id;
    if (!callback || chatId == null) return null;
    if (ctx.chat?.type === "private") {
      // Private chats reject ephemeral_message_parameters. Send a normal
      // HTML message with the inline keyboard instead, and never consult or
      // mutate the group-only breaker/streak.
      try {
        await ctx.api.sendMessage(chatId, text, {
          parse_mode: "HTML",
          ...(buttons && buttons.length > 0
            ? { reply_markup: toInlineKeyboard(buttons) }
            : {}),
        });
      } catch {
        // Best-effort; never fall back to the public chat.
      }
      await ctx.answerCallbackQuery().catch(() => {});
      return null;
    }
    if (ephemeralBreakerTripped) {
      // Process-wide breaker: never attempt ephemeral sends again this session.
      await showAlert(ctx, text);
      await sendDm(ctx, text, { parseMode: "HTML", buttons });
      return null;
    }
    try {
      const message = await ctx.api.sendMessage(chatId, text, {
        parse_mode: "HTML",
        ...(buttons ? { reply_markup: toInlineKeyboard(buttons) } : {}),
        ephemeral_message_parameters: {
          receiver_user_id: callback.from.id,
          callback_query_id: callback.id,
          replace_callback_query_message: false,
        },
      });
      ephemeralUnsupportedStreak = 0;
      const ephemeralMessageId = (
        message as { ephemeral_message_id?: number }
      ).ephemeral_message_id;
      return {
        ephemeralMessageId:
          typeof ephemeralMessageId === "number"
            ? ephemeralMessageId
            : undefined,
      };
    } catch (error) {
      if (isEphemeralUnavailable(error)) {
        ephemeralUnsupportedStreak += 1;
        if (ephemeralUnsupportedStreak >= 2) {
          ephemeralBreakerTripped = true;
          logger?.warn?.("telegram: ephemeral breaker tripped");
        }
      }
      // ZERO-LEAK fallback: answerCallbackQuery(show_alert) or private DM only.
      await showAlert(ctx, text);
      await sendDm(ctx, text, { parseMode: "HTML", buttons });
      return null;
    }
  }

  async function deleteEphemeral(
    ctx: Context,
    meta: ConfirmNonceMeta,
  ): Promise<void> {
    if (
      typeof meta.ephemeralMessageId !== "number" ||
      typeof meta.receiverUserId !== "number" ||
      meta.chatId == null
    ) {
      return;
    }
    try {
      await ctx.api.deleteEphemeralMessage(
        meta.chatId,
        meta.receiverUserId,
        meta.ephemeralMessageId,
      );
    } catch {
      // Deletion is best-effort; the message also expires server-side.
    }
  }

  function scheduleDelete(
    fn: () => void,
    delayMs: number,
  ): void {
    if (deps.scheduleDelete) {
      deps.scheduleDelete(fn, delayMs);
      return;
    }
    const timer = setTimeout(fn, delayMs);
    (timer as { unref?: () => void }).unref?.();
  }

  // ---- group `/predict` ephemeral dismiss store (Phase 11) ----------------
  //
  // The dismiss button is `x:ped:<nonce>` (6 + 8 = 14 UTF-8 bytes, well under
  // the 64-byte callback-data limit). Entries are receiver-bound and expire
  // after ~5 minutes; capacity is bounded so a long-lived process cannot leak.
  const PREDICT_EPHEMERAL_TTL_MS = 300_000;
  const PREDICT_EPHEMERAL_CAPACITY = 1_000;
  interface PredictEphemeralEntry {
    readonly chatId: number | string;
    readonly receiverUserId: number;
    readonly ephemeralMessageId?: number;
    /** Public-fallback message id (only for `kind:"public"`). */
    readonly messageId?: number;
    readonly kind: "ephemeral" | "public";
    readonly expiresAtMs: number;
  }
  const predictEphemerals = new Map<string, PredictEphemeralEntry>();

  function issuePredictEphemeralNonce(): string {
    if (predictEphemerals.size >= PREDICT_EPHEMERAL_CAPACITY) {
      // Evict the oldest insertion (Map preserves insertion order).
      const oldest = predictEphemerals.keys().next();
      if (!oldest.done) predictEphemerals.delete(oldest.value);
    }
    return predictDismissNonce();
  }

  /** Sensible ceiling for a self-service per-transaction USDC cap ($1,000). */
  const MAX_TX_CAP_USDC_E6 = 1_000_000_000n;

  function parseUsdcAmount(raw: string): bigint | null {
    return parseMinorUnits(raw, 6);
  }

  /** Strict decimal → integer minor units (no float math). */
  function parseMinorUnits(raw: string, decimals: number): bigint | null {
    const cleaned = raw.replace(/[$,\s]/g, "");
    const match = /^(\d+)(?:\.(\d+))?$/.exec(cleaned);
    if (!match) return null;
    const fraction = match[2] ?? "";
    if (fraction.length > decimals) return null;
    const scale = 10n ** BigInt(decimals);
    const frac = BigInt(fraction.padEnd(decimals, "0") || "0");
    const value = BigInt(match[1] ?? "0") * scale + frac;
    return value > 0n ? value : null;
  }

  function formatMinorUnits(
    asset: "USDC" | "SOL",
    amount: bigint,
  ): string {
    const decimals = asset === "USDC" ? 6 : 9;
    const scale = 10n ** BigInt(decimals);
    const whole = amount / scale;
    const fraction = (amount % scale)
      .toString()
      .padStart(decimals, "0")
      .replace(/0+$/, "");
    return fraction.length > 0 ? `${whole}.${fraction}` : `${whole}`;
  }

  async function resolveSolUsdE6(): Promise<bigint | null> {
    if (!deps.getSolUsdE6) return null;
    try {
      const value = await deps.getSolUsdE6();
      return typeof value === "bigint" && value > 0n ? value : null;
    } catch {
      return null;
    }
  }

  async function convertAmount(
    amount: bigint,
    from: "USDC" | "SOL",
    to: "USDC" | "SOL",
    extraUsdcE6 = 0n,
  ): Promise<bigint> {
    if (from === to) return amount;
    const solUsdE6 = await resolveSolUsdE6();
    return convertAmountPure({
      amount,
      from,
      to,
      solUsdE6,
      extraUsdcE6,
      devSafetyCaps: config.devSafetyCaps,
    });
  }

  function toCardModel(
    market: MarketLookup,
    chatCount = market.chatCount ?? 0,
    cohostCount = 0,
  ): MarketCardModel {
    const state = getPoolState(market.marketPda);
    return {
      shortCode: market.shortCode,
      question: market.question,
      status: market.status as MarketCardModel["status"],
      yesPriceBps: state ? priceBpsFromPoolState(state) : 5_000,
      poolUsdcE6: market.poolUsdcE6,
      volumeUsdcE6: market.volumeUsdcE6 ?? 0n,
      uniqueTraders: market.uniqueTraders ?? 0,
      chatCount,
      cohostCount,
      expiryTs: market.expiryTs ?? BigInt(Math.floor(now() / 1000)),
      resolver: market.resolver ?? { kind: "AUTO" },
      devSafetyCaps: config.devSafetyCaps,
      presetAsset: "USDC",
      asset: "USDC",
      winningSide: market.winningSide ?? null,
      resolutionProofUrl: market.resolutionProofUrl ?? null,
    };
  }

  /**
   * Phase 14 — one aggregate for the market's distinct active Co-Hosts
   * (`Co-hosts: N`). Repeat deposits by one user count once.
   */
  async function countActiveCohostsFor(marketPda: string): Promise<number> {
    if (!hasSelect(deps.db)) return 0;
    try {
      const rows = await deps.db
        .select({
          count: sql<number>`count(distinct ${lpPositions.userId})::int`,
        })
        .from(lpPositions)
        .where(
          and(
            eq(lpPositions.marketPda, marketPda),
            eq(lpPositions.withdrawn, false),
          ),
        );
      return Number(rows[0]?.count ?? 0);
    } catch {
      return 0;
    }
  }

  /** Phase 14 — mark every syndication of a market dirty after a deposit. */
  async function markMarketSyndicationsDirty(marketPda: string): Promise<void> {
    if (!hasUpdate(deps.db)) return;
    try {
      await deps.db
        .update(groupSyndications)
        .set({ isDirty: true, lastActivityAt: new Date() })
        .where(eq(groupSyndications.marketPda, marketPda));
    } catch {
      // Best-effort: the broadcaster also has the direct ledger aggregate.
    }
  }

  async function countSyndications(marketPda: string): Promise<number> {
    if (!hasSelect(deps.db)) return 0;
    try {
      const rows = await deps.db
        .select({ count: sql<number>`count(*)::int` })
        .from(groupSyndications)
        .where(eq(groupSyndications.marketPda, marketPda));
      return rows[0]?.count ?? 0;
    } catch {
      return 0;
    }
  }

  /** Build a fresh group card model (creator/co-host/mirrors) for a chat. */
  async function buildCardModelForChat(
    market: MarketLookup,
    chatId?: number | string,
  ): Promise<MarketCardModel> {
    let creatorName: string | null = "Wagenn";
    let cohostName: string | null = null;
    let isCohosted = false;
    let mirrors = market.chatCount ?? 0;

    if (hasSelect(deps.db)) {
      try {
        const creatorRows = await deps.db
          .select({ username: users.username, tgId: users.tgId })
          .from(markets)
          .innerJoin(users, eq(markets.creatorUserId, users.id))
          .where(eq(markets.marketPda, market.marketPda))
          .limit(1);
        creatorName = resolveCreatorName({
          username: creatorRows[0]?.username ?? null,
          tgId: creatorRows[0]?.tgId ?? null,
        });

        const countRows = await deps.db
          .select({ count: sql<number>`count(*)::int` })
          .from(groupSyndications)
          .where(eq(groupSyndications.marketPda, market.marketPda));
        mirrors = countRows[0]?.count ?? mirrors;

        if (chatId != null) {
          const synRows = await deps.db
            .select({
              joinTier: groupSyndications.joinTier,
              adminUserId: groupSyndications.adminUserId,
            })
            .from(groupSyndications)
            .where(
              and(
                eq(groupSyndications.marketPda, market.marketPda),
                eq(groupSyndications.platform, "TELEGRAM"),
                eq(groupSyndications.chatId, String(chatId)),
              ),
            )
            .limit(1);
          const syndication = synRows[0];
          isCohosted =
            syndication?.joinTier === "CO_HOST" ||
            (syndication?.joinTier === "ORIGIN" &&
              syndication?.adminUserId != null);
          if (isCohosted && syndication?.adminUserId) {
            const adminRows = await deps.db
              .select({ username: users.username })
              .from(users)
              .where(eq(users.id, syndication.adminUserId))
              .limit(1);
            cohostName = resolveUsernameHandle(
              adminRows[0]?.username ?? null,
            );
          }
        }
      } catch {
        // Fall back to defaults / unclaimed.
      }
    }

    const cohostCount = await countActiveCohostsFor(market.marketPda);
    return {
      ...toCardModel(market, mirrors, cohostCount),
      creatorName,
      cohostName,
      isCohosted,
    };
  }

  async function sendCard(
    ctx: Context,
    model: MarketCardModel,
  ): Promise<{ messageId: number; renderedBps: number } | null> {
    const chatId = ctx.chat?.id;
    if (chatId == null) return null;
    const rendered = renderCard(model);
    const message = await ctx.api.sendMessage(chatId, rendered.text, {
      parse_mode: "HTML",
      // Market cards link out to brand/proof pages; suppress the auto preview.
      link_preview_options: { is_disabled: true },
      reply_markup: toInlineKeyboard(rendered.buttons),
    });
    // Best-effort silent pin for syndicated group cards; missing pin rights
    // must never block syndication.
    if (ctx.chat?.type !== "private") {
      try {
        await ctx.api.pinChatMessage(chatId, message.message_id, {
          disable_notification: true,
        });
      } catch {
        logger?.warn?.("telegram: pinChatMessage skipped", { chatId });
      }
    }
    return { messageId: message.message_id, renderedBps: model.yesPriceBps };
  }

  async function buildWagerPreview(
    binding: ConfirmBinding,
    market: MarketLookup | null,
  ): Promise<string> {
    const amountLabel =
      binding.asset === "USDC"
        ? `${(Number(binding.amountRaw) / 1_000_000).toFixed(2)} USDC`
        : `${(Number(binding.amountRaw) / 1_000_000_000).toFixed(2)} SOL`;
    let preview = `${binding.side} ${amountLabel} on ${binding.shortCode}`;
    if (!market) return preview;

    const isFresh = (candidate: PoolState | undefined): boolean =>
      candidate != null &&
      (!isPoolStale(candidate) ||
        deps.isMarketFresh?.(market.marketPda) === true);

    let state = getPoolState(market.marketPda);
    if (!isFresh(state)) {
      // On-demand refresh when the WS cache is stale/missing/zombie.
      try {
        const refreshed = await deps.refreshMarketState?.(market.marketPda);
        if (refreshed) state = refreshed;
      } catch {
        // Fall through to the stale warning below.
      }
    }
    if (!state || !isFresh(state)) {
      return `${preview}\n⚠️ Live price is stale; it will refresh before execution.`;
    }
    let quoteAmount = binding.amountRaw;
    if (binding.asset === "SOL") {
      const solUsdE6 = await resolveSolUsdE6();
      if (solUsdE6 && solUsdE6 > 0n) {
        quoteAmount = (binding.amountRaw * solUsdE6) / 1_000_000_000n;
      }
    }
    let missingAtaCount = 0;
    let rentReimbUsdcE6 = 0n;
    if (deps.estimateAtaSetup) {
      try {
        const est = await deps.estimateAtaSetup(
          binding.userId.toString(),
          market.marketPda,
        );
        missingAtaCount = est.missingAtaCount;
        rentReimbUsdcE6 = est.rentReimbUsdcE6;
      } catch {
        // Best-effort quote disclosure; never block the quote preview.
      }
    }
    if (quoteAmount > 0n) {
      try {
        const quote = quotePool(state, {
          direction: binding.side === "YES" ? "usdcToYes" : "usdcToNo",
          amountInRaw: quoteAmount,
          slippageBps: 200,
          missingAtaCount,
          rentReimbUsdcE6,
          cardYesPriceBps: priceBpsFromPoolState(state),
        });
        preview += `\nEst. fill ${(quote.estFillPriceBps / 100).toFixed(2)}¢ · impact ${quote.priceImpactBps} bps`;
      } catch {
        // Keep the generic preview if the pool cannot be priced.
      }
    }
    if (binding.asset === "USDC" && missingAtaCount > 0 && rentReimbUsdcE6 > 0n) {
      const rentUsd = (Number(rentReimbUsdcE6) / 1_000_000).toFixed(2);
      const totalUsd = (
        Number(binding.amountRaw + rentReimbUsdcE6) / 1_000_000
      ).toFixed(2);
      preview += `\nNew market setup: +$${rentUsd} USDC (${missingAtaCount} ATA${missingAtaCount > 1 ? "s" : ""}) · Total: $${totalUsd} USDC`;
    }
    return preview;
  }

  // ---- market / user lookups ---------------------------------------------

  async function loadMarket(shortCode: string): Promise<MarketLookup | null> {
    if (deps.loadMarketByCode) {
      try {
        return await deps.loadMarketByCode(shortCode);
      } catch {
        return null;
      }
    }
    if (!hasSelect(deps.db)) return null;
    try {
      const rows = await deps.db
        .select()
        .from(markets)
        .where(eq(markets.shortCode, shortCode))
        .limit(1);
      const row = rows[0];
      if (!row) return null;

      // F4: active LP depth. When any lp_positions rows exist, the authoritative
      // depth is SUM(usdc_contributed_e6) over non-withdrawn positions (0 when
      // all LPs have withdrawn); only fall back to markets.pool_usdc_e6 when no
      // LP position rows exist at all.
      let poolUsdcE6 = row.poolUsdcE6;
      try {
        const lpAgg = await deps.db
          .select({
            count: sql<number>`count(*)::int`,
            active: sql<string>`coalesce(sum(${lpPositions.usdcContributedE6}) filter (where ${lpPositions.withdrawn} = false), 0)::text`,
          })
          .from(lpPositions)
          .where(eq(lpPositions.marketPda, row.marketPda));
        const lp = lpAgg[0];
        if ((lp?.count ?? 0) > 0) {
          poolUsdcE6 = BigInt(lp?.active ?? "0");
        }
      } catch {
        // Fall back to the cached market column.
      }

      return {
        marketPda: row.marketPda,
        shortCode: row.shortCode,
        question: row.question,
        poolUsdcE6,
        status: row.status,
        volumeUsdcE6: row.volumeUsdcE6,
        uniqueTraders: row.uniqueTraders,
        expiryTs: row.expiryTs,
        winningSide: row.winningSide ?? null,
        resolver:
          row.marketType === "PRICE_PYTH"
            ? { kind: "AUTO" }
            : { kind: "ADMIN", handle: row.resolverHandle ?? "" },
        resolutionProofUrl: row.resolutionProofUrl ?? null,
      };
    } catch {
      return null;
    }
  }

  async function loadUser(userId: bigint) {
    if (!hasSelect(deps.db)) return null;
    try {
      const identity: PlatformIdentity = {
        platform: "TELEGRAM",
        platformUserId: userId,
      };
      return await getUserByPlatformIdentity(deps.db, identity);
    } catch {
      return null;
    }
  }

  async function markActivity(
    ctx: Context,
    marketPda: string | null,
  ): Promise<void> {
    if (!marketPda || !hasUpdate(deps.db)) return;
    const chatId = ctx.chat?.id;
    if (chatId == null) return;
    try {
      await deps.db
        .update(groupSyndications)
        .set({ isDirty: true, lastActivityAt: new Date() })
        .where(
          and(
            eq(groupSyndications.marketPda, marketPda),
            eq(groupSyndications.platform, "TELEGRAM"),
            eq(groupSyndications.chatId, String(chatId)),
          ),
        );
    } catch {
      // Best-effort: the broadcaster will pick the card up on its next scan.
    }
  }

  async function loadExistingSyndication(
    ctx: Context,
    marketPda: string,
  ): Promise<{
    joinTier: "ORIGIN" | "CO_HOST" | "MIRROR";
    adminFeeUnlocked: boolean;
    lpDepositedUsdcE6: bigint;
    cardMessageId: string | null;
  } | null> {
    if (!hasSelect(deps.db)) return null;
    const chatId = ctx.chat?.id;
    if (chatId == null) return null;
    try {
      const rows = await deps.db
        .select({
          joinTier: groupSyndications.joinTier,
          adminFeeUnlocked: groupSyndications.adminFeeUnlocked,
          lpDepositedUsdcE6: groupSyndications.lpDepositedUsdcE6,
          cardMessageId: groupSyndications.cardMessageId,
        })
        .from(groupSyndications)
        .where(
          and(
            eq(groupSyndications.marketPda, marketPda),
            eq(groupSyndications.platform, "TELEGRAM"),
            eq(groupSyndications.chatId, String(chatId)),
          ),
        )
        .limit(1);
      return rows[0] ?? null;
    } catch {
      return null;
    }
  }

  /** Read the persisted card message id for `(marketPda, TELEGRAM, chatId)`. */
  async function loadSyndicationCardId(
    marketPda: string,
    chatId: string,
  ): Promise<string | null> {
    if (!hasSelect(deps.db)) return null;
    try {
      const rows = await deps.db
        .select({ cardMessageId: groupSyndications.cardMessageId })
        .from(groupSyndications)
        .where(
          and(
            eq(groupSyndications.marketPda, marketPda),
            eq(groupSyndications.platform, "TELEGRAM"),
            eq(groupSyndications.chatId, chatId),
          ),
        )
        .limit(1);
      return rows[0]?.cardMessageId ?? null;
    } catch {
      return null;
    }
  }

  async function upsertSyndication(
    ctx: Context,
    market: MarketLookup,
    options: {
      joinTier?: "ORIGIN" | "CO_HOST" | "MIRROR";
      cardMessageId?: string | null;
      renderedBps?: number | null;
      adminFeeUnlocked?: boolean;
      lpDepositedUsdcE6?: bigint;
      adminUserId?: string | null;
      adminWallet?: string | null;
    } = {},
  ): Promise<void> {
    if (!hasInsert(deps.db)) return;
    const chatId = ctx.chat?.id;
    if (chatId == null) return;
    const joinTier = options.joinTier ?? "MIRROR";
    const cardMessageId = options.cardMessageId ?? null;
    const hasCard = cardMessageId != null;
    const adminFeeUnlocked = options.adminFeeUnlocked ?? false;
    const lpDepositedUsdcE6 = options.lpDepositedUsdcE6 ?? 0n;
    try {
      await deps.db
        .insert(groupSyndications)
        .values({
          marketPda: market.marketPda,
          platform: "TELEGRAM",
          chatId: String(chatId),
          chatTitle:
            ctx.chat?.type === "private"
              ? null
              : ((ctx.chat as { title?: string }).title ?? null),
          joinTier,
          adminFeeUnlocked,
          lpDepositedUsdcE6,
          ...(options.adminUserId !== undefined
            ? { adminUserId: options.adminUserId }
            : {}),
          ...(options.adminWallet !== undefined
            ? { adminWallet: options.adminWallet }
            : {}),
          cardMessageId,
          cardCreatedAt: hasCard ? new Date() : null,
          lastRenderedBps: options.renderedBps ?? null,
          lastEditedAt: hasCard ? new Date() : null,
          isDirty: !hasCard,
        })
        .onConflictDoUpdate({
          target: [
            groupSyndications.marketPda,
            groupSyndications.platform,
            groupSyndications.chatId,
          ],
          set: {
            joinTier,
            adminFeeUnlocked,
            lpDepositedUsdcE6,
            ...(options.adminUserId !== undefined
              ? { adminUserId: options.adminUserId }
              : {}),
            ...(options.adminWallet !== undefined
              ? { adminWallet: options.adminWallet }
              : {}),
            chatTitle:
              ctx.chat?.type === "private"
                ? null
                : ((ctx.chat as { title?: string }).title ?? null),
            lastActivityAt: new Date(),
            ...(hasCard
              ? {
                  cardMessageId,
                  cardCreatedAt: new Date(),
                  lastRenderedBps: options.renderedBps ?? null,
                  lastEditedAt: new Date(),
                  isDirty: false,
                }
              : { isDirty: true }),
          },
        });
    } catch {
      // Duplicate / transient DB errors are non-fatal for the command reply.
    }
  }

  // ---- wallet onboarding --------------------------------------------------

  // ---- Pattern C Hybrid DM UX (reply tray + inline cards) -----------------

  const DELETE_NONCE_TTL_MS = 60_000;
  interface DeleteNonceEntry {
    readonly userId: number;
    readonly walletPubkey: string;
    readonly expiresAtMs: number;
  }
  const deleteNonces = new Map<string, DeleteNonceEntry>();

  function issueDeleteNonce(userId: number, walletPubkey: string): string {
    if (deleteNonces.size >= 1_000) {
      const oldest = deleteNonces.keys().next();
      if (!oldest.done) deleteNonces.delete(oldest.value);
    }
    const nonce = Bun.randomUUIDv7();
    deleteNonces.set(nonce, {
      userId,
      walletPubkey,
      expiresAtMs: now() + DELETE_NONCE_TTL_MS,
    });
    return nonce;
  }

  function consumeDeleteNonce(
    nonce: string,
    userId: number,
    walletPubkey: string,
  ): boolean {
    const entry = deleteNonces.get(nonce);
    if (!entry) return false;
    deleteNonces.delete(nonce);
    if (now() >= entry.expiresAtMs) return false;
    return entry.userId === userId && entry.walletPubkey === walletPubkey;
  }

  // Group ephemeral Portfolio dismiss buttons (`x:ed:<nonce>`).
  const PORTFOLIO_EPHEMERAL_TTL_MS = 300_000;
  interface PortfolioEphemeralEntry {
    readonly chatId: number | string;
    readonly receiverUserId: number;
    readonly ephemeralMessageId: number;
    readonly expiresAtMs: number;
  }
  const portfolioEphemerals = new Map<string, PortfolioEphemeralEntry>();

  function issuePortfolioEphemeralNonce(): string {
    if (portfolioEphemerals.size >= 1_000) {
      const oldest = portfolioEphemerals.keys().next();
      if (!oldest.done) portfolioEphemerals.delete(oldest.value);
    }
    return Bun.randomUUIDv7();
  }

  function escapeTelegramHtml(value: string): string {
    return value
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  }

  // ---- hybrid stake-ticket ephemeral state (Phase 3.5) --------------------
  interface TicketEphemeralEntry {
    readonly chatId: number | string;
    readonly receiverUserId: number;
    readonly ephemeralMessageId: number;
    readonly shortCode: string;
    readonly side: "YES" | "NO";
    /** Per-ticket active quote asset (never writes users.default_asset). */
    readonly asset: "USDC" | "SOL";
    readonly expiresAtMs: number;
  }
  const TICKET_EPHEMERAL_TTL_MS = 300_000;
  const ticketEphemerals = new Map<string, TicketEphemeralEntry>();

  function ticketKey(
    userId: number,
    chatId: number | string,
    code: string,
    side: string,
  ): string {
    return `${userId}:${chatId}:${code}:${side}`;
  }

  function rememberTicket(entry: TicketEphemeralEntry): void {
    if (ticketEphemerals.size >= 2_000) {
      const oldest = ticketEphemerals.keys().next();
      if (!oldest.done) ticketEphemerals.delete(oldest.value);
    }
    ticketEphemerals.set(
      ticketKey(
        entry.receiverUserId,
        entry.chatId,
        entry.shortCode,
        entry.side,
      ),
      entry,
    );
  }

  function takeTicket(
    userId: number,
    chatId: number | string,
    code: string,
    side: string,
  ): TicketEphemeralEntry | null {
    const key = ticketKey(userId, chatId, code, side);
    const entry = ticketEphemerals.get(key);
    if (!entry) return null;
    ticketEphemerals.delete(key);
    if (now() >= entry.expiresAtMs) return null;
    return entry;
  }

  /** Non-destructive lookup (used by the asset toggle so it keeps the entry). */
  function peekTicket(
    userId: number,
    chatId: number | string,
    code: string,
    side: string,
  ): TicketEphemeralEntry | null {
    const key = ticketKey(userId, chatId, code, side);
    const entry = ticketEphemerals.get(key);
    if (!entry) return null;
    if (now() >= entry.expiresAtMs) {
      ticketEphemerals.delete(key);
      return null;
    }
    return entry;
  }

  /**
   * Edit an EPHEMERAL message in place via `editEphemeralMessageText`; returns
   * false so the caller can fall back to delete + resend when the API/context
   * does not permit an in-place edit.
   */
  async function editEphemeralInPlace(
    chatId: number | string,
    receiverUserId: number,
    ephemeralMessageId: number,
    text: string,
    buttons?: CardButton[][],
  ): Promise<boolean> {
    const api = bot.api as unknown as {
      editEphemeralMessageText?: (
        chat: number | string,
        receiver: number,
        messageId: number,
        text: string,
        other?: { parse_mode?: string; reply_markup?: InlineKeyboardMarkup },
      ) => Promise<unknown>;
    };
    if (typeof api.editEphemeralMessageText !== "function") return false;
    try {
      await api.editEphemeralMessageText(
        chatId,
        receiverUserId,
        ephemeralMessageId,
        text,
        {
          parse_mode: "HTML",
          ...(buttons ? { reply_markup: toInlineKeyboard(buttons) } : {}),
        },
      );
      return true;
    } catch {
      return false;
    }
  }

  /** Live Postgres binding check (guarded for `db: {}` unit harnesses). */
  async function resolveBoundWalletPubkey(
    userId: number,
  ): Promise<string | null> {
    if (!hasSelect(deps.db)) return null;
    try {
      const user = await getUserByPlatformIdentity(deps.db, {
        platform: "TELEGRAM",
        platformUserId: userId,
      });
      return user?.walletPubkey ?? null;
    } catch {
      return null;
    }
  }

  async function sendReplyTray(
    ctx: Context,
    text: string,
    keyboard: ReplyKeyboardMarkup,
    parseMode?: "HTML",
  ): Promise<void> {
    const chatId = ctx.chat?.id;
    if (chatId == null) return;
    await ctx.api.sendMessage(chatId, text, {
      reply_markup: keyboard,
      ...(parseMode ? { parse_mode: parseMode } : {}),
    });
  }

  /** Shared `/cap` usage copy (angle brackets HTML-escaped so no tag leaks). */
  const CAP_USAGE_HTML =
    "Set your position limit with /cap\n\nSend /cap &lt;USD&gt; to effect it\nExample: /cap 25";

  /** State 1 — NO_WALLET (2-button persistent tray only). */
  async function sendNoWalletTray(ctx: Context): Promise<void> {
    const keyboard = replyKeyboard([
      [
        { text: "⚡ Generate New", style: "success" },
        { text: "🔑 Import Key", style: "primary" },
      ],
    ]);
    await sendReplyTray(
      ctx,
      "Welcome to wagenn, home for social prediction markets.\n\nTo continue, create a wallet, or import an existing wallet.\n\n<blockquote>Wagenn is in beta. Micro stakes ($10 - $100) are recommended</blockquote>",
      keyboard,
      "HTML",
    );
  }

  /** State 2 — IMPORT_PROMPT (Cancel-only tray + placeholder). */
  async function sendImportPrompt(ctx: Context): Promise<void> {
    const from = ctx.from;
    if (!from) return;
    armImportPrompt(from.id);
    const keyboard = replyKeyboard(
      [[{ text: "← Cancel", style: "danger" }]],
      { placeholder: "Paste Base58 / JSON key or upload .json" },
    );
    await sendReplyTray(
      ctx,
      "Send your Base58 wallet key or upload a .json key file. The message is deleted immediately on receipt.",
      keyboard,
    );
  }

  /** State 3 — WALLET_HOME (persistent 3×2 tray + inline Wallet Address card). */
  async function sendWalletHome(
    ctx: Context,
    walletPubkey: string,
  ): Promise<void> {
    const chatId = ctx.chat?.id;
    if (chatId == null) return;
    const keyboard = replyKeyboard([
      [
        { text: "💼 Wallet", style: "primary" },
        { text: "📊 Portfolio" },
      ],
      [{ text: "⚙️ Cap" }],
      [
        { text: "🔑 Export Key" },
        { text: "🗑 Delete", style: "danger" },
      ],
    ]);
    await sendReplyTray(
      ctx,
      "✅ Your wallet is ready.\nExport your keys anytime to manage your assets in your Solflare or crypto wallet",
      keyboard,
    );

    await ctx.api.sendMessage(
      chatId,
      `Wallet address\n<code>${escapeTelegramHtml(walletPubkey)}</code>\n\n<blockquote>Link your discord with /link for a cross-platform experience</blockquote>`,
      {
        parse_mode: "HTML",
        reply_markup: toInlineKeyboard([
          [
            {
              text: "Copy Address",
              style: "primary",
              copyText: { text: walletPubkey },
            },
          ],
        ]),
      },
    );
  }

  /** State 4 — EXPORT_CONFIRM warning card. */
  async function sendExportWarning(ctx: Context): Promise<void> {
    if (ctx.chat?.type !== "private" || ctx.chat.id == null) {
      await sendDm(ctx, "Open a private chat with me to manage your wallet.");
      return;
    }
    const from = ctx.from;
    if (!from) return;
    const wallet = await resolveBoundWalletPubkey(from.id);
    if (!wallet) {
      await sendNoWalletTray(ctx);
      return;
    }
    await ctx.api.sendMessage(
      ctx.chat.id,
      "⚠️ Caution\nAnyone with your keys can control your assets.\n\n<blockquote>The key is shown once and auto-deleted after 30 seconds. Export your keys in private.</blockquote>",
      {
        parse_mode: "HTML",
        reply_markup: toInlineKeyboard([
          [
            {
              text: "✅ Reveal Key (30s)",
              style: "success",
              callbackData: "x:exp",
            },
            {
              text: "← Cancel",
              style: "danger",
              callbackData: "x:cancel",
            },
          ],
        ]),
      },
    );
  }

  /** State 5 — DELETE_CONFIRM warning card (nonce only; no live balance). */
  async function sendDeleteWarning(ctx: Context): Promise<void> {
    if (ctx.chat?.type !== "private" || ctx.chat.id == null) {
      await sendDm(ctx, "Open a private chat with me to manage your wallet.");
      return;
    }
    const from = ctx.from;
    if (!from) return;
    const wallet = await resolveBoundWalletPubkey(from.id);
    if (!wallet) {
      await sendNoWalletTray(ctx);
      return;
    }

    const nonce = issueDeleteNonce(from.id, wallet);
    await ctx.api.sendMessage(
      ctx.chat.id,
      "Are you sure you want to delete?\nExport your keys first before deleting.\n\n<blockquote>If you delete your wallet without exporting your keys, your assets become inaccessible</blockquote>",
      {
        parse_mode: "HTML",
        reply_markup: toInlineKeyboard([
          [
            {
              text: "🔑 Export First",
              style: "primary",
              callbackData: "x:expc",
            },
            {
              text: "⚠️ Confirm Delete",
              style: "danger",
              callbackData: `x:del:${nonce}`,
            },
          ],
          [
            {
              text: "← Cancel",
              style: "primary",
              callbackData: "x:cancel",
            },
          ],
        ]),
      },
    );
  }

  /** Strip a card's inline buttons (no `editMessageText`). */
  async function stripCardButtons(ctx: Context): Promise<void> {
    const message = ctx.callbackQuery?.message;
    if (!message) return;
    try {
      await ctx.api.editMessageReplyMarkup(
        message.chat.id,
        message.message_id,
        { reply_markup: { inline_keyboard: [] } },
      );
    } catch (error) {
      const description = String(
        (error as { description?: string; message?: string })?.description ??
          (error as { message?: string })?.message ??
          "",
      );
      if (!/message is not modified/i.test(description)) {
        try {
          await ctx.api.deleteMessage(message.chat.id, message.message_id);
        } catch {
          // Best-effort cleanup.
        }
      }
    }
  }

  /**
   * Send the exported key as `<tg-spoiler>KEY</tg-spoiler>` ONLY (no `<code>`)
   * with Copy Key / Dismiss buttons and a 30s auto-delete.
   */
  async function sendSpoileredExportMessage(
    ctx: Context,
    key: string,
  ): Promise<void> {
    if (ctx.chat?.type !== "private" || ctx.chat.id == null) {
      await sendDm(ctx, "Open a private chat with me to export your key.");
      return;
    }
    const sent = await ctx.api.sendMessage(
      ctx.chat.id,
      `<tg-spoiler>${escapeTelegramHtml(key)}</tg-spoiler>\n\n<i>Auto-deletes in 30 seconds. Never share this key.</i>`,
      {
        parse_mode: "HTML",
        reply_markup: toInlineKeyboard([
          [
            {
              text: "Copy Key",
              style: "primary",
              copyText: { text: key },
            },
            {
              text: "Dismiss",
              style: "danger",
              callbackData: "x:delnow",
            },
          ],
        ]),
      },
    );
    scheduleDelete(() => {
      void ctx.api
        .deleteMessage(ctx.chat!.id, sent.message_id)
        .catch(() => undefined);
    }, 30_000);
  }

  /** Reveal the key as a spoilered (non-`<code>`) message with 30s delete. */
  async function revealExportKey(ctx: Context): Promise<void> {
    if (ctx.chat?.type !== "private" || ctx.chat.id == null || !ctx.from) {
      await showAlert(ctx, "Key export is only available in a private chat.");
      return;
    }
    const wallet = await resolveBoundWalletPubkey(ctx.from.id);
    if (!wallet) {
      await showAlert(ctx, "No wallet is linked to this account.");
      return;
    }

    let key: string;
    try {
      if (deps.loadKeyExport) {
        key = (await deps.loadKeyExport()).text;
      } else {
        if (!hasSelect(deps.db)) {
          await showAlert(ctx, "Key export is unavailable right now.");
          return;
        }
        const user = await loadUser(BigInt(ctx.from.id));
        if (!user) {
          await showAlert(ctx, "No wallet is linked to this account.");
          return;
        }
        key = await exportUserSecretKeyBase58(deps.db, config, user.id);
      }
    } catch {
      await showAlert(ctx, "Key export is unavailable right now.");
      return;
    }

    await stripCardButtons(ctx);
    await sendSpoileredExportMessage(ctx, key);
  }

  /** Handle `x:<wallet-lifecycle>` callbacks (export/delete/cancel). */
  async function handleWalletLifecycleCallback(
    ctx: Context,
    data: string,
  ): Promise<void> {
    const from = ctx.from;
    if (!from) return;
    const parts = data.split(":");
    const action = parts[1] ?? "";

    // Group ephemeral Portfolio dismiss (works in groups, not private-only).
    if (action === "ed") {
      const nonce = parts[2] ?? "";
      const entry = portfolioEphemerals.get(nonce);
      if (!entry) {
        await showAlert(ctx, "This portfolio message expired.");
        return;
      }
      portfolioEphemerals.delete(nonce);
      if (entry.receiverUserId !== from.id) {
        await showAlert(ctx, "This portfolio message belongs to another user.");
        return;
      }
      if (now() >= entry.expiresAtMs) {
        await showAlert(ctx, "This portfolio message expired.");
        return;
      }
      try {
        await ctx.api.deleteEphemeralMessage(
          entry.chatId,
          entry.receiverUserId,
          entry.ephemeralMessageId,
        );
      } catch {
        // Already gone / expired server-side.
      }
      return;
    }

    if (ctx.chat?.type !== "private") {
      await showAlert(ctx, "Wallet controls are only available in a private chat.");
      return;
    }

    if (action === "expc") {
      await stripCardButtons(ctx);
      await sendExportWarning(ctx);
      return;
    }
    if (action === "exp") {
      await revealExportKey(ctx);
      return;
    }
    if (action === "cancel") {
      await stripCardButtons(ctx);
      const wallet = await resolveBoundWalletPubkey(from.id);
      if (wallet) await sendWalletHome(ctx, wallet);
      else await sendNoWalletTray(ctx);
      return;
    }
    if (action === "delnow") {
      const message = ctx.callbackQuery?.message;
      if (message) {
        try {
          await ctx.api.deleteMessage(message.chat.id, message.message_id);
        } catch {
          // Already gone.
        }
      }
      await showAlert(ctx, "Deleted.");
      return;
    }
    if (action === "del") {
      const nonce = parts[2] ?? "";
      const wallet = await resolveBoundWalletPubkey(from.id);
      if (!wallet) {
        await stripCardButtons(ctx);
        await sendNoWalletTray(ctx);
        return;
      }
      if (!consumeDeleteNonce(nonce, from.id, wallet)) {
        await showAlert(
          ctx,
          "This delete confirmation expired. Tap 🗑 Delete again.",
        );
        return;
      }
      await stripCardButtons(ctx);
      if (!deps.deleteWallet) {
        await showAlert(ctx, "Wallet deletion is unavailable right now.");
        return;
      }
      try {
        await deps.deleteWallet({
          platformUserId: String(from.id),
          expectedWalletPubkey: wallet,
        });
        clearImportPrompt(from.id);
        await sendNoWalletTray(ctx);
      } catch (error) {
        if (error instanceof WalletDeletionError) {
          if (error.code === "WALLET_HAS_ACTIVE_LP") {
            await showAlert(ctx, error.message);
            return;
          }
          if (error.code === "WALLET_STATE_CHANGED") {
            await showAlert(ctx, error.message);
            const current = await resolveBoundWalletPubkey(from.id);
            if (current) await sendWalletHome(ctx, current);
            else await sendNoWalletTray(ctx);
            return;
          }
          if (error.code === "WALLET_NOT_FOUND") {
            clearImportPrompt(from.id);
            await sendNoWalletTray(ctx);
            return;
          }
        }
        await showAlert(ctx, "Wallet deletion failed. Please try again.");
      }
      return;
    }

    await showAlert(ctx, "This action is no longer available.");
  }

  /** Dispatch persistent reply-tray taps BEFORE key parsing. */
  async function handleDmTrayTap(
    ctx: Context,
    text: string,
  ): Promise<boolean> {
    const from = ctx.from;
    if (!from) return false;
    const userId = from.id;
    const wallet = await resolveBoundWalletPubkey(userId);

    switch (text) {
      case "⚡ Generate New":
        if (wallet) {
          await sendWalletHome(ctx, wallet);
          return true;
        }
        clearImportPrompt(userId);
        await doProvision(ctx, "GENERATE");
        return true;
      case "🔑 Import Key":
        if (wallet) {
          await sendWalletHome(ctx, wallet);
          return true;
        }
        await sendImportPrompt(ctx);
        return true;
      case "← Cancel":
        clearImportPrompt(userId);
        if (wallet) await sendWalletHome(ctx, wallet);
        else await sendNoWalletTray(ctx);
        return true;
      case "💼 Wallet":
        if (!wallet) {
          await sendNoWalletTray(ctx);
          return true;
        }
        await sendWalletHome(ctx, wallet);
        return true;
      case "📊 Portfolio":
        if (!wallet) {
          await sendNoWalletTray(ctx);
          return true;
        }
        await handlePortfolioCommand(ctx);
        return true;
      case "⚙️ Cap":
        if (!wallet) {
          await sendNoWalletTray(ctx);
          return true;
        }
        await sendDm(ctx, CAP_USAGE_HTML, { parseMode: "HTML" });
        return true;
      case "🔑 Export Key":
        if (!wallet) {
          await sendNoWalletTray(ctx);
          return true;
        }
        await sendExportWarning(ctx);
        return true;
      case "🗑 Delete":
        if (!wallet) {
          await sendNoWalletTray(ctx);
          return true;
        }
        await sendDeleteWarning(ctx);
        return true;
      default:
        return false;
    }
  }

  async function doProvision(
    ctx: Context,
    mode: "GENERATE" | "IMPORT",
    payload?: string | Uint8Array,
  ): Promise<void> {
    const from = ctx.from;
    if (!from) return;
    clearImportPrompt(from.id);
    try {
      const params = {
        db: deps.db as unknown,
        config,
        platform: "TELEGRAM" as const,
        platformUserId: BigInt(from.id),
        mode,
        importPayload: payload,
        username: from.username ?? from.first_name ?? null,
        logger,
      };
      let walletPubkey: string | undefined;
      if (deps.provisionWallet) {
        const result = (await deps.provisionWallet(params)) as {
          publicKey?: unknown;
        } | null;
        if (result && typeof result.publicKey === "string") {
          walletPubkey = result.publicKey;
        }
      } else if (deps.db) {
        const result = (await defaultProvisionWallet(params as never)) as {
          publicKey?: string;
        };
        walletPubkey = result?.publicKey;
      } else {
        throw new Error("wallet custody unavailable");
      }

      if (!walletPubkey) {
        const user = await loadUser(BigInt(from.id));
        walletPubkey = user?.walletPubkey ?? undefined;
      }
      if (walletPubkey) {
        await sendWalletHome(ctx, walletPubkey);
      } else {
        await sendDm(
          ctx,
          mode === "GENERATE"
            ? "✅ New wallet created."
            : "✅ Wallet imported successfully.",
        );
      }
    } catch {
      // Never log the payload (or the error, which may echo it).
      await sendDm(
        ctx,
        mode === "GENERATE"
          ? "❌ Wallet creation failed. Please try again later."
          : "❌ Import failed. Please check the key and try again.",
      );
    }
  }

  // ---- DM import (strictly private) --------------------------------------

  async function handleImportText(ctx: Context, text: string): Promise<void> {
    if (ctx.chat?.type !== "private") return;
    const from = ctx.from;
    // M1: only messages sent in the import flow are treated as key material.
    // Ordinary DM messages are never deleted or parsed.
    if (!from || !isImportPromptArmed(from.id)) return;
    clearImportPrompt(from.id);
    // Delete the message IMMEDIATELY on receipt — even if the key is invalid.
    try {
      await ctx.deleteMessage();
    } catch {
      // Already gone.
    }
    await doProvision(ctx, "IMPORT", text);
  }

  async function handleImportDocument(ctx: Context): Promise<void> {
    if (ctx.chat?.type !== "private") return;
    const from = ctx.from;
    // M1: `.json` uploads are only key material inside the import flow.
    if (!from || !isImportPromptArmed(from.id)) return;
    clearImportPrompt(from.id);
    try {
      await ctx.deleteMessage();
    } catch {
      // Already gone.
    }
    const document = ctx.message?.document;
    if (!document) return;
    if (
      typeof document.file_size === "number" &&
      document.file_size > MAX_IMPORT_BYTES
    ) {
      await sendDm(ctx, "❌ That file is too large (maximum 4096 bytes).");
      return;
    }
    if (!config.TG_BOT_TOKEN) {
      await sendDm(ctx, "Import is unavailable right now.");
      return;
    }

    let buffer: Uint8Array | undefined;
    try {
      const file = await ctx.getFile();
      if (!file.file_path) throw new Error("missing file path");
      // The URL embeds the bot token; it is never logged.
      const response = await fetch(
        `https://api.telegram.org/file/bot${config.TG_BOT_TOKEN}/${file.file_path}`,
      );
      if (!response.ok) throw new Error("download failed");
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.length > MAX_IMPORT_BYTES) {
        bytes.fill(0);
        await sendDm(ctx, "❌ That file is too large (maximum 4096 bytes).");
        return;
      }
      buffer = bytes;
      await doProvision(ctx, "IMPORT", buffer);
    } catch {
      await sendDm(
        ctx,
        "❌ Import failed. Please check the file and try again.",
      );
    } finally {
      // Scrub any downloaded key material from memory.
      buffer?.fill(0);
    }
  }

  // ---- callbacks ----------------------------------------------------------

  function confirmKeyboard(
    nonce: string,
    asset: "USDC" | "SOL",
  ): CardButton[][] {
    return [
      [
        {
          text: "✅ Confirm",
          style: "success",
          callbackData: encodeCallbackData({ type: "confirm", nonce }),
        },
        {
          text: "❌ Cancel",
          style: "danger",
          callbackData: encodeCallbackData({ type: "cancel", nonce }),
        },
      ],
      [
        {
          text: asset === "USDC" ? "🔁 Switch to SOL" : "🔁 Switch to USDC",
          style: "primary",
          // `t:<nonce>` quote-asset toggle (22-char nonce fits the codec).
          callbackData: encodeCallbackData({ type: "toggle", shortCode: nonce }),
        },
      ],
    ];
  }

  async function issueConfirmQuote(
    ctx: Context,
    binding: ConfirmBinding,
  ): Promise<void> {
    const from = ctx.from;
    if (!from) return;
    const market = await loadMarket(binding.shortCode);
    await markActivity(ctx, market?.marketPda ?? null);
    const preview = await buildWagerPreview(binding, market);
    const nonce = nonceStore.issue(binding);
    const sent = await sendEphemeral(
      ctx,
      `Confirm wager?\n${preview}`,
      confirmKeyboard(nonce, binding.asset),
    );
    if (sent?.ephemeralMessageId != null) {
      nonceStore.attachMeta(nonce, {
        ephemeralMessageId: sent.ephemeralMessageId,
        receiverUserId: from.id,
        chatId: ctx.chat?.id,
      });
    }
  }

  async function handleBetCallback(
    ctx: Context,
    payload: Extract<CallbackPayload, { type: "bet" }>,
  ): Promise<void> {
    const from = ctx.from;
    if (!from) return;
    const amountRaw = payload.amountUsdcE6 ?? payload.amountLamports;
    if (amountRaw === undefined || amountRaw <= 0n) {
      await showAlert(ctx, "That wager amount is invalid.");
      return;
    }
    // H3: honour the encoded asset, then the user's saved default asset.
    const user = await loadUser(BigInt(from.id));
    const asset = payload.asset ?? resolveUserAsset(user);

    const binding: ConfirmBinding = {
      platform: "TELEGRAM",
      userId: BigInt(from.id),
      shortCode: payload.shortCode,
      side: payload.side,
      asset,
      amountRaw,
      quoteTs: now(),
    };

    // Preset tap inside an ephemeral ticket → edit it in place into the quote.
    const chatId = ctx.chat?.id;
    if (chatId != null) {
      const ticket = takeTicket(
        from.id,
        chatId,
        payload.shortCode,
        payload.side,
      );
      if (ticket) {
        const market = await loadMarket(payload.shortCode);
        await markActivity(ctx, market?.marketPda ?? null);
        const preview = await buildWagerPreview(binding, market);
        const nonce = nonceStore.issue(binding);
        const edited = await editEphemeralInPlace(
          ticket.chatId,
          ticket.receiverUserId,
          ticket.ephemeralMessageId,
          `Confirm wager?\n${escapeTelegramHtml(preview)}`,
          confirmKeyboard(nonce, asset),
        );
        if (edited) {
          nonceStore.attachMeta(nonce, {
            ephemeralMessageId: ticket.ephemeralMessageId,
            receiverUserId: ticket.receiverUserId,
            chatId: ticket.chatId,
          });
          return;
        }
      }
    }

    await issueConfirmQuote(ctx, binding);
  }

  async function handleQuoteAssetToggle(
    ctx: Context,
    nonce: string,
  ): Promise<void> {
    const from = ctx.from;
    if (!from) return;
    const entry = nonceStore.peek(nonce);
    if (
      !entry ||
      entry.binding.platform !== "TELEGRAM" ||
      entry.binding.userId !== BigInt(from.id)
    ) {
      await showAlert(ctx, "This quote expired. Tap the card again.");
      return;
    }
    const previous = entry.binding;
    const nextAsset: "USDC" | "SOL" =
      previous.asset === "USDC" ? "SOL" : "USDC";
    let extraUsdcE6 = 0n;
    if (nextAsset === "SOL" && deps.estimateAtaSetup) {
      try {
        const market = await loadMarket(previous.shortCode);
        if (market) {
          const est = await deps.estimateAtaSetup(
            previous.userId.toString(),
            market.marketPda,
          );
          extraUsdcE6 = est.rentReimbUsdcE6;
        }
      } catch {
        // Best-effort ATA rent inclusion on toggle.
      }
    }
    const nextAmount = await convertAmount(
      previous.amountRaw,
      previous.asset,
      nextAsset,
      extraUsdcE6,
    );
    nonceStore.release(nonce);
    // Replace the old ephemeral quote cleanly.
    await deleteEphemeral(ctx, entry.meta);
    await issueConfirmQuote(ctx, {
      ...previous,
      asset: nextAsset,
      amountRaw: nextAmount,
      quoteTs: now(),
    });
  }

  // ---- Phase 14: ephemeral multi-user Co-Host panel ----------------------

  const COHOST_PRESETS_USDC_E6 = [2_000_000n, 5_000_000n, 10_000_000n] as const;

  function isCohostTerminal(status: string | null | undefined): boolean {
    return status === "LOCKED" || status === "RESOLVED" || status === "REFUNDED";
  }

  function liveTradingOff(): boolean {
    return typeof deps.isLiveTradingEnabled === "function"
      ? !deps.isLiveTradingEnabled()
      : deps.liveTradingEnabled === false;
  }

  function parseBase36BigInt(raw: string): bigint | null {
    if (!/^[0-9a-z]+$/.test(raw)) return null;
    let total = 0n;
    for (const char of raw) {
      const digit = "0123456789abcdefghijklmnopqrstuvwxyz".indexOf(char);
      if (digit < 0) return null;
      total = total * 36n + BigInt(digit);
    }
    return total > 0n ? total : null;
  }

  async function readCohostBalance(
    user: { walletPubkey?: string | null } | null,
  ): Promise<bigint | null> {
    if (!user?.walletPubkey || !deps.loadWalletBalances) return null;
    try {
      const balances = await deps.loadWalletBalances(user.walletPubkey);
      return balances.usdcE6;
    } catch (error) {
      logSafeWarn(logger, "telegram: cohost balance read failed", error);
      return null;
    }
  }

  function cohostReceiptText(params: {
    shortCode: string;
    amountUsdcE6: bigint;
    poolUsdcE6: bigint;
    signature: string;
  }): string {
    return (
      `💧 Co-Hosted ${formatUsdc(params.amountUsdcE6)} into ${params.shortCode}\n` +
      `Pool now ${formatUsdc(params.poolUsdcE6)}\n` +
      `https://solscan.io/tx/${params.signature}`
    );
  }

  /**
   * Phase 14 — public-card `[ 💧 Co-Host ]` (`c:<CODE>`) opens a PRIVATE
   * ephemeral panel to the tapper: current pool, Co-host count, custodial
   * balance, presets filtered by the $2–$10 seed range / user cap / live USDC,
   * a custom-amount entry, and a receiver-bound Dismiss (`x:ped`).
   */
  async function handleCohostCallback(
    ctx: Context,
    shortCode: string,
  ): Promise<void> {
    const market = await loadMarket(shortCode);
    if (market && isCohostTerminal(market.status)) {
      // `sendEphemeral` already answers with an alert (+ DM) on failure.
      await sendEphemeral(
        ctx,
        "This market is closed; Co-Host is unavailable.",
      );
      return;
    }
    const fromId = ctx.from?.id;
    const user = fromId != null ? await loadUser(BigInt(fromId)) : null;
    const balance = await readCohostBalance(user);
    const cohostCount = market
      ? await countActiveCohostsFor(market.marketPda)
      : 0;
    const maxSeed = DEV_SAFETY_CAPS.MAX_SEED_USDC_E6;
    const userCap = user?.maxTxUsdcE6 ?? 0n;
    const hasWallet = Boolean(user?.walletPubkey);
    const presets = hasWallet
      ? COHOST_PRESETS_USDC_E6.filter(
          (amount) =>
            amount >= MIN_POOL_SEED_USDC_E6 &&
            amount <= maxSeed &&
            amount <= userCap &&
            (balance === null || balance >= amount),
        )
      : [];

    const lines = [
      `💧 Co-Host ${shortCode}`,
      market ? `Pool: ${formatUsdc(market.poolUsdcE6)}` : null,
      `Co-hosts: ${cohostCount}`,
      hasWallet
        ? `Your balance: ${balance === null ? "unavailable" : formatUsdc(balance)} USDC`
        : "Open /wallet in DM to create or import a wallet before Co-Hosting.",
      "",
      hasWallet
        ? `Seed a private tranche (${formatUsdc(MIN_POOL_SEED_USDC_E6)}–${formatUsdc(maxSeed)}):`
        : "Then tap Co-Host again.",
    ].filter((line): line is string => line !== null);

    const rows: CardButton[][] = [];
    if (presets.length > 0) {
      rows.push(
        presets.map((amount) => ({
          text: `$${Number(amount) / 1_000_000}`,
          style: "primary" as const,
          callbackData: `x:chp:${shortCode}:${amount.toString(36)}`,
        })),
      );
    }
    if (hasWallet) {
      rows.push([
        {
          text: "✏️ Custom Amount",
          style: "primary",
          callbackData: `x:chc:${shortCode}`,
        },
      ]);
    }
    const nonce = issuePredictEphemeralNonce();
    rows.push([{ text: "✕ Dismiss", callbackData: `x:ped:${nonce}` }]);

    const sent = await sendEphemeral(ctx, lines.join("\n"), rows);
    if (sent && fromId != null && ctx.chat?.id != null) {
      predictEphemerals.set(nonce, {
        chatId: ctx.chat.id,
        receiverUserId: fromId,
        ephemeralMessageId: sent.ephemeralMessageId,
        kind: "ephemeral",
        expiresAtMs: now() + PREDICT_EPHEMERAL_TTL_MS,
      });
      return;
    }
    // Zero-leak fallback: private copy, never a public card edit.
    await sendDm(
      ctx,
      `Use /join ${shortCode} cohost <amount> to Co-Host this market.`,
    );
  }

  /** `x:chp:<CODE>:<usdBase36>` — preset amount tapped in the private panel. */
  async function handleCohostPresetCallback(
    ctx: Context,
    shortCode: string,
    amountBase36: string,
  ): Promise<void> {
    const amountUsdcE6 = parseBase36BigInt(amountBase36);
    const fromId = ctx.from?.id;
    if (amountUsdcE6 === null || fromId == null) {
      await sendDm(ctx, "That Co-Host amount is invalid. Tap the card again.");
      return;
    }
    const chatId = String(ctx.chat?.id ?? fromId);
    await executeCohostDeposit({
      receiverUserId: fromId,
      shortCode,
      originChatId: chatId,
      amountUsdcE6,
      respond: (text) => sendDm(ctx, text),
    });
  }

  /** `x:chc:<CODE>` — open the DM custom-amount prompt (import-isolated). */
  async function handleCohostCustomPrompt(
    ctx: Context,
    shortCode: string,
  ): Promise<void> {
    const market = await loadMarket(shortCode);
    if (market && isCohostTerminal(market.status)) {
      await sendDm(ctx, "This market is closed; Co-Host is unavailable.");
      return;
    }
    const fromId = ctx.from?.id;
    if (fromId == null) return;
    const originChatId = String(ctx.chat?.id ?? fromId);
    // Mutually exclusive with the key-import prompt: numeric text is consumed
    // as a USDC amount and can never fall through to import parsing.
    clearImportPrompt(fromId);
    pendingCohostAmount.set(fromId, {
      shortCode,
      originChatId,
      armedAtMs: now(),
    });
    const prompt =
      `✏️ Co-Host ${shortCode}\n` +
      `Reply with a USDC amount between ${formatUsdc(MIN_POOL_SEED_USDC_E6)} and ` +
      `${formatUsdc(DEV_SAFETY_CAPS.MAX_SEED_USDC_E6)} (for example <code>5</code>).`;
    try {
      await ctx.api.sendMessage(fromId, prompt, { parse_mode: "HTML" });
    } catch {
      // DM unavailable: give the copy-command fallback instead.
      pendingCohostAmount.delete(fromId);
      await showAlert(
        ctx,
        `Couldn't open a DM. Use /join ${shortCode} cohost <amount>.`,
      );
    }
  }

  /**
   * Phase 14 — full pre-flight + deposit + receipt for a Co-Host tranche.
   * Rejections spend no deposit call and perform no DB write.
   */
  async function executeCohostDeposit(params: {
    receiverUserId: number;
    shortCode: string;
    originChatId: string;
    amountUsdcE6: bigint;
    respond: (text: string) => Promise<void>;
  }): Promise<void> {
    if (liveTradingOff()) {
      await params.respond("Live trading is disabled.");
      return;
    }
    const market = await loadMarket(params.shortCode);
    if (!market) {
      await params.respond("Unknown market code.");
      return;
    }
    if (isCohostTerminal(market.status)) {
      await params.respond("This market is closed; Co-Host is unavailable.");
      return;
    }
    const user = await loadUser(BigInt(params.receiverUserId));
    if (
      !user?.id ||
      !user.walletPubkey ||
      !user.encSecretKeyB64 ||
      !user.encIvB64 ||
      !user.encAuthTagB64
    ) {
      await params.respond(
        "Open /wallet in DM to create or import a wallet before Co-Hosting.",
      );
      return;
    }
    if (params.amountUsdcE6 < MIN_POOL_SEED_USDC_E6) {
      await params.respond(
        `Co-Host amount must be at least ${formatUsdc(MIN_POOL_SEED_USDC_E6)}.`,
      );
      return;
    }
    if (params.amountUsdcE6 > DEV_SAFETY_CAPS.MAX_SEED_USDC_E6) {
      await params.respond(
        `Co-Host amount must be at most ${formatUsdc(DEV_SAFETY_CAPS.MAX_SEED_USDC_E6)}.`,
      );
      return;
    }
    if (params.amountUsdcE6 > user.maxTxUsdcE6) {
      await params.respond(
        `That exceeds your per-transaction cap (${formatUsdc(user.maxTxUsdcE6)}).`,
      );
      return;
    }
    const balance = await readCohostBalance(user);
    if (balance !== null && balance < params.amountUsdcE6) {
      await params.respond(
        `Insufficient USDC\nYou have ${formatUsdc(balance)}, for this action you need ${formatUsdc(params.amountUsdcE6)}.`,
      );
      return;
    }
    const deposit = deps.depositLiquidity;
    if (!deposit) {
      await params.respond("Co-Host deposits are unavailable in this build.");
      return;
    }

    let result: {
      executed: boolean;
      signature?: string | null;
      reason?: string;
      ledgerPersisted?: boolean;
    };
    try {
      result = await deposit({
        userId: user.id,
        marketPda: market.marketPda,
        shortCode: market.shortCode,
        chatId: params.originChatId,
        amountUsdcE6: params.amountUsdcE6,
        idempotencyKey: `cohost:${params.receiverUserId}:${Bun.randomUUIDv7()}`,
      });
    } catch (error) {
      logSafeError(logger, "telegram: cohost deposit failed", error, {
        userId: user.id,
        marketPda: market.marketPda,
      });
      result = { executed: false, reason: "deposit failed" };
    }

    if (!result.executed || !result.signature) {
      await params.respond(
        `Co-Host deposit was not executed${result.reason ? ` (${result.reason})` : ""}.`,
      );
      return;
    }

    if (result.ledgerPersisted === false) {
      await params.respond(
        "Deposit confirmed on-chain; ledger reconciliation pending — contact support.",
      );
      return;
    }

    // Success: refresh live state + card, then send a private receipt.
    try {
      await deps.hydrateMarket?.(market.marketPda);
    } catch {
      // Hydration is best-effort.
    }
    try {
      await deps.refreshMarketState?.(market.marketPda);
    } catch {
      // Cached state is acceptable.
    }
    await markMarketSyndicationsDirty(market.marketPda);
    const refreshed = await loadMarket(params.shortCode);
    const poolUsdcE6 =
      refreshed?.poolUsdcE6 ?? market.poolUsdcE6 + params.amountUsdcE6;
    await params.respond(
      cohostReceiptText({
        shortCode: market.shortCode,
        amountUsdcE6: params.amountUsdcE6,
        poolUsdcE6,
        signature: result.signature,
      }),
    );
  }

  /**
   * Message-text handler for the armed Co-Host amount prompt. Returns true when
   * the text was consumed here (valid amount or a clear retry) so it can never
   * be parsed as key material by `handleImportText`.
   */
  async function handleCohostAmountText(
    ctx: Context,
    text: string,
  ): Promise<boolean> {
    const fromId = ctx.from?.id;
    if (fromId == null) return false;
    const pending = pendingCohostAmount.get(fromId);
    if (!pending) return false;
    if (now() - pending.armedAtMs > COHOST_AMOUNT_TTL_MS) {
      pendingCohostAmount.delete(fromId);
      return false;
    }
    const amountUsdcE6 = parseUsdcAmount(text.trim());
    if (amountUsdcE6 === null) {
      await ctx.reply(
        `Enter a USDC amount between ${formatUsdc(MIN_POOL_SEED_USDC_E6)} and ${formatUsdc(DEV_SAFETY_CAPS.MAX_SEED_USDC_E6)} (for example 5).`,
      );
      return true;
    }
    pendingCohostAmount.delete(fromId);
    await executeCohostDeposit({
      receiverUserId: fromId,
      shortCode: pending.shortCode,
      originChatId: pending.originChatId,
      amountUsdcE6,
      respond: async (replyText) => {
        await ctx.reply(replyText);
      },
    });
    return true;
  }

  async function handleConfirmCallback(
    ctx: Context,
    nonce: string,
  ): Promise<void> {
    const from = ctx.from;
    const userId = from ? BigInt(from.id) : -1n;

    // 1) Validate the single-use nonce FIRST — fail fast when expired/foreign.
    const entry = nonceStore.peek(nonce);
    if (
      !entry ||
      entry.binding.platform !== "TELEGRAM" ||
      entry.binding.userId !== userId
    ) {
      await showAlert(ctx, "This confirmation expired. Tap the card again.");
      return;
    }

    // 2) Determine availability BEFORE any "Submitting" toast.
    const executeWager = deps.executeWager;
    const liveDisabled =
      typeof deps.isLiveTradingEnabled === "function"
        ? !deps.isLiveTradingEnabled()
        : deps.liveTradingEnabled === false;
    const unavailableReason =
      executeWager == null
        ? "Trading is not enabled in this build."
        : liveDisabled
          ? "Live trading is disabled."
          : null;

    // 3) Consume atomically + unsend the ephemeral (never blocked by DM errors).
    const meta = entry.meta;
    const binding = entry.binding;
    const consumed = nonceStore.consume(nonce, binding);
    await deleteEphemeral(ctx, meta);
    if (!consumed) {
      await showAlert(ctx, "This confirmation was already used.");
      return;
    }
    if (unavailableReason || executeWager == null) {
      await showAlert(
        ctx,
        unavailableReason ?? "Trading is not enabled in this build.",
      );
      return;
    }

    // 4) Fast non-blocking toast so the 10–15s callback window never expires.
    await ctx
      .answerCallbackQuery({ text: "Submitting wager..." })
      .catch(() => undefined);

    // 5) Preserve group attribution from the ephemeral metadata when needed.
    const sourceChatId = ctx.chat
      ? String(ctx.chat.id)
      : meta.chatId != null
        ? String(meta.chatId)
        : undefined;

    const market = await loadMarket(binding.shortCode);
    // D9: re-validate side/amount/bounds/floor/asset against fresh state before
    // any execution, so a stale ticket can never submit an invalid wager.
    const freshUser = await loadUser(binding.userId);
    if (!freshUser?.id) {
      await showAlert(ctx, "Open /wallet in DM to create a wallet first.");
      return;
    }
    if (!market) {
      await showAlert(ctx, "Market unavailable right now.");
      return;
    }
    if (
      market.status === "RESOLVED" ||
      market.status === "REFUNDED" ||
      market.status === "LOCKED"
    ) {
      await showAlert(ctx, "This market is no longer accepting wagers.");
      return;
    }
    const refloor =
      binding.asset === "USDC"
        ? minWagerFloorUsdcE6(config.devSafetyCaps)
        : config.devSafetyCaps
          ? SAFETY_LIMITS.MIN_WAGER_LAMPORTS
          : 1n;
    if (binding.amountRaw < refloor) {
      await showAlert(ctx, "Wager amount is below the minimum.");
      return;
    }
    if (
      binding.asset === "USDC" &&
      binding.amountRaw > freshUser.maxTxUsdcE6
    ) {
      await showAlert(ctx, "Wager exceeds your per-transaction cap.");
      return;
    }
    let result: { ok: boolean; message?: string; signature?: string | null };
    try {
      // 6) Execute and log a structured, non-PII outcome.
      result = await executeWager({
        userId: binding.userId.toString(),
        marketPda: market?.marketPda,
        side: binding.side,
        asset: binding.asset,
        amountRaw: binding.amountRaw,
        sourceChatId,
      });
    } catch {
      result = { ok: false, message: "Wager failed. Please try again." };
    }
    try {
      logger?.info?.("wager: execution complete", {
        ok: result.ok,
        asset: binding.asset,
        side: binding.side,
        marketPda: market?.marketPda ?? null,
      });
    } catch {
      // Logging must never throw.
    }

    // 7) Final receipt via private DM; DM failures never block cleanup.
    const receipt =
      result.ok && result.signature
        ? `Wager submitted: ${result.signature}`
        : result.message ??
          (result.ok ? "Wager submitted." : "Wager not submitted.");
    try {
      await sendDm(ctx, receipt);
    } catch {
      // Never block cleanup on DM delivery.
    }
  }

  async function handleCancelCallback(
    ctx: Context,
    nonce?: string,
  ): Promise<void> {
    if (nonce) {
      const entry = nonceStore.peek(nonce);
      if (entry) {
        nonceStore.release(nonce);
        // ALWAYS unsend the ephemeral message on cancel.
        await deleteEphemeral(ctx, entry.meta);
      }
    }
    await showAlert(ctx, "Cancelled.");
  }

  async function handleAssetCallback(
    ctx: Context,
    payload: Extract<CallbackPayload, { type: "asset" }>,
  ): Promise<void> {
    const from = ctx.from;
    if (from && hasUpdate(deps.db)) {
      try {
        await deps.db
          .update(users)
          .set({ defaultAsset: payload.asset, updatedAt: new Date() })
          .where(eq(users.tgId, BigInt(from.id)));
      } catch {
        // Non-fatal preference update.
      }
    }
    await showAlert(ctx, `Asset set to ${payload.asset}.`);
  }

  /** Group `📊 Portfolio`: shared formatter, ephemeral to the tapping user. */
  async function handleGroupPortfolioCallback(
    ctx: Context,
    _shortCode: string,
  ): Promise<void> {
    const from = ctx.from;
    if (!from) return;
    const user = await loadUser(BigInt(from.id));
    const data = await loadPortfolioData(user);
    const nonce = issuePortfolioEphemeralNonce();
    const buttons: CardButton[][] = [
      [
        {
          text: "❌ Cancel",
          style: "danger",
          callbackData: `x:ed:${nonce}`,
        },
      ],
    ];
    // `sendEphemeral` enforces the zero-leak fallback (show_alert / private DM).
    const sent = await sendEphemeral(
      ctx,
      formatTelegramGroupPortfolioText(data.input),
      buttons,
    );
    if (
      sent &&
      typeof sent.ephemeralMessageId === "number" &&
      ctx.chat?.id != null
    ) {
      portfolioEphemerals.set(nonce, {
        chatId: ctx.chat.id,
        receiverUserId: from.id,
        ephemeralMessageId: sent.ephemeralMessageId,
        expiresAtMs: now() + PORTFOLIO_EPHEMERAL_TTL_MS,
      });
    }
  }

  const REFRESH_DEBOUNCE_MS = 3_000;
  const refreshCooldown = new Map<string, number>();

  /** Group `🔄 Refresh`: debounced immediate live refresh via the broadcaster. */
  async function handleRefreshCallback(
    ctx: Context,
    shortCode: string,
  ): Promise<void> {
    const chatId = ctx.chat?.id;
    if (chatId == null) return;
    const key = String(chatId);
    const nowMs = now();
    const last = refreshCooldown.get(key) ?? 0;
    if (nowMs - last < REFRESH_DEBOUNCE_MS) {
      await ctx
        .answerCallbackQuery({
          text: "Refresh is cooling down — try again in a moment.",
        })
        .catch(() => undefined);
      return;
    }
    refreshCooldown.set(key, nowMs);
    await ctx
      .answerCallbackQuery({ text: "Refreshing…" })
      .catch(() => undefined);

    const market = await loadMarket(shortCode);
    if (!market) {
      await showAlert(ctx, "Market not found.");
      return;
    }
    try {
      await deps.refreshMarketState?.(market.marketPda);
    } catch {
      // Fall back to the cached state.
    }
    const model = await buildCardModelForChat(market, chatId);
    const rendered = renderCard(model);
    const messageId = ctx.callbackQuery?.message?.message_id;

    if (deps.refreshCardNow && messageId != null) {
      try {
        await deps.refreshCardNow({
          marketPda: market.marketPda,
          chatId: String(chatId),
          messageId,
          rendered,
        });
      } catch (error) {
        const description = String(
          (error as { description?: string; message?: string })?.description ??
            (error as { message?: string })?.message ??
            "",
        );
        if (!/message is not modified/i.test(description)) {
          await showAlert(ctx, "Refresh failed. Please try again.");
        }
      }
      return;
    }

    // No broadcaster adapter (unit harness / degraded mode): queue a dirty flush.
    await markActivity(ctx, market.marketPda);
  }

  // -------------------------------------------------------------------------
  // Jupiter Prediction (Phase 8)
  // -------------------------------------------------------------------------

  function predictDisabledText(): string {
    return "Jupiter Prediction is disabled (JUP_PREDICT_ENABLED=false).";
  }

  function issuePredictToken(
    userId: string,
    action: "event" | "market" | "ticket" | "buy" | "sell" | "claim" | "cancel" | "page",
    payload: Record<string, unknown>,
  ): string {
    return encodePredictCallback(
      predictTokens.issue({ platform: "TELEGRAM", userId, action, payload }),
    );
  }

  async function sendPredictRendered(
    ctx: Context,
    rendered: { text: string; buttons: CardButton[][] },
  ): Promise<void> {
    if (ctx.chat?.type === "private") {
      await ctx.reply(rendered.text, {
        parse_mode: "HTML",
        ...(rendered.buttons.length > 0
          ? { reply_markup: toInlineKeyboard(rendered.buttons) }
          : {}),
      });
      return;
    }
    // Group / supergroup: NEVER post a persistent public prediction result.
    await deliverPredictGroup(ctx, rendered);
  }

  function predictErrorCode(error: unknown): string {
    return error instanceof JupPredictError ? error.code : "UNKNOWN";
  }

  async function replyPredictError(
    ctx: Context,
    error: unknown,
    options: { alreadyAnswered?: boolean } = {},
  ): Promise<void> {
    logger?.warn?.("telegram: prediction failed", {
      code: predictErrorCode(error),
    });
    const message =
      error instanceof JupPredictError
        ? error.message
        : "Prediction request failed. Please try again.";
    if (options.alreadyAnswered === true) {
      // The callback query is already answered; a second answerCallbackQuery is
      // rejected by Telegram. Deliver the error privately instead.
      await sendDm(ctx, message);
      return;
    }
    if (ctx.callbackQuery) await showAlert(ctx, message);
    else await ctx.reply(message);
  }

  function withPredictTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timeout")), ms);
      (timer as { unref?: () => void }).unref?.();
      promise.then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (error) => {
          clearTimeout(timer);
          reject(error);
        },
      );
    });
  }

  function predictionPositionTitle(
    position: JupPredictPosition,
  ): string | undefined {
    const meta = position.marketMetadata ?? position.eventMetadata;
    if (meta && typeof meta === "object") {
      const record = meta as Record<string, unknown>;
      for (const key of ["title", "question", "marketTitle", "name"]) {
        const value = record[key];
        if (typeof value === "string" && value.trim().length > 0) {
          return value;
        }
      }
    }
    return undefined;
  }

  function renderPredictEvents(
    userId: string,
    events: readonly JupPredictEvent[],
    heading?: string,
  ): { text: string; buttons: CardButton[][] } {
    const items: PredictEventListItem[] = events.map((event) => ({
      eventId: event.eventId,
      title: event.title,
      category: event.category,
      volumeUsdE6: event.volumeUsdE6,
      marketCount: event.markets.length,
      callback: issuePredictToken(userId, "event", {
        eventId: event.eventId,
        eventTitle: event.title,
      }),
    }));
    return renderEventList(items, {
      platform: "TELEGRAM",
      ...(heading ? { heading } : {}),
    });
  }

  /**
   * Send `rendered` as an ephemeral message to `ctx.from` in the current chat.
   * Appends a `[ ✕ Dismiss ]` row bound to a receiver-scoped nonce and stores
   * the delivery so the dismiss callback can delete it. Returns the stored
   * entry on success, `null` on failure. A transient 15s-window error never
   * trips the process-wide breaker; only a permanent "not supported"/"not
   * allowed" rejection counts toward it.
   */
  async function sendPredictEphemeral(
    ctx: Context,
    rendered: { text: string; buttons: CardButton[][] },
  ): Promise<PredictEphemeralEntry | null> {
    const chatId = ctx.chat?.id;
    const userId = ctx.from?.id;
    if (chatId == null || userId == null) return null;
    // Process-wide breaker: a permanently unsupported deployment stops trying.
    if (ephemeralBreakerTripped) return null;
    const nonce = issuePredictEphemeralNonce();
    const callback = ctx.callbackQuery;
    const incomingEphemeralId =
      (ctx.message as { ephemeral_message_id?: unknown } | undefined)
        ?.ephemeral_message_id ??
      (
        ctx.callbackQuery?.message as
          | { ephemeral_message_id?: unknown }
          | undefined
      )?.ephemeral_message_id;
    const buttons: CardButton[][] = [
      ...rendered.buttons,
      [{ text: "✕ Dismiss", callbackData: `x:ped:${nonce}` }],
    ];
    try {
      const message = await ctx.api.sendMessage(chatId, rendered.text, {
        parse_mode: "HTML",
        link_preview_options: { is_disabled: true },
        reply_markup: toInlineKeyboard(buttons),
        ephemeral_message_parameters: {
          receiver_user_id: userId,
          ...(callback
            ? {
                callback_query_id: callback.id,
                replace_callback_query_message: false,
              }
            : {}),
        },
        ...(typeof incomingEphemeralId === "number"
          ? {
              reply_parameters: { ephemeral_message_id: incomingEphemeralId },
            }
          : {}),
      });
      ephemeralUnsupportedStreak = 0;
      const eid = (message as { ephemeral_message_id?: number })
        .ephemeral_message_id;
      const entry: PredictEphemeralEntry = {
        chatId,
        receiverUserId: userId,
        ephemeralMessageId: typeof eid === "number" ? eid : undefined,
        kind: "ephemeral",
        expiresAtMs: now() + PREDICT_EPHEMERAL_TTL_MS,
      };
      predictEphemerals.set(nonce, entry);
      return entry;
    } catch (error) {
      if (isEphemeralPermanentlyUnsupported(error)) {
        ephemeralUnsupportedStreak += 1;
        if (ephemeralUnsupportedStreak >= 2) {
          ephemeralBreakerTripped = true;
          logger?.warn?.("telegram: ephemeral breaker tripped");
        }
      }
      logger?.warn?.(
        "telegram: predict ephemeral reply failed",
        JSON.stringify(describeTelegramError(error)),
      );
      return null;
    }
  }

  /** Attempt DM delivery of the rendered result; returns false on failure. */
  async function sendPredictDm(
    ctx: Context,
    rendered: { text: string; buttons: CardButton[][] },
  ): Promise<boolean> {
    const userId = ctx.from?.id;
    if (userId == null) return false;
    try {
      await ctx.api.sendMessage(userId, rendered.text, {
        parse_mode: "HTML",
        ...(rendered.buttons.length > 0
          ? { reply_markup: toInlineKeyboard(rendered.buttons) }
          : {}),
      });
      return true;
    } catch (error) {
      logger?.warn?.(
        "telegram: predict DM delivery failed",
        JSON.stringify(describeTelegramError(error)),
      );
      return false;
    }
  }

  /**
   * Last-resort zero-leak group notice (only when both ephemeral AND DM fail):
   * exactly one public message with a self-destructing Dismiss button. It never
   * contains prediction results.
   */
  async function sendPredictPublicNotice(ctx: Context): Promise<void> {
    const chatId = ctx.chat?.id;
    const userId = ctx.from?.id;
    if (chatId == null) return;
    const nonce = issuePredictEphemeralNonce();
    try {
      const message = await ctx.api.sendMessage(
        chatId,
        "Prediction results are sent in a private message. Open /predict in a DM with me.",
        {
          reply_markup: toInlineKeyboard([
            [{ text: "✕ Dismiss", callbackData: `x:ped:${nonce}` }],
          ]),
        },
      );
      predictEphemerals.set(nonce, {
        chatId,
        receiverUserId: userId ?? 0,
        messageId: message.message_id,
        kind: "public",
        expiresAtMs: now() + PREDICT_EPHEMERAL_TTL_MS,
      });
      const messageId = message.message_id;
      scheduleDelete(() => {
        void ctx.api.deleteMessage(chatId, messageId).catch(() => undefined);
      }, 60_000);
    } catch (error) {
      logger?.warn?.(
        "telegram: predict public notice failed",
        JSON.stringify(describeTelegramError(error)),
      );
    }
  }

  /** Group delivery ladder: ephemeral → DM → one dismissible public notice. */
  async function deliverPredictGroup(
    ctx: Context,
    rendered: { text: string; buttons: CardButton[][] },
  ): Promise<void> {
    const ephemeral = await sendPredictEphemeral(ctx, rendered);
    if (ephemeral) return;
    const dmSent = await sendPredictDm(ctx, rendered);
    if (dmSent) return;
    await sendPredictPublicNotice(ctx);
  }

  /** Log + surface a prediction error without leaking into a group. */
  async function sendPredictCommandError(
    ctx: Context,
    error: unknown,
  ): Promise<void> {
    logger?.warn?.("telegram: prediction failed", {
      code: predictErrorCode(error),
    });
    const message =
      error instanceof JupPredictError
        ? error.message
        : "Prediction request failed. Please try again.";
    if (ctx.chat?.type === "private") {
      await ctx.reply(message);
      return;
    }
    // Zero-leak ladder: ephemeral → DM → dismissible public notice.
    await deliverPredictGroup(ctx, { text: message, buttons: [] });
  }

  async function handlePredictCommand(
    ctx: Context,
    rawArgs?: string,
  ): Promise<void> {
    if (!predictEnabled || !deps.prediction) {
      if (ctx.chat?.type === "private") {
        await ctx.reply(predictDisabledText());
      } else {
        await deliverPredictGroup(ctx, {
          text: predictDisabledText(),
          buttons: [],
        });
      }
      return;
    }
    const from = ctx.from;
    const query = (
      rawArgs ?? (typeof ctx.match === "string" ? ctx.match : "")
    ).trim();
    const userId = from ? String(from.id) : "";

    // Build the rendered result first, then choose the delivery channel.
    let rendered: { text: string; buttons: CardButton[][] };
    try {
      if (query.length > 0) {
        const events = await deps.prediction.searchEvents({
          query,
          limit: 10,
        });
        rendered = renderPredictEvents(
          userId,
          events,
          `🔎 Results for “${query}”`,
        );
      } else {
        const events = await deps.prediction.getTrendingEvents({ limit: 10 });
        rendered = renderPredictEvents(userId, events);
      }
    } catch (error) {
      await sendPredictCommandError(ctx, error);
      return;
    }

    if (ctx.chat?.type === "private") {
      await sendPredictRendered(ctx, rendered);
      return;
    }

    // Group / supergroup: ephemeral first, then DM, then one dismissible notice.
    // Never a persistent public prediction result.
    await deliverPredictGroup(ctx, rendered);
  }

  async function handlePredictEvent(
    ctx: Context,
    entry: PredictTokenEntry,
    userId: string,
  ): Promise<void> {
    if (!deps.prediction) return;
    const eventId = String(entry.binding.payload.eventId ?? "");
    if (!eventId) {
      await showAlert(ctx, "This event is no longer available.");
      return;
    }
    try {
      const event = await deps.prediction.getEvent(eventId, {
        includeMarkets: true,
      });
      const markets: PredictMarketListItem[] = event.markets.map((market) => ({
        marketId: market.marketId,
        title: market.title,
        provider: market.provider,
        status: market.status,
        buyYesPriceUsdE6: market.pricing.buyYesPriceUsdE6,
        callback: issuePredictToken(userId, "market", {
          marketId: market.marketId,
          provider: market.provider,
          eventTitle: event.title,
        }),
      }));
      await sendPredictRendered(
        ctx,
        renderMarketList(markets, {
          platform: "TELEGRAM",
          heading: event.title,
        }),
      );
    } catch (error) {
      await replyPredictError(ctx, error);
    }
  }

  function marketPayload(
    market: JupPredictMarket,
    eventTitle: string | undefined,
  ): Record<string, unknown> {
    return {
      marketId: market.marketId,
      provider: market.provider,
      status: market.status,
      eventTitle: eventTitle ?? "",
      marketTitle: market.title,
    };
  }

  async function handlePredictMarket(
    ctx: Context,
    payload: Record<string, unknown>,
    userId: string,
  ): Promise<void> {
    if (!deps.prediction) return;
    const marketId = String(payload.marketId ?? "");
    if (!marketId) {
      await showAlert(ctx, "This market is no longer available.");
      return;
    }
    try {
      const market = await deps.prediction.getMarket(marketId);
      const eventTitle =
        typeof payload.eventTitle === "string" && payload.eventTitle.length > 0
          ? payload.eventTitle
          : undefined;
      const callbacks: {
        buyYes5?: string;
        buyYes10?: string;
        buyNo5?: string;
        buyNo10?: string;
      } = {};
      if (market.provider !== "kalshi" && market.status === "open") {
        callbacks.buyYes5 = issuePredictToken(userId, "ticket", {
          ...marketPayload(market, eventTitle),
          isYes: true,
          amountUsdcE6: "5000000",
        });
        callbacks.buyYes10 = issuePredictToken(userId, "ticket", {
          ...marketPayload(market, eventTitle),
          isYes: true,
          amountUsdcE6: "10000000",
        });
        callbacks.buyNo5 = issuePredictToken(userId, "ticket", {
          ...marketPayload(market, eventTitle),
          isYes: false,
          amountUsdcE6: "5000000",
        });
        callbacks.buyNo10 = issuePredictToken(userId, "ticket", {
          ...marketPayload(market, eventTitle),
          isYes: false,
          amountUsdcE6: "10000000",
        });
      }
      const view = {
        marketId: market.marketId,
        eventTitle,
        title: market.title,
        provider: market.provider,
        status: market.status,
        buyYesPriceUsdE6: market.pricing.buyYesPriceUsdE6,
        buyNoPriceUsdE6: market.pricing.buyNoPriceUsdE6,
        ...(market.closeTimeSecs != null
          ? { closeTimeSecs: market.closeTimeSecs }
          : {}),
      };
      await sendPredictRendered(
        ctx,
        renderMarketCard(view, callbacks, { platform: "TELEGRAM" }),
      );
    } catch (error) {
      await replyPredictError(ctx, error);
    }
  }

  async function handlePredictTicket(
    ctx: Context,
    entry: PredictTokenEntry,
    userId: string,
  ): Promise<void> {
    if (!deps.prediction) return;
    const payload = entry.binding.payload;
    const marketId = String(payload.marketId ?? "");
    const provider = String(payload.provider ?? "polymarket");
    const isYes = payload.isYes === true;
    const amountUsdcE6 = BigInt(String(payload.amountUsdcE6 ?? "0"));
    const eventTitle =
      typeof payload.eventTitle === "string" && payload.eventTitle.length > 0
        ? payload.eventTitle
        : undefined;

    const user = await loadUser(BigInt(userId));
    if (!user?.walletPubkey) {
      await showAlert(ctx, "Open /wallet in DM to create or import a wallet first.");
      return;
    }

    let market: JupPredictMarket;
    try {
      market = await deps.prediction.getMarket(marketId);
    } catch (error) {
      await replyPredictError(ctx, error);
      return;
    }

    try {
      assertBuyGuards({
        status: market.status,
        provider: market.provider || provider,
        depositUsdcE6: amountUsdcE6,
        maxTxUsdcE6: user.maxTxUsdcE6,
        devSafetyCaps: config.devSafetyCaps,
        liveTradingEnabled: config.liveTradingEnabled,
      });
    } catch (error) {
      await showAlert(ctx, (error as Error).message);
      return;
    }

    const price = isYes
      ? market.pricing.buyYesPriceUsdE6
      : market.pricing.buyNoPriceUsdE6;
    const estimatedContractsMicro =
      price != null && price > 0n
        ? (amountUsdcE6 * 1_000_000n) / price
        : null;

    const buyToken = predictTokens.issue({
      platform: "TELEGRAM",
      userId,
      action: "buy",
      payload: {
        ...marketPayload(market, eventTitle),
        isYes,
        amountUsdcE6: amountUsdcE6.toString(),
      },
    });
    const cancelToken = predictTokens.issue({
      platform: "TELEGRAM",
      userId,
      action: "cancel",
      payload: { buyToken },
    });

    const rendered = renderTicket(
      {
        eventTitle,
        marketTitle: market.title,
        provider: market.provider,
        side: isYes ? "YES" : "NO",
        amountUsdcE6,
        priceUsdE6: price,
        estimatedContractsMicro,
        feeUsdcE6: null,
      },
      {
        confirm: encodePredictCallback(buyToken),
        cancel: encodePredictCallback(cancelToken),
      },
      { platform: "TELEGRAM" },
    );

    const sent = await sendEphemeral(ctx, rendered.text, rendered.buttons);
    if (sent != null && ctx.chat?.type !== "private") {
      await answerQuiet(ctx);
    }
    if (sent?.ephemeralMessageId != null && ctx.from && ctx.chat?.id != null) {
      const meta = {
        ephemeralMessageId: sent.ephemeralMessageId,
        receiverUserId: ctx.from.id,
        chatId: ctx.chat.id,
      };
      predictTokens.attachMeta(buyToken, meta);
      predictTokens.attachMeta(cancelToken, meta);
    }
  }

  async function handlePredictBuy(
    ctx: Context,
    entry: PredictTokenEntry,
    userId: string,
  ): Promise<void> {
    if (!deps.prediction) return;
    await deleteEphemeral(ctx, entry.meta);
    const payload = entry.binding.payload;
    const marketId = String(payload.marketId ?? "");
    const provider = String(payload.provider ?? "polymarket");
    const isYes = payload.isYes === true;
    const amountUsdcE6 = BigInt(String(payload.amountUsdcE6 ?? "0"));

    const user = await loadUser(BigInt(userId));
    if (!user?.walletPubkey) {
      await showAlert(ctx, "Open /wallet in DM to create or import a wallet first.");
      return;
    }
    const solPreflight = await checkPredictSolBalance({
      connection: deps.connection,
      walletPubkey: user.walletPubkey,
    });
    if (!solPreflight.ok) {
      logSafeWarn(logger, "telegram: predict buy sol preflight rejected", solPreflight.reason, {
        userId: user.id,
      });
      await showAlert(ctx, solPreflight.message);
      return;
    }

    // Preflight passed: acknowledge once before the slow Jupiter calls so a
    // rejection above remains the first and only answerCallbackQuery.
    await ctx.answerCallbackQuery({ text: "Submitting…" }).catch(() => undefined);

    try {
      const market = await deps.prediction.getMarket(marketId);
      const build = await deps.prediction.prepareBuyOrder({
        ownerPubkey: user.walletPubkey,
        market: { marketId: market.marketId, status: market.status },
        provider: market.provider || provider,
        isYes,
        depositUsdcE6: amountUsdcE6,
        userMaxTxUsdcE6: user.maxTxUsdcE6,
      });
      const result = await deps.prediction.submitOrder(build, user.id);

      let orderStatus: string | null = null;
      if (build.orderPubkey) {
        try {
          orderStatus = (
            await deps.prediction.getOrderStatus(build.orderPubkey)
          ).status;
        } catch {
          orderStatus = null;
        }
      }

      const lines = [
        "✅ Prediction order submitted",
        "",
        market.title,
        `${isYes ? "🟢 YES" : "🔴 NO"} · ${formatUsdc(amountUsdcE6)}`,
      ];
      if (orderStatus) lines.push(`Order: ${orderStatus}`);
      lines.push(`Tx: https://solscan.io/tx/${result.signature}`);
      await ctx.reply(lines.join("\n"));
    } catch (error) {
      await replyPredictError(ctx, error, { alreadyAnswered: true });
    }
  }

  async function handlePredictPositionAction(
    ctx: Context,
    entry: PredictTokenEntry,
    userId: string,
    kind: "sell" | "claim",
  ): Promise<void> {
    if (!deps.prediction) return;
    const payload = entry.binding.payload;
    if (
      isBisonfiProviderOrId({
        provider: String(payload.provider ?? ""),
        marketId: String(payload.positionPubkey ?? ""),
      })
    ) {
      await showAlert(ctx, "This position is not supported.");
      return;
    }
    if (String(payload.provider ?? "") === "kalshi") {
      await showAlert(ctx, "Kalshi sell/claim is not available yet.");
      return;
    }
    const positionPubkey = String(payload.positionPubkey ?? "");
    if (!positionPubkey) {
      await showAlert(ctx, "This position is no longer available.");
      return;
    }
    const user = await loadUser(BigInt(userId));
    if (!user?.walletPubkey) {
      await showAlert(ctx, "Open /wallet in DM to create or import a wallet first.");
      return;
    }
    const solPreflight = await checkPredictSolBalance({
      connection: deps.connection,
      walletPubkey: user.walletPubkey,
    });
    if (!solPreflight.ok) {
      logSafeWarn(
        logger,
        "telegram: predict position sol preflight rejected",
        solPreflight.reason,
        { userId: user.id, kind },
      );
      await showAlert(ctx, solPreflight.message);
      return;
    }
    await ctx.answerCallbackQuery({
      text: kind === "sell" ? "Selling…" : "Claiming…",
    }).catch(() => undefined);
    try {
      const build =
        kind === "sell"
          ? await deps.prediction.buildClosePosition({
              position: { positionPubkey },
              ownerPubkey: user.walletPubkey,
            })
          : await deps.prediction.buildClaimPosition({
              position: { positionPubkey },
              ownerPubkey: user.walletPubkey,
            });
      const result = await deps.prediction.submitOrder(build, user.id);
      await ctx.reply(
        `✅ Prediction ${kind === "sell" ? "sell" : "claim"} submitted\nTx: https://solscan.io/tx/${result.signature}`,
      );
    } catch (error) {
      await replyPredictError(ctx, error, { alreadyAnswered: true });
    }
  }

  /**
   * `x:ped:<nonce>` — dismiss a `/predict` ephemeral (or its public fallback
   * notice). Receiver-bound: only the original user may delete it. Owns its own
   * acknowledgement so the caller never double-answers the callback.
   */
  async function handlePredictDismiss(
    ctx: Context,
    nonce: string,
  ): Promise<void> {
    const entry = predictEphemerals.get(nonce);
    if (!entry) {
      await showAlert(ctx, "This message has already expired.");
      return;
    }
    const fromId = ctx.from?.id;
    if (fromId == null || fromId !== entry.receiverUserId) {
      await showAlert(ctx, "This message belongs to another user");
      return;
    }
    if (now() >= entry.expiresAtMs) {
      predictEphemerals.delete(nonce);
      await showAlert(ctx, "This message has already expired.");
      return;
    }
    predictEphemerals.delete(nonce);
    await answerQuiet(ctx);
    if (entry.kind === "ephemeral" && entry.ephemeralMessageId != null) {
      // Prefer the context helper (it derives chat/receiver/id from the tapped
      // ephemeral message); fall back to an explicit API call. Never
      // `deleteMessage(chat, 0)` for an ephemeral message.
      try {
        await ctx.deleteEphemeralMessage();
        return;
      } catch {
        // Fall through to the explicit ids.
      }
      try {
        await ctx.api.deleteEphemeralMessage(
          entry.chatId,
          entry.receiverUserId,
          entry.ephemeralMessageId,
        );
      } catch {
        // Deletion is best-effort; the message also expires server-side.
      }
      return;
    }
    if (entry.messageId != null && entry.messageId !== 0) {
      try {
        await ctx.api.deleteMessage(entry.chatId, entry.messageId);
      } catch {
        // Best-effort for the non-ephemeral public fallback.
      }
    }
  }

  async function handlePredictCallback(
    ctx: Context,
    raw: string,
  ): Promise<void> {
    const from = ctx.from;
    if (!from) {
      await answerQuiet(ctx);
      return;
    }
    const isPrivate = ctx.chat?.type === "private";
    const userId = String(from.id);
    const parsed = parsePredictCallback(raw);
    if (!parsed) {
      await showAlert(ctx, "This action is no longer available.");
      return;
    }
    const probe = predictTokens.peek(parsed.token, {
      platform: "TELEGRAM",
      userId,
    });
    if (!probe) {
      await showAlert(ctx, "This quote expired. Open /predict again.");
      return;
    }
    const action = probe.binding.action;

    // Group policy: browsing (event/market/page) may stay ephemeral in the
    // group; every trade action is DM-only and never executes here.
    if (!isPrivate) {
      if (action === "event" || action === "market" || action === "page") {
        await answerQuiet(ctx);
        const entry = predictTokens.peek(parsed.token, {
          platform: "TELEGRAM",
          userId,
          action,
        });
        if (!entry) return;
        if (action === "event") {
          await handlePredictEvent(ctx, entry, userId);
        } else if (action === "market") {
          await handlePredictMarket(ctx, entry.binding.payload, userId);
        } else {
          await handlePredictCommand(ctx, "");
        }
        return;
      }
      await showAlert(ctx, "Open /predict in DM to trade.");
      return;
    }

    if (action === "event" || action === "market" || action === "page") {
      await answerQuiet(ctx);
      const entry = predictTokens.peek(parsed.token, {
        platform: "TELEGRAM",
        userId,
        action,
      });
      if (!entry) return;
      if (action === "event") {
        await handlePredictEvent(ctx, entry, userId);
      } else if (action === "market") {
        await handlePredictMarket(ctx, entry.binding.payload, userId);
      } else {
        await handlePredictCommand(ctx, "");
      }
      return;
    }

    if (action === "ticket") {
      const entry = predictTokens.consume(parsed.token, {
        platform: "TELEGRAM",
        userId,
        action: "ticket",
      });
      if (!entry) {
        await showAlert(ctx, "This selection expired. Open /predict again.");
        return;
      }
      await handlePredictTicket(ctx, entry, userId);
      return;
    }

    if (action === "buy") {
      const entry = predictTokens.consume(parsed.token, {
        platform: "TELEGRAM",
        userId,
        action: "buy",
      });
      if (!entry) {
        await showAlert(ctx, "This quote expired. Request a fresh quote.");
        return;
      }
      await handlePredictBuy(ctx, entry, userId);
      return;
    }

    if (action === "cancel") {
      await answerQuiet(ctx);
      const entry = predictTokens.consume(parsed.token, {
        platform: "TELEGRAM",
        userId,
        action: "cancel",
      });
      if (!entry) return;
      const buyToken = entry.binding.payload.buyToken;
      if (typeof buyToken === "string") predictTokens.release(buyToken);
      await deleteEphemeral(ctx, entry.meta);
      return;
    }

    if (action === "sell" || action === "claim") {
      const entry = predictTokens.consume(parsed.token, {
        platform: "TELEGRAM",
        userId,
        action,
      });
      if (!entry) {
        await showAlert(ctx, "This position action expired.");
        return;
      }
      await handlePredictPositionAction(ctx, entry, userId, action);
      return;
    }
  }

  async function handleCallback(ctx: Context): Promise<void> {
    const raw = ctx.callbackQuery?.data;
    // Wallet lifecycle callbacks use the dedicated `x:` namespace (never
    // `w:DELETE`, which the card codec must keep rejecting).
    if (typeof raw === "string" && raw.startsWith("x:")) {
      // Ticket cancel owns its acknowledgement (never double-answered).
      if (/^x:tktcancel(?::[^:]+:[yn])?$/.test(raw)) {
        await handleTicketCancel(ctx);
        return;
      }
      // `/predict` dismiss owns its acknowledgement (delete or alert, once).
      const ped = /^x:ped:([A-Za-z0-9]{8})$/.exec(raw);
      if (ped) {
        await handlePredictDismiss(ctx, ped[1] ?? "");
        return;
      }
      // Phase 14 Co-Host panel: preset / custom-amount triggers. Answered
      // quietly below, then handled before the wallet-lifecycle fallback.
      await answerQuiet(ctx);
      const chp = /^x:chp:([^:]+):([0-9a-z]+)$/.exec(raw);
      if (chp) {
        await handleCohostPresetCallback(ctx, chp[1] ?? "", chp[2] ?? "");
        return;
      }
      const chc = /^x:chc:([^:]+)$/.exec(raw);
      if (chc) {
        await handleCohostCustomPrompt(ctx, chc[1] ?? "");
        return;
      }
      // Account-link callbacks (own namespace, one answer already sent).
      if (raw === "x:link:new") {
        await handleLinkNewCode(ctx);
        return;
      }
      if (raw === "x:link:cancel") {
        await handleLinkCancel(ctx);
        return;
      }
      if (raw === "x:link:unlink") {
        await handleLinkUnlinkPrompt(ctx);
        return;
      }
      const linkUnlinkYes = /^x:link:unlinkyes:(.+)$/.exec(raw);
      if (linkUnlinkYes) {
        await handleLinkUnlinkConfirm(ctx, linkUnlinkYes[1] ?? "");
        return;
      }
      const tktAsset = /^x:tktasset:([^:]+):([yn])$/.exec(raw);
      if (tktAsset) {
        await handleTicketAssetToggle(
          ctx,
          tktAsset[1] ?? "",
          tktAsset[2] === "y" ? "YES" : "NO",
        );
        return;
      }
      const tkt = /^x:tkt:([^:]+):([yn])$/.exec(raw);
      if (tkt) {
        await handleTicketCustom(
          ctx,
          tkt[1] ?? "",
          tkt[2] === "y" ? "YES" : "NO",
        );
        return;
      }
      const tktBack = /^x:tktback:([^:]+):([yn])$/.exec(raw);
      if (tktBack) {
        await handleTicketBack(
          ctx,
          tktBack[1] ?? "",
          tktBack[2] === "y" ? "YES" : "NO",
        );
        return;
      }
      const claimCancel = /^x:claimcancel:([^:]+)$/.exec(raw);
      if (claimCancel) {
        await handleClaimCancelCallback(ctx, claimCancel[1] ?? "");
        return;
      }
      await handleWalletLifecycleCallback(ctx, raw);
      return;
    }
    // Jupiter Prediction callbacks (`j:<token>`) are routed before the card
    // codec so they can never be misinterpreted as PREDICT card actions.
    if (typeof raw === "string" && raw.startsWith("j:")) {
      await handlePredictCallback(ctx, raw);
      return;
    }
    const decoded = decodeCallbackData(raw);
    if (!decoded) {
      await answerQuiet(ctx);
      await showAlert(ctx, "This action is no longer available.");
      return;
    }
    // Confirm and refresh own their answers (wager toast / refresh toast);
    // every other action answers immediately.
    if (decoded.type !== "confirm" && decoded.type !== "refresh") {
      await answerQuiet(ctx);
    }
    switch (decoded.type) {
      case "bet":
        await handleBetCallback(ctx, decoded);
        return;
      case "confirm":
        await handleConfirmCallback(ctx, decoded.nonce);
        return;
      case "cancel":
        await handleCancelCallback(ctx, decoded.nonce);
        return;
      case "asset":
        await handleAssetCallback(ctx, decoded);
        return;
      case "refresh":
        await handleRefreshCallback(ctx, decoded.shortCode);
        return;
      case "toggle":
        // `t:<nonce>` toggles the quote asset; otherwise it is a card refresh.
        if (nonceStore.peek(decoded.shortCode)) {
          await handleQuoteAssetToggle(ctx, decoded.shortCode);
          return;
        }
        await handleRefreshCallback(ctx, decoded.shortCode);
        return;
      case "cohost":
        await handleCohostCallback(ctx, decoded.shortCode);
        return;
      case "ticket":
        await handleTicketCallback(ctx, decoded);
        return;
      case "portfolio":
        await handleGroupPortfolioCallback(ctx, decoded.shortCode);
        return;
      case "position":
        if (decoded.action === "CASHOUT") {
          await showAlert(ctx, "Automated exits & claims are coming soon.");
          return;
        }
        await handleClaimPickerCallback(ctx, decoded.shortCode);
        return;
      case "claim":
        if (decoded.asset === "LP") {
          await handleLpWithdrawCallback(ctx, decoded.shortCode);
          return;
        }
        await handleClaimCallback(ctx, decoded);
        return;
      case "wallet":
        await handleWalletAction(ctx, decoded.action);
        return;
    }
  }

  async function handleClaimCallback(
    ctx: Context,
    payload: Extract<CallbackPayload, { type: "claim" }>,
  ): Promise<void> {
    // DM-only + server-derived identity: never trust callback payload for user.
    if (ctx.chat?.type !== "private" || !ctx.from) {
      await showAlert(ctx, "Open /portfolio in a private chat to claim winnings.");
      return;
    }
    if (!deps.claimWinnings) {
      await showAlert(ctx, "Claims are unavailable in this build.");
      return;
    }
    const user = await loadUser(BigInt(ctx.from.id));
    if (!user?.id) {
      await showAlert(ctx, "Open /wallet in DM to create or import a wallet first.");
      return;
    }
    let result: ClaimWinningsResult;
    try {
      result = await deps.claimWinnings({
        userId: user.id,
        shortCode: payload.shortCode,
        source: "manual",
      });
    } catch {
      result = { status: "RPC_ERROR" };
    }
    try {
      await ctx.api.sendMessage(
        ctx.from.id,
        claimResultMessage(payload.shortCode, result),
      );
    } catch {
      // DM delivery is best-effort; never crash the bot on a send failure.
    }
  }

  /**
   * F10: DM-only claim-asset picker (`p:<CODE>:CLAIM`). Sends a NEW separate
   * message with USDC/SOL + Cancel; never edits the shared portfolio keyboard.
   * The callback was already answered quietly by the `position` router.
   */
  async function handleClaimPickerCallback(
    ctx: Context,
    shortCode: string,
  ): Promise<void> {
    if (ctx.chat?.type !== "private" || !ctx.from) {
      await showAlert(
        ctx,
        "Open /portfolio in a private chat to claim winnings.",
      );
      return;
    }
    const text = `Choose claim asset for ${escapeTelegramHtml(shortCode)}`;
    await ctx.reply(text, {
      parse_mode: "HTML",
      reply_markup: toInlineKeyboard([
        [
          {
            text: "USDC",
            callbackData: encodeCallbackData({
              type: "claim",
              shortCode,
              asset: "USDC",
            }),
          },
          {
            text: "SOL",
            callbackData: encodeCallbackData({
              type: "claim",
              shortCode,
              asset: "SOL",
            }),
          },
        ],
        [
          {
            text: "← Cancel",
            callbackData: `x:claimcancel:${shortCode}`,
          },
        ],
      ]),
    });
  }

  /**
   * F10: dismiss the claim-asset picker (`x:claimcancel:<CODE>`). DM-only,
   * deletes the picker message best-effort. The router already answered the
   * callback quietly, so this handler must not answer again.
   */
  async function handleClaimCancelCallback(
    ctx: Context,
    _shortCode: string,
  ): Promise<void> {
    if (ctx.chat?.type !== "private" || !ctx.from) return;
    const messageId = ctx.callbackQuery?.message?.message_id;
    const chatId = ctx.chat.id;
    if (messageId == null) return;
    try {
      await ctx.api.deleteMessage(chatId, messageId);
    } catch {
      // Best-effort; the picker message may already be gone.
    }
  }

  /**
   * Phase 13: DM fail-safe LP withdraw (`c:<CODE>:LP`). DM-only, server-derived
   * identity; group/forged taps are refused. Any success marks syndications
   * dirty inside the shared service; the reply is always a private DM.
   */
  async function handleLpWithdrawCallback(
    ctx: Context,
    shortCode: string,
  ): Promise<void> {
    if (ctx.chat?.type !== "private" || !ctx.from) {
      await showAlert(
        ctx,
        "Open /portfolio in a private chat to withdraw LP.",
      );
      return;
    }
    if (!deps.withdrawLiquidity) {
      await showAlert(ctx, "LP withdrawal is unavailable in this build.");
      return;
    }
    const user = await loadUser(BigInt(ctx.from.id));
    if (!user?.id) {
      await showAlert(ctx, "Open /wallet in DM to create or import a wallet first.");
      return;
    }
    let result: WithdrawLpResult;
    try {
      result = await deps.withdrawLiquidity({
        userId: user.id,
        shortCode,
        source: "manual",
      });
    } catch {
      result = { status: "RPC_ERROR" };
    }
    try {
      await ctx.api.sendMessage(
        ctx.from.id,
        withdrawLpResultMessage(shortCode, result),
      );
    } catch {
      // DM delivery is best-effort; never crash the bot on a send failure.
    }
  }

  async function handleWalletAction(
    ctx: Context,
    action: Extract<CallbackPayload, { type: "wallet" }>["action"],
  ): Promise<void> {
    switch (action) {
      case "GENERATE":
        if (ctx.chat?.type !== "private") {
          await sendDm(ctx, "Open a private chat with me to manage your wallet.");
          return;
        }
        if (ctx.from) {
          const existing = await resolveBoundWalletPubkey(ctx.from.id);
          if (existing) {
            await sendWalletHome(ctx, existing);
            return;
          }
          clearImportPrompt(ctx.from.id);
        }
        await doProvision(ctx, "GENERATE");
        return;
      case "IMPORT":
        if (ctx.chat?.type !== "private") {
          await sendDm(ctx, "Open a private chat with me to manage your wallet.");
          return;
        }
        if (ctx.from) {
          const existing = await resolveBoundWalletPubkey(ctx.from.id);
          if (existing) {
            await sendWalletHome(ctx, existing);
            return;
          }
        }
        await sendImportPrompt(ctx);
        return;
      case "EXPORT":
        await sendExportWarning(ctx);
        return;
      case "PORTFOLIO":
        await handlePortfolioCommand(ctx);
        return;
      case "CAP":
        await sendDm(ctx, CAP_USAGE_HTML, { parseMode: "HTML" });
        return;
      case "WITHDRAW":
        await sendDm(
          ctx,
          "Export your key anytime to manage funds in Phantom/Solflare.",
        );
        return;
      case "DEPOSIT":
        await sendDm(ctx, "Use /wallet in DM to view your deposit address.");
        return;
    }
  }

  // ---- portfolio / claim --------------------------------------------------

  interface PortfolioData {
    readonly input: PortfolioTextInput;
    readonly buttons: CardButton[][];
  }

  async function loadPortfolioData(
    user: { id: string; walletPubkey?: string | null } | null,
  ): Promise<PortfolioData> {
    const buttons: CardButton[][] = [];
    const openPositions: PortfolioPositionLine[] = [];
    const closedPositions: PortfolioPositionLine[] = [];

    let balances: { usdcE6: bigint; lamports: bigint } | null = null;
    if (user?.walletPubkey && deps.loadWalletBalances) {
      try {
        balances = await deps.loadWalletBalances(user.walletPubkey);
      } catch {
        balances = null;
      }
    }
    let solUsdE6: bigint | null = null;
    if (balances && deps.getSolUsdE6) {
      try {
        solUsdE6 = await deps.getSolUsdE6();
      } catch {
        solUsdE6 = null;
      }
    }

    if (user && hasSelect(deps.db)) {
      try {
        const tradeRows = await deps.db
          .select({
            marketPda: trades.marketPda,
            action: trades.action,
            shares: trades.sharesDeltaRaw,
          })
          .from(trades)
          .where(eq(trades.userId, user.id))
          .orderBy(desc(trades.createdAt))
          .limit(50);
        const pdas = [...new Set(tradeRows.map((row) => row.marketPda))];
        const marketRows =
          pdas.length > 0
            ? await deps.db
                .select({
                  marketPda: markets.marketPda,
                  shortCode: markets.shortCode,
                  status: markets.status,
                  winningSide: markets.winningSide,
                })
                .from(markets)
                .where(inArray(markets.marketPda, pdas))
            : [];
        const byPda = new Map(marketRows.map((row) => [row.marketPda, row]));
        const seen = new Set<string>();
        const aggregates = new Map<
          string,
          {
            shortCode: string;
            side: "YES" | "NO" | null;
            shares: bigint;
            status: string;
          }
        >();

        for (const row of tradeRows) {
          const market = byPda.get(row.marketPda);
          if (!market) continue;
          const side: "YES" | "NO" | null =
            row.action === "BUY_YES" || row.action === "COMMIT_YES"
              ? "YES"
              : row.action === "BUY_NO" || row.action === "COMMIT_NO"
                ? "NO"
                : null;
          const aggregate = aggregates.get(row.marketPda);
          if (aggregate) {
            aggregate.shares += row.shares;
          } else {
            aggregates.set(row.marketPda, {
              shortCode: market.shortCode,
              side,
              shares: row.shares,
              status: market.status,
            });
          }
          if (!seen.has(market.shortCode)) {
            seen.add(market.shortCode);
            if (market.status === "RESOLVED" && market.winningSide != null) {
              // Phase 9: resolved pm-AMM market → one clean DM claim action.
              buttons.push([
                {
                  text: `🏆 Claim ${market.shortCode}`,
                  callbackData: encodeCallbackData({
                    type: "claim",
                    shortCode: market.shortCode,
                    asset: "USDC",
                  }),
                },
              ]);
            } else {
              // Unresolved market → two clean actions. Claim opens the asset
              // picker; CASHOUT stays a toast-only affordance for now.
              buttons.push([
                {
                  text: "Cash Out",
                  callbackData: encodeCallbackData({
                    type: "position",
                    shortCode: market.shortCode,
                    action: "CASHOUT",
                  }),
                },
                {
                  text: "Claim",
                  callbackData: encodeCallbackData({
                    type: "position",
                    shortCode: market.shortCode,
                    action: "CLAIM",
                  }),
                },
              ]);
            }
          }
        }

        for (const aggregate of aggregates.values()) {
          const line: PortfolioPositionLine = {
            shortCode: aggregate.shortCode,
            side: aggregate.side,
            shares: aggregate.shares,
            status: aggregate.status,
          };
          if (
            aggregate.status === "RESOLVED" ||
            aggregate.status === "REFUNDED"
          ) {
            closedPositions.push(line);
          } else {
            openPositions.push(line);
          }
        }
      } catch {
        // Keep the honest balances-only / empty-positions view.
      }
    }

    // Phase 13: DM-only LP-withdraw fail-safe for resolved markets where this
    // user still has a non-withdrawn lp_positions row (e.g. creator seed).
    if (user && hasSelect(deps.db) && deps.withdrawLiquidity) {
      try {
        const lpRows = await deps.db
          .selectDistinct({
            marketPda: lpPositions.marketPda,
            shortCode: markets.shortCode,
            status: markets.status,
          })
          .from(lpPositions)
          .innerJoin(markets, eq(markets.marketPda, lpPositions.marketPda))
          .where(
            and(
              eq(lpPositions.userId, user.id),
              eq(lpPositions.withdrawn, false),
            ),
          );
        const seenLp = new Set<string>();
        for (const lpRow of lpRows) {
          if (lpRow.status !== "RESOLVED") continue;
          if (seenLp.has(lpRow.shortCode)) continue;
          seenLp.add(lpRow.shortCode);
          buttons.push([
            {
              text: `💧 Withdraw LP ${lpRow.shortCode}`,
              callbackData: encodeCallbackData({
                type: "claim",
                shortCode: lpRow.shortCode,
                asset: "LP",
              }),
            },
          ]);
        }
      } catch {
        // Fail safe: never break the portfolio view on an LP query error.
      }
    }

    return {
      input: { balances, solUsdE6, openPositions, closedPositions },
      buttons,
    };
  }

  function formatTelegramPositionRow(line: PortfolioPositionLine): string {
    const side = line.side ? ` ${line.side}` : "";
    const shares =
      line.shares != null ? ` ${formatMinorUnits("USDC", line.shares)}` : "";
    const status = line.status ? ` · ${line.status}` : "";
    return `• ${escapeTelegramHtml(line.shortCode)}${side}${shares}${status}`;
  }

  /**
   * G15/G21: Telegram-only group-portfolio layout. No USD conversions, no
   * prediction block, money as no-space units — distinct from the Batch 1 DM
   * formatter (`formatTelegramPortfolioText`) and the shared
   * `formatPortfolioText`.
   */
  function formatTelegramGroupPortfolioText(
    input: PortfolioTextInput,
  ): string {
    const lines: string[] = ["Assets"];
    if (!input.balances) {
      lines.push("SOL: unavailable", "USDC: unavailable");
    } else {
      lines.push(
        `SOL: ${formatMinorUnits("SOL", input.balances.lamports)}SOL`,
        `USDC: ${formatMinorUnits("USDC", input.balances.usdcE6)}USDC`,
      );
    }
    const open = input.openPositions ?? [];
    const closed = input.closedPositions ?? [];
    if (open.length === 0 && closed.length === 0) {
      lines.push("", "Open: 0", "Closed: 0");
      return lines.join("\n");
    }
    lines.push("", "Positions", `Open: ${open.length}`);
    for (const p of open) lines.push(formatTelegramPositionRow(p));
    lines.push(`Closed: ${closed.length}`);
    for (const p of closed) lines.push(formatTelegramPositionRow(p));
    return lines.join("\n");
  }

  function formatTelegramPortfolioText(
    input: PortfolioTextInput,
    predictionCount: number,
  ): string {
    const lines: string[] = ["Assets"];
    if (!input.balances) {
      lines.push("SOL: unavailable", "USDC: unavailable");
    } else {
      lines.push(
        `SOL: ${formatMinorUnits("SOL", input.balances.lamports)}SOL`,
        `USDC: ${formatMinorUnits("USDC", input.balances.usdcE6)}USDC`,
      );
    }
    lines.push("", "Positions");
    const open = input.openPositions ?? [];
    const closed = input.closedPositions ?? [];
    lines.push(`Open: ${open.length}`);
    for (const p of open) lines.push(formatTelegramPositionRow(p));
    lines.push(`Closed: ${closed.length}`);
    for (const p of closed) lines.push(formatTelegramPositionRow(p));
    lines.push(`Prediction: ${predictionCount}`);
    return lines.join("\n");
  }

  async function loadPortfolioSummary(
    user: { id: string; walletPubkey?: string | null; tgId?: bigint | null },
  ): Promise<{ text: string; buttons: CardButton[][] }> {
    const data = await loadPortfolioData(user);
    const buttons: CardButton[][] = [...data.buttons];

    // Phase 8: fetch prediction lines only when enabled and only on success. A
    // provider timeout/error yields ZERO lines → no block appended (byte-
    // identical to the pre-prediction compact output).
    const predictionLines: PredictPortfolioLineView[] = [];
    if (predictEnabled && deps.prediction && user.walletPubkey) {
      const predictUserId = String(user.tgId ?? "");
      try {
        const positions = await withPredictTimeout(
          deps.prediction.getPositions(user.walletPubkey),
          4_000,
        );
        predictionLines.push(
          ...positions
            .filter(
              (position) =>
                !isBisonfiProviderOrId({
                  provider: position.provider,
                  marketId: position.marketId,
                }),
            )
            .map((position) => {
              const base = {
                provider: position.provider,
                side: position.isYes ? ("YES" as const) : ("NO" as const),
                marketTitle: predictionPositionTitle(position),
                contractsMicro: position.contractsMicro,
                valueUsdE6: position.valueUsdE6,
                status: position.status,
                claimable: position.claimable,
                claimed: position.claimed,
              };
              if (position.provider === "kalshi") return base;
              const sellCallback = issuePredictToken(predictUserId, "sell", {
                positionPubkey: position.positionPubkey,
                provider: position.provider,
              });
              const claimCallback =
                position.claimable && !position.claimed
                  ? issuePredictToken(predictUserId, "claim", {
                      positionPubkey: position.positionPubkey,
                      provider: position.provider,
                    })
                  : undefined;
              return { ...base, sellCallback, claimCallback };
            }),
        );
      } catch (error) {
        logger?.warn?.("telegram: prediction portfolio unavailable", {
          code: predictErrorCode(error),
        });
      }
    }

    let text = formatTelegramPortfolioText(data.input, predictionLines.length);
    if (predictionLines.length > 0) {
      const rendered = renderPortfolioBlock(predictionLines, {
        platform: "TELEGRAM",
      });
      text = `${text}\n${rendered.text}`;
      buttons.push(...rendered.buttons);
    }

    return { text, buttons };
  }

  // ---- command handlers ---------------------------------------------------

  async function handleWalletCommand(ctx: Context): Promise<void> {
    if (ctx.chat?.type !== "private") {
      // Never post wallet setup prompts into a group.
      await sendDm(ctx, "Open a private chat with me to manage your wallet.");
      return;
    }
    const from = ctx.from;
    if (!from) return;
    clearImportPrompt(from.id);
    const wallet = await resolveBoundWalletPubkey(from.id);
    if (wallet) await sendWalletHome(ctx, wallet);
    else await sendNoWalletTray(ctx);
  }

  async function handleStartCommand(ctx: Context): Promise<void> {
    if (ctx.chat?.type !== "private") {
      await sendDm(ctx, "Open a private chat with me to manage your wallet.");
      return;
    }
    // `/start` always resets the DM state machine.
    clearImportPrompt();
    const from = ctx.from;
    if (!from) return;
    // D17: `start=setup_<code>` deep-link parsing.
    const payload =
      typeof ctx.match === "string" ? ctx.match.trim() : "";
    const setup = /^setup_(.+)$/.exec(payload);
    if (setup?.[1]) {
      const code = setup[1].trim();
      const market = await loadMarket(code);
      await ctx.reply(
        market
          ? `Market ${code}\nPlace a wager with /wager ${code} yes <amount>,\nor /join ${code} to post the card.`
          : `Unknown market code: ${code}.`,
      );
    }
    const wallet = await resolveBoundWalletPubkey(from.id);
    if (wallet) await sendWalletHome(ctx, wallet);
    else await sendNoWalletTray(ctx);
  }

  function isAuthorizedOperator(ctx: Context): boolean {
    const from = ctx.from;
    if (!from) return false;
    const id = String(from.id);
    // A negative ADMIN_TG_CHAT_ID is a group id and never authorizes a user;
    // resolveOperatorUserIds() enforces that fail-closed rule.
    const allowlist =
      deps.operatorUserIds ?? resolveOperatorUserIds(config).operatorUserIds;
    return allowlist.some((candidate) => String(candidate) === id);
  }

  /** Map a typed create result to a user-safe failure message, if any. */
  function createFailureMessage(result: unknown): string | null {
    if (typeof result !== "object" || result === null) return null;
    const candidate = result as { ok?: unknown; message?: unknown };
    if (candidate.ok === false && typeof candidate.message === "string") {
      return candidate.message;
    }
    return null;
  }

  /**
   * Phase 13: optional pool-seed hint appended to create success/confirmation
   * text. A dedup hit (EXISTING_MARKET) adds nothing — the market was not seeded.
   */
  function seedOutcomeHint(result: unknown): string {
    if (typeof result !== "object" || result === null) return "";
    const candidate = result as {
      shortCode?: unknown;
      seed?: unknown;
    };
    const seed = candidate.seed;
    if (typeof seed !== "object" || seed === null) return "";
    const detail = seed as {
      executed?: unknown;
      amountUsdcE6?: unknown;
      reason?: unknown;
      warning?: unknown;
    };
    if (detail.executed === true) {
      let text =
        typeof detail.amountUsdcE6 === "bigint"
          ? `\n💧 Pool seeded with ${formatClaimUsdc(detail.amountUsdcE6)} USDC.`
          : "\n💧 Pool seeded.";
      if (typeof detail.warning === "string" && detail.warning.length > 0) {
        text += `\n⚠️ ${detail.warning}`;
      }
      return text;
    }
    const reason =
      typeof detail.reason === "string" && detail.reason.length > 0
        ? detail.reason
        : "not executed";
    if (reason === "EXISTING_MARKET") return "";
    const code =
      typeof candidate.shortCode === "string"
        ? candidate.shortCode
        : "WGN-????";
    return `\n⚠️ Pool seed was not deposited (${reason}). Market is live but unfunded — retry with /join ${code} cohost <amount>.`;
  }

  /**
   * Map a typed create result to a success-side reply. On a dedup hit we must
   * NOT claim a new market was created — the canonical market already existed
   * and this chat merely joined/syndicated it.
   */
  function createSuccessMessage(result: unknown): string {
    const hint = seedOutcomeHint(result);
    if (typeof result === "object" && result !== null) {
      const candidate = result as {
        ok?: unknown;
        existing?: unknown;
        marketType?: unknown;
        shortCode?: unknown;
        question?: unknown;
        expiryTs?: unknown;
        resolverHandle?: unknown;
      };
      if (candidate.ok === true && candidate.existing === true) {
        return typeof candidate.shortCode === "string"
          ? `Market ${candidate.shortCode} already exists; this chat joined it.${hint}`
          : `This market already exists; this chat joined it.${hint}`;
      }
      if (candidate.ok === true && candidate.marketType === "SOCIAL") {
        const code =
          typeof candidate.shortCode === "string"
            ? candidate.shortCode
            : "WGN-????";
        const question =
          typeof candidate.question === "string" ? candidate.question : "";
        const expiry = formatSocialExpiry(candidate.expiryTs);
        const handle =
          typeof candidate.resolverHandle === "string" &&
          candidate.resolverHandle.length > 0
            ? candidate.resolverHandle
            : "operator";
        const safeHint = hint ? escapeTelegramHtml(hint) : "";
        return (
          "✅ SOCIAL market created\n" +
          `<blockquote>${escapeTelegramHtml(code)} — "${escapeTelegramHtml(question)}"</blockquote>\n\n` +
          `Resolves ${expiry} UTC\n` +
          `Admin @${escapeTelegramHtml(handle)}${safeHint}`
        );
      }
      if (candidate.ok === true && typeof candidate.shortCode === "string") {
        return `✅ Market ${candidate.shortCode} created.${hint}`;
      }
    }
    return `Market creation submitted.${hint}`;
  }

  /** Extract the fields the card-post path needs from a typed create result. */
  function extractCreateSuccess(result: unknown): {
    shortCode: string;
    marketPda: string;
    existing: boolean;
  } | null {
    if (typeof result !== "object" || result === null) return null;
    const candidate = result as {
      ok?: unknown;
      existing?: unknown;
      shortCode?: unknown;
      marketPda?: unknown;
    };
    if (candidate.ok !== true) return null;
    if (typeof candidate.shortCode !== "string") return null;
    if (typeof candidate.marketPda !== "string") return null;
    return {
      shortCode: candidate.shortCode,
      marketPda: candidate.marketPda,
      existing: candidate.existing === true,
    };
  }

  /**
   * Short confirmation that follows a posted card. Kept distinct from the bare
   * `createSuccessMessage` fallback so a real create NEVER answers with only
   * "Market creation submitted." A dedup hit links the existing WGN code.
   */
  function createCardConfirmation(result: unknown, linkExisting: boolean): string {
    const hint = seedOutcomeHint(result);
    if (typeof result === "object" && result !== null) {
      const candidate = result as {
        existing?: unknown;
        marketType?: unknown;
        shortCode?: unknown;
        question?: unknown;
        expiryTs?: unknown;
        resolverHandle?: unknown;
      };
      const code =
        typeof candidate.shortCode === "string"
          ? candidate.shortCode
          : "WGN-????";
      if (linkExisting || candidate.existing === true) {
        return `Market ${code} already exists; this chat joined it. Use the card above to trade.${hint}`;
      }
      if (candidate.marketType === "SOCIAL") {
        const question =
          typeof candidate.question === "string" ? candidate.question : "";
        const expiry = formatSocialExpiry(candidate.expiryTs);
        const handle =
          typeof candidate.resolverHandle === "string" &&
          candidate.resolverHandle.length > 0
            ? candidate.resolverHandle
            : "operator";
        const safeHint = hint ? escapeTelegramHtml(hint) : "";
        return (
          "✅ SOCIAL market created\n" +
          `<blockquote>${escapeTelegramHtml(code)} — "${escapeTelegramHtml(question)}"</blockquote>\n\n` +
          `Resolves ${expiry} UTC\n` +
          `Admin @${escapeTelegramHtml(handle)}${safeHint}`
        );
      }
      return `✅ Market ${code} is live. Use the card above to trade.${hint}`;
    }
    return `✅ Market is live. Use the card above to trade.${hint}`;
  }

  /** Format a SOCIAL expiry (bigint/number/string seconds) as `YYYY-MM-DD HH:MM`. */
  function formatSocialExpiry(value: unknown): string {
    if (typeof value === "bigint") return formatExpiryMinuteUtc(value);
    if (typeof value === "number" && Number.isFinite(value)) {
      return formatExpiryMinuteUtc(BigInt(Math.floor(value)));
    }
    if (typeof value === "string" && /^\d+$/.test(value)) {
      return formatExpiryMinuteUtc(BigInt(value));
    }
    return "soon";
  }

  /** Operator-only market creation (`/create <spec>`). */
  async function handleCreateCommand(
    ctx: Context,
    rawArgs?: string,
  ): Promise<void> {
    if (!ctx.chat) return;
    // H4: explicit operator authorization gate BEFORE any authority call.
    if (!isAuthorizedOperator(ctx)) {
      await ctx.reply(
        "Market creation is unavailable: only a configured operator may use /create.",
      );
      return;
    }
    const authority = deps.authorityOps;
    if (!authority) {
      await ctx.reply("Market creation is currently disabled (operator-gated).");
      return;
    }
    const raw =
      rawArgs ?? (typeof ctx.match === "string" ? ctx.match : "");
    try {
      const result = await authority.createMarket({
        raw,
        chatId: String(ctx.chat.id),
        chatTitle:
          ctx.chat.type === "private"
            ? null
            : ((ctx.chat as { title?: string }).title ?? null),
        platformUserId: ctx.from ? String(ctx.from.id) : "0",
      });
      const failure = createFailureMessage(result);
      if (failure) {
        await ctx.reply(failure);
        return;
      }
      await finishCreateSuccess(ctx, result);
    } catch (error) {
      if (error instanceof OperatorDisabledError) {
        await ctx.reply("Market creation is currently disabled (operator-gated).");
        return;
      }
      logSafeError(logger, "telegram: create market failed", error, {
        chatId: ctx.chat?.id,
      });
      await ctx.reply("Market creation is unavailable right now.");
    }
  }

  /** A11 SOCIAL replies carry `<blockquote>` and must be delivered as HTML. */
  function createReplyOptions(text: string): { parse_mode?: "HTML" } {
    return text.includes("<blockquote>") ? { parse_mode: "HTML" } : {};
  }

  /** Confirmation delivery: ephemeral in a group when possible, else DM, else text. */
  async function sendCreateConfirmation(
    ctx: Context,
    text: string,
  ): Promise<void> {
    if (ctx.chat?.type === "private") {
      await ctx.reply(text, createReplyOptions(text));
      return;
    }
    const ephemeral = await sendPredictEphemeral(ctx, { text, buttons: [] });
    if (ephemeral) return;
    const dm = await sendPredictDm(ctx, { text, buttons: [] });
    if (dm) return;
    const chatId = ctx.chat?.id;
    if (chatId == null) return;
    try {
      await ctx.api.sendMessage(chatId, text, createReplyOptions(text));
    } catch {
      // Best-effort; the card itself already posted.
    }
  }

  /**
   * Post the live `/join` card for a just-created market, best-effort pin it,
   * and persist its real message id via a card-only upsert. Never double-posts
   * (an existing card is linked instead). Falls back to a text confirmation on
   * any missing data / send failure.
   */
  async function finishCreateSuccess(
    ctx: Context,
    result: unknown,
  ): Promise<void> {
    if (!ctx.chat) return;
    const data = extractCreateSuccess(result);
    if (!data) {
      const successText = createSuccessMessage(result);
      await ctx.reply(successText, createReplyOptions(successText));
      return;
    }
    // Fresh price + WS subscription so the new card is correct immediately.
    try {
      await deps.refreshMarketState?.(data.marketPda);
    } catch {
      // Cached/default state is acceptable.
    }
    try {
      await deps.hydrateMarket?.(data.marketPda);
    } catch {
      // Hydration is best-effort; the listener resyncs on reconnect.
    }

    // Target defect is groups; keep private `/create` as a text confirmation.
    if (ctx.chat.type === "private") {
      const successText = createSuccessMessage(result);
      await ctx.reply(successText, createReplyOptions(successText));
      return;
    }

    const chatId = String(ctx.chat.id);
    const chatTitle = (ctx.chat as { title?: string }).title ?? null;

    const existingCardId = await loadSyndicationCardId(data.marketPda, chatId);
    if (existingCardId) {
      // Dedup: this chat already has a card for the market — link, don't repost.
      await sendCreateConfirmation(ctx, createCardConfirmation(result, true));
      return;
    }

    const market = await loadMarket(data.shortCode);
    if (!market) {
      const successText = createSuccessMessage(result);
      await ctx.reply(successText, createReplyOptions(successText));
      return;
    }
    const model = await buildCardModelForChat(market, ctx.chat.id);
    let sent: { messageId: number; renderedBps: number } | null = null;
    try {
      sent = await sendCard(ctx, model);
    } catch (error) {
      logger?.warn?.(
        "telegram: create card send failed",
        JSON.stringify(describeTelegramError(error)),
      );
      sent = null;
    }
    if (!sent) {
      const successText = createSuccessMessage(result);
      await ctx.reply(successText, createReplyOptions(successText));
      return;
    }
    await persistCardMessage({
      db: deps.db,
      platform: "TELEGRAM",
      marketPda: market.marketPda,
      chatId,
      messageId: String(sent.messageId),
      renderedBps: sent.renderedBps,
      chatTitle,
      nowMs: now(),
    });
    await sendCreateConfirmation(ctx, createCardConfirmation(result, false));
  }

  function resolveUserAsset(
    user: { defaultAsset?: string | null } | null,
  ): "USDC" | "SOL" {
    return user?.defaultAsset === "SOL" ? "SOL" : "USDC";
  }

  /** Send the confirmation quote for a slash-command invocation. */
  async function issueConfirmQuoteForCommand(
    ctx: Context,
    binding: ConfirmBinding,
  ): Promise<void> {
    const from = ctx.from;
    if (!from || ctx.chat == null) return;
    const market = await loadMarket(binding.shortCode);
    await markActivity(ctx, market?.marketPda ?? null);
    const preview = await buildWagerPreview(binding, market);
    const nonce = nonceStore.issue(binding);
    const text = `Confirm wager?\n${preview}`;
    const buttons = confirmKeyboard(nonce, binding.asset);
    if (ctx.chat.type === "private") {
      await ctx.api.sendMessage(ctx.chat.id, text, {
        parse_mode: "HTML",
        reply_markup: toInlineKeyboard(buttons),
      });
      nonceStore.attachMeta(nonce, { chatId: ctx.chat.id });
      return;
    }
    try {
      const msg = await ctx.api.sendMessage(ctx.chat.id, text, {
        parse_mode: "HTML",
        reply_markup: toInlineKeyboard(buttons),
        ephemeral_message_parameters: { receiver_user_id: from.id },
      } as never);
      const eid = (msg as { ephemeral_message_id?: number }).ephemeral_message_id;
      nonceStore.attachMeta(nonce, {
        ephemeralMessageId: typeof eid === "number" ? eid : undefined,
        receiverUserId: from.id,
        chatId: ctx.chat.id,
      });
    } catch {
      await sendDm(ctx, text.replace(/<[^>]+>/g, ""));
    }
    // Best-effort delete of the invoking group command message.
    if (ctx.message) {
      try {
        await ctx.api.deleteMessage(ctx.chat.id, ctx.message.message_id);
      } catch {
        // Deleting the invoking message is optional.
      }
    }
  }

  /** `/wager <code> <yes|no> <amount> [usdc|sol]` — hybrid ticket entry. */
  async function handleWagerCommand(
    ctx: Context,
    rawArgs?: string,
  ): Promise<void> {
    const from = ctx.from;
    if (!from) return;
    const raw = rawArgs ?? (typeof ctx.match === "string" ? ctx.match : "");
    const tokens = raw.trim().split(/\s+/).filter(Boolean);
    const code = tokens[0] ?? "";
    const sideRaw = (tokens[1] ?? "").toLowerCase();
    if (!code || (sideRaw !== "yes" && sideRaw !== "no") || !tokens[2]) {
      await ctx.reply("Usage: /wager <code> <yes|no> <amount> [usdc|sol]");
      return;
    }
    const side: "YES" | "NO" = sideRaw === "yes" ? "YES" : "NO";
    const market = await loadMarket(code);
    if (!market) {
      await ctx.reply("Unknown market code.");
      return;
    }
    const user = await loadUser(BigInt(from.id));
    if (!user?.id) {
      await ctx.reply("Open /wallet in DM to create a wallet first.");
      return;
    }
    const assetToken = (tokens[3] ?? "").toLowerCase();
    const asset: "USDC" | "SOL" =
      assetToken === "sol"
        ? "SOL"
        : assetToken === "usdc"
          ? "USDC"
          : resolveUserAsset(user);
    const amountRaw = parseMinorUnits(
      tokens[2] ?? "",
      asset === "USDC" ? 6 : 9,
    );
    if (!amountRaw) {
      await ctx.reply(
        asset === "USDC"
          ? "Enter a positive USDC amount (max 6 decimals)."
          : "Enter a positive SOL amount (max 9 decimals).",
      );
      return;
    }
    const devCaps = config.devSafetyCaps;
    const solUsdE6 =
      !devCaps && asset === "SOL" ? await resolveSolUsdE6() : null;
    const floorError = validateWagerFloor({
      asset,
      amountRaw,
      devSafetyCaps: devCaps,
      solUsdE6,
    });
    if (floorError) {
      await ctx.reply(floorError);
      return;
    }
    if (asset === "USDC" && amountRaw > user.maxTxUsdcE6) {
      await ctx.reply(
        `That exceeds your per-transaction cap (${formatUsdc(user.maxTxUsdcE6)}).`,
      );
      return;
    }
    const binding: ConfirmBinding = {
      platform: "TELEGRAM",
      userId: BigInt(from.id),
      shortCode: code,
      side,
      asset,
      amountRaw,
      quoteTs: now(),
    };
    await issueConfirmQuoteForCommand(ctx, binding);
  }

  /** Build the ephemeral stake-ticket view (market/side/balance + presets). */
  async function buildTicketView(
    ctx: Context,
    shortCode: string,
    side: "YES" | "NO",
    activeAsset?: "USDC" | "SOL",
  ): Promise<{
    text: string;
    rows: CardButton[][];
    asset: "USDC" | "SOL";
  } | null> {
    const from = ctx.from;
    const market = await loadMarket(shortCode);
    if (!from || !market) return null;
    if (
      market.status === "RESOLVED" ||
      market.status === "REFUNDED" ||
      market.status === "LOCKED"
    ) {
      return null;
    }
    const user = await loadUser(BigInt(from.id));
    const asset = activeAsset ?? resolveUserAsset(user);
    const solUsdE6 = asset === "SOL" ? await resolveSolUsdE6() : null;

    let balanceLine = "";
    if (user?.walletPubkey && deps.loadWalletBalances) {
      try {
        const b = await deps.loadWalletBalances(user.walletPubkey);
        balanceLine = `Balance: ${formatMinorUnits("USDC", b.usdcE6)} USDC  ||  ${formatMinorUnits("SOL", b.lamports)} SOL`;
      } catch {
        balanceLine = "";
      }
    }

    const presets =
      asset === "SOL"
        ? computeSolPresets(solUsdE6, config.devSafetyCaps).map((p) => ({
            amountRaw: p.lamports,
            label: p.label,
          }))
        : getQuickBetPresets(market.poolUsdcE6, config.devSafetyCaps).map(
            (p) => ({ amountRaw: p.amountUsdcE6, label: p.label }),
          );

    const sideChar = side === "YES" ? "y" : "n";
    const rows: CardButton[][] = [];

    // Row 1: up to two presets for the ACTIVE asset.
    const presetRow = presets.slice(0, 2).map((preset) => ({
      text: preset.label,
      callbackData:
        asset === "SOL"
          ? encodeCallbackData({
              type: "bet",
              shortCode,
              side,
              asset: "SOL",
              amountLamports: preset.amountRaw,
            })
          : encodeCallbackData({
              type: "bet",
              shortCode,
              side,
              asset: "USDC",
              amountUsdcE6: preset.amountRaw,
            }),
    }));
    if (presetRow.length > 0) rows.push(presetRow);

    // Row 2: single full-width asset toggle for THIS ticket only.
    rows.push([
      {
        text: asset === "SOL" ? "⇄ Switch to USDC" : "⇄ Switch to SOL",
        style: "primary",
        callbackData: `x:tktasset:${shortCode}:${sideChar}`,
      },
    ]);

    // Row 3: custom amount + cancel.
    rows.push([
      {
        text: "✏️ Custom",
        style: "primary",
        callbackData: `x:tkt:${shortCode}:${sideChar}`,
      },
      {
        text: "❌ Cancel",
        style: "danger",
        callbackData: `x:tktcancel:${shortCode}:${sideChar}`,
      },
    ]);

    const text = [
      "🎟 Stake ticket",
      `<blockquote>${escapeTelegramHtml(market.question)}</blockquote>`,
      "",
      `Side: ${side}`,
      `Asset: ${asset}`,
      ...(balanceLine ? [balanceLine] : []),
      "",
      "Pick an amount:",
    ].join("\n");
    return { text, rows, asset };
  }

  /** Public-card `o:` ticket trigger → ephemeral stake picker. */
  async function handleTicketCallback(
    ctx: Context,
    payload: { shortCode: string; side: "YES" | "NO" },
  ): Promise<void> {
    const from = ctx.from;
    if (!from) return;
    const view = await buildTicketView(ctx, payload.shortCode, payload.side);
    if (!view) {
      await showAlert(ctx, "This market is no longer accepting wagers.");
      return;
    }
    const sent = await sendEphemeral(ctx, view.text, view.rows);
    if (
      sent?.ephemeralMessageId != null &&
      ctx.chat?.id != null
    ) {
      rememberTicket({
        chatId: ctx.chat.id,
        receiverUserId: from.id,
        ephemeralMessageId: sent.ephemeralMessageId,
        shortCode: payload.shortCode,
        side: payload.side,
        asset: view.asset,
        expiresAtMs: now() + TICKET_EPHEMERAL_TTL_MS,
      });
    }
  }

  /** `✏️ Custom` → in-place tap-to-copy command template + Back/Cancel. */
  async function handleTicketCustom(
    ctx: Context,
    shortCode: string,
    side: "YES" | "NO",
  ): Promise<void> {
    const from = ctx.from;
    const chatId = ctx.chat?.id;
    if (!from || chatId == null) return;
    const example = config.devSafetyCaps ? "1" : "10";
    const template = `/wager ${shortCode} ${side.toLowerCase()} ${example}`;
    const rows: CardButton[][] = [
      [
        {
          text: "Copy command",
          style: "primary",
          copyText: { text: template },
        },
      ],
      [
        {
          text: "← Back",
          callbackData: `x:tktback:${shortCode}:${side === "YES" ? "y" : "n"}`,
        },
        {
          text: "❌ Cancel",
          style: "danger",
          callbackData: `x:tktcancel:${shortCode}:${side === "YES" ? "y" : "n"}`,
        },
      ],
    ];
    const text =
      `✏️ <b>Custom wager</b>\nTap to copy, then edit the amount and send:\n<code>${escapeTelegramHtml(template)}</code>`;
    const ticket = takeTicket(from.id, chatId, shortCode, side);
    if (
      ticket &&
      (await editEphemeralInPlace(
        ticket.chatId,
        ticket.receiverUserId,
        ticket.ephemeralMessageId,
        text,
        rows,
      ))
    ) {
      rememberTicket(ticket);
      return;
    }
    await sendEphemeral(ctx, text, rows);
  }

  /** `← Back` → re-render the ticket in place (or send a fresh one). */
  async function handleTicketBack(
    ctx: Context,
    shortCode: string,
    side: "YES" | "NO",
  ): Promise<void> {
    const from = ctx.from;
    const chatId = ctx.chat?.id;
    if (!from || chatId == null) return;
    // Preserve the ticket's active asset when returning from the custom screen.
    const existing = takeTicket(from.id, chatId, shortCode, side);
    const view = await buildTicketView(
      ctx,
      shortCode,
      side,
      existing?.asset,
    );
    if (!view) {
      await showAlert(ctx, "This market is no longer accepting wagers.");
      return;
    }
    if (
      existing &&
      (await editEphemeralInPlace(
        existing.chatId,
        existing.receiverUserId,
        existing.ephemeralMessageId,
        view.text,
        view.rows,
      ))
    ) {
      rememberTicket({ ...existing, asset: view.asset });
      return;
    }
    const sent = await sendEphemeral(ctx, view.text, view.rows);
    if (sent?.ephemeralMessageId != null) {
      rememberTicket({
        chatId,
        receiverUserId: from.id,
        ephemeralMessageId: sent.ephemeralMessageId,
        shortCode,
        side,
        asset: view.asset,
        expiresAtMs: now() + TICKET_EPHEMERAL_TTL_MS,
      });
    }
  }

  /** `⇄ Switch to …` → flip THIS ticket's asset; edit the picker in place. */
  async function handleTicketAssetToggle(
    ctx: Context,
    shortCode: string,
    side: "YES" | "NO",
  ): Promise<void> {
    const from = ctx.from;
    const chatId = ctx.chat?.id;
    if (!from || chatId == null) return;
    const entry = peekTicket(from.id, chatId, shortCode, side);
    if (!entry) {
      await showAlert(ctx, "This ticket expired. Tap the card again.");
      return;
    }
    if (entry.receiverUserId !== from.id) {
      await showAlert(ctx, "This ticket belongs to another user.");
      return;
    }
    const nextAsset: "USDC" | "SOL" = entry.asset === "USDC" ? "SOL" : "USDC";
    const view = await buildTicketView(ctx, shortCode, side, nextAsset);
    if (!view) {
      await showAlert(ctx, "This market is no longer accepting wagers.");
      return;
    }
    const edited = await editEphemeralInPlace(
      entry.chatId,
      entry.receiverUserId,
      entry.ephemeralMessageId,
      view.text,
      view.rows,
    );
    if (edited) {
      // Non-destructive: keep the entry, update only the active asset.
      rememberTicket({ ...entry, asset: view.asset });
      return;
    }
    // Fallback: delete the old ephemeral and resend, re-remembering meta.
    await deleteEphemeral(ctx, {
      chatId: entry.chatId,
      receiverUserId: entry.receiverUserId,
      ephemeralMessageId: entry.ephemeralMessageId,
    });
    const sent = await sendEphemeral(ctx, view.text, view.rows);
    if (sent?.ephemeralMessageId != null) {
      rememberTicket({
        ...entry,
        ephemeralMessageId: sent.ephemeralMessageId,
        asset: view.asset,
        expiresAtMs: now() + TICKET_EPHEMERAL_TTL_MS,
      });
    }
  }

  /**
   * `❌ Cancel` (picker + custom screen): same-user check, delete the ephemeral,
   * then a SINGLE acknowledgement. No confirm nonce / quote state is involved.
   */
  async function handleTicketCancel(ctx: Context): Promise<void> {
    const from = ctx.from;
    if (!from) return;
    const data = ctx.callbackQuery?.data ?? "";
    const match = /^x:tktcancel(?::([^:]+):([yn]))?$/.exec(data);
    const code = match?.[1];
    const side =
      match?.[2] === "y" ? "YES" : match?.[2] === "n" ? "NO" : undefined;
    const chatId = ctx.chat?.id;
    const entry =
      code && side && chatId != null
        ? peekTicket(from.id, chatId, code, side)
        : null;
    const receiver = (
      ctx.msg as { receiver_user?: { id?: number } } | undefined
    )?.receiver_user?.id;
    const owner = entry?.receiverUserId ?? receiver;
    if (owner != null && owner !== from.id) {
      // Reject foreign taps with a clean alert and NO deletion.
      await showAlert(ctx, "This ticket belongs to another user.");
      return;
    }
    // Immediately delete the ephemeral (context alias first, stored meta next).
    let deleted = false;
    const alias = (
      ctx as unknown as { deleteEphemeralMessage?: () => Promise<unknown> }
    ).deleteEphemeralMessage;
    if (typeof alias === "function") {
      try {
        await alias.call(ctx);
        deleted = true;
      } catch {
        deleted = false;
      }
    }
    if (!deleted && entry) {
      try {
        await ctx.api.deleteEphemeralMessage(
          entry.chatId,
          entry.receiverUserId,
          entry.ephemeralMessageId,
        );
      } catch {
        // Ephemeral also expires server-side.
      }
    }
    if (code && side && chatId != null) {
      takeTicket(from.id, chatId, code, side);
    }
    // Single acknowledgement (this branch was not pre-answered).
    await ctx
      .answerCallbackQuery({ text: "Cancelled" })
      .catch(() => undefined);
  }

  // ---- /link (Telegram ⇄ Discord account linking) ------------------------

  const LINK_UNLINK_TTL_MS = 60_000;
  const linkUnlinkNonces = new Map<
    string,
    { tgId: bigint; expiresAtMs: number }
  >();

  function issueLinkUnlinkNonce(tgId: bigint): string {
    const nowMs = now();
    // TTL hygiene: drop expired entries so they don't linger to capacity.
    for (const [key, entry] of linkUnlinkNonces) {
      if (nowMs >= entry.expiresAtMs) linkUnlinkNonces.delete(key);
    }
    if (linkUnlinkNonces.size >= 1_000) {
      const oldest = linkUnlinkNonces.keys().next();
      if (!oldest.done) linkUnlinkNonces.delete(oldest.value);
    }
    const nonce = Bun.randomUUIDv7();
    linkUnlinkNonces.set(nonce, {
      tgId,
      expiresAtMs: nowMs + LINK_UNLINK_TTL_MS,
    });
    return nonce;
  }

  function consumeLinkUnlinkNonce(nonce: string, tgId: bigint): boolean {
    const entry = linkUnlinkNonces.get(nonce);
    if (!entry) return false;
    linkUnlinkNonces.delete(nonce);
    if (now() >= entry.expiresAtMs) return false;
    return entry.tgId === tgId;
  }

  function linkCodeMessage(code: string): string {
    return (
      `🔗 <b>Your Discord link code</b>\n<code>${escapeTelegramHtml(code)}</code>\n\n` +
      `In Discord, run <code>/link code:${escapeTelegramHtml(code)}</code> within 5 minutes.`
    );
  }

  function linkCodeKeyboard(): CardButton[][] {
    return [
      [
        { text: "🔄 New Code", style: "primary", callbackData: "x:link:new" },
        { text: "❌ Cancel", style: "danger", callbackData: "x:link:cancel" },
      ],
    ];
  }

  async function handleLinkCommand(ctx: Context): Promise<void> {
    const from = ctx.from;
    if (!from) return;
    if (ctx.chat?.type !== "private" || ctx.chat?.id == null) {
      // Codes are DM-only; nudge the caller privately.
      await sendDm(
        ctx,
        "Open a private chat with me and run /link to get a Discord link code.",
      );
      return;
    }
    const tgId = BigInt(from.id);
    const user = await loadUser(tgId);
    if (!user?.walletPubkey) {
      await ctx.reply("Open /wallet to create or import a wallet first.");
      return;
    }
    if (user.discordId != null) {
      await ctx.api.sendMessage(
        ctx.chat.id,
        "🔗 <b>Discord linked</b>\nYour Discord account is linked to this wallet. Unlink to use a different Discord account.",
        {
          parse_mode: "HTML",
          reply_markup: toInlineKeyboard([
            [
              {
                text: "🔓 Unlink Discord",
                style: "danger",
                callbackData: "x:link:unlink",
              },
            ],
          ]),
        },
      );
      return;
    }
    const code = linkCodes.issue(tgId);
    await ctx.api.sendMessage(ctx.chat.id, linkCodeMessage(code), {
      parse_mode: "HTML",
      reply_markup: toInlineKeyboard(linkCodeKeyboard()),
    });
  }

  async function handleLinkNewCode(ctx: Context): Promise<void> {
    const from = ctx.from;
    const chatId = ctx.chat?.id;
    if (!from || chatId == null) return;
    const tgId = BigInt(from.id);
    const user = await loadUser(tgId);
    if (!user?.walletPubkey) {
      await ctx.reply("Open /wallet to create or import a wallet first.");
      return;
    }
    if (user.discordId != null) {
      await ctx.reply("Discord is already linked to this wallet.");
      return;
    }
    const code = linkCodes.issue(tgId);
    // Replace the previous link card (delete + resend; never edit cards here).
    const message = ctx.callbackQuery?.message;
    if (message) {
      try {
        await ctx.api.deleteMessage(chatId, message.message_id);
      } catch {
        // Already gone.
      }
    }
    await ctx.api.sendMessage(chatId, linkCodeMessage(code), {
      parse_mode: "HTML",
      reply_markup: toInlineKeyboard(linkCodeKeyboard()),
    });
  }

  async function handleLinkCancel(ctx: Context): Promise<void> {
    const chatId = ctx.chat?.id;
    const message = ctx.callbackQuery?.message;
    if (chatId != null && message) {
      try {
        await ctx.api.deleteMessage(chatId, message.message_id);
        return;
      } catch {
        // Fall through to a DM acknowledgement.
      }
    }
    await sendDm(ctx, "Cancelled.");
  }

  async function handleLinkUnlinkPrompt(ctx: Context): Promise<void> {
    const from = ctx.from;
    const chatId = ctx.chat?.id;
    if (!from || chatId == null) return;
    const tgId = BigInt(from.id);
    const user = await loadUser(tgId);
    if (!user || user.discordId == null) {
      await ctx.reply("No Discord account is linked.");
      return;
    }
    const nonce = issueLinkUnlinkNonce(tgId);
    const text =
      "⚠️ <b>Unlink Discord?</b>\nYour wallet, keys, and trade history are preserved.";
    const keyboard = toInlineKeyboard([
      [
        {
          text: "⚠️ Confirm Unlink",
          style: "danger",
          callbackData: `x:link:unlinkyes:${nonce}`,
        },
        {
          text: "← Cancel",
          style: "primary",
          callbackData: "x:link:cancel",
        },
      ],
    ]);
    // Replace the link card in place via delete + resend (no card editing here).
    const message = ctx.callbackQuery?.message;
    if (message) {
      try {
        await ctx.api.deleteMessage(chatId, message.message_id);
      } catch {
        // Already gone.
      }
    }
    await ctx.api.sendMessage(chatId, text, {
      parse_mode: "HTML",
      reply_markup: keyboard,
    });
  }

  async function handleLinkUnlinkConfirm(
    ctx: Context,
    nonce: string,
  ): Promise<void> {
    const from = ctx.from;
    const chatId = ctx.chat?.id;
    if (!from || chatId == null) return;
    const tgId = BigInt(from.id);
    if (!consumeLinkUnlinkNonce(nonce, tgId)) {
      await ctx.reply("This confirmation expired. Run /link again.");
      return;
    }
    if (!hasUpdate(deps.db)) {
      await ctx.reply("Unlinking is unavailable right now.");
      return;
    }
    try {
      await deps.db
        .update(users)
        .set({ discordId: null, updatedAt: new Date() })
        .where(eq(users.tgId, tgId));
    } catch {
      await ctx.reply("Unlinking failed. Please try again.");
      return;
    }
    const message = ctx.callbackQuery?.message;
    if (message) {
      try {
        await ctx.api.deleteMessage(chatId, message.message_id);
      } catch {
        // Already gone.
      }
    }
    await ctx.api.sendMessage(
      chatId,
      "✅ Discord unlinked. Your wallet is unchanged.",
    );
  }

  async function handleHelpCommand(ctx: Context): Promise<void> {
    const help =
      "⚡ <b>Wagenn help</b>\n" +
      "/wager &lt;code&gt; &lt;yes|no&gt; &lt;amount&gt; — place a wager (min $10)\n" +
      "/join &lt;code&gt; — post a market card in this chat\n" +
      "/wallet — create/import/manage your wallet\n" +
      "/portfolio — view positions &amp; balances\n" +
      "/cap &lt;usd&gt; — set your per-transaction cap\n" +
      (predictEnabled
        ? "/predict [query] — browse Jupiter prediction markets\n"
        : "") +
      "/create &lt;spec&gt; — create a market (operators). Examples:\n" +
      "  • XRP above 0.50 in 15m\n" +
      "  • XRP above 0.50 by Mon 15:00 UTC\n" +
      "  • PRICE_PYTH XRP ABOVE 0.50 2026-12-07\n" +
      "  • “Will Wagenn ship Phase 10?” 15m\n" +
      "/resolve &lt;code&gt; &lt;YES|NO&gt; — resolve a SOCIAL market (operators)\n" +
      "/link — link your Discord account\n" +
      "/help — this help";
    if (ctx.chat?.type === "private") {
      await ctx.reply(help, { parse_mode: "HTML" });
    } else {
      await sendDm(ctx, help.replace(/<[^>]+>/g, ""));
    }
  }

  async function handleJoinCommand(
    ctx: Context,
    rawArgs?: string,
  ): Promise<void> {
    if (!ctx.chat) return;
    const rawMatch =
      rawArgs ?? (typeof ctx.match === "string" ? ctx.match : "");
    const tokens = rawMatch.trim().split(/\s+/).filter(Boolean);
    const code = tokens[0] ?? "";
    if (!code) {
      await ctx.reply("Usage: /join WGN-XXXX [cohost] [amountUsd]");
      return;
    }
    const wantsCohost = tokens
      .slice(1)
      .some((token) => /^(cohost|co-host|tier1)$/i.test(token));

    const market = await loadMarket(code);
    if (!market) {
      await ctx.reply("Unknown market code.");
      return;
    }

    let joinTier: "ORIGIN" | "CO_HOST" | "MIRROR" = "MIRROR";
    let adminFeeUnlocked = false;
    let lpDepositedUsdcE6 = 0n;
    let statusNote = "";
    let cohostUserId: string | null = null;
    let cohostWallet: string | null = null;

    if (wantsCohost) {
      // Parse the optional Co-Host tranche (default $1 under dev caps / $25).
      const amountToken = tokens
        .slice(1)
        .find((token) => /^\$?\d/.test(token));
      const defaultAmount = config.devSafetyCaps
        ? 1_000_000n
        : 25_000_000n;
      const amountUsdcE6 = amountToken
        ? parseUsdcAmount(amountToken)
        : defaultAmount;
      if (!amountUsdcE6) {
        await ctx.reply(
          "Co-Host amount must be a positive USDC value with at most 6 decimals.",
        );
        return;
      }
      if (amountUsdcE6 < SAFETY_LIMITS.MIN_WAGER_USDC_E6) {
        await ctx.reply("Co-Host liquidity must be at least $1.00 USDC.");
        return;
      }
      if (
        config.devSafetyCaps &&
        amountUsdcE6 > DEV_SAFETY_CAPS.MAX_SEED_USDC_E6
      ) {
        await ctx.reply(
          `Co-Host liquidity exceeds the $${Number(DEV_SAFETY_CAPS.MAX_SEED_USDC_E6) / 1_000_000} dev cap.`,
        );
        return;
      }

      if (!deps.depositLiquidity) {
        // No executor wired (pre-Stage-B / unit harness): record only the
        // requested tier — never unlock admin fees or a deposit that did not
        // happen. The live-wired path below enforces `executed === true`.
        joinTier = "CO_HOST";
      } else {
        const from = ctx.from;
        const user = from ? await loadUser(BigInt(from.id)) : null;
        if (!user) {
          await ctx.reply(
            "Open /wallet in DM to create or import a wallet before Co-Hosting.",
          );
          return;
        }
        if (amountUsdcE6 > user.maxTxUsdcE6) {
          await ctx.reply(
            `Co-Host amount exceeds your per-transaction cap (${formatUsdc(user.maxTxUsdcE6)}).`,
          );
          return;
        }
        let deposit: { executed: boolean; signature?: string | null; reason?: string };
        try {
          deposit = await deps.depositLiquidity({
            userId: user.id,
            marketPda: market.marketPda,
            shortCode: market.shortCode,
            chatId: String(ctx.chat.id),
            amountUsdcE6,
            idempotencyKey: `cohost:${ctx.update.update_id}:${ctx.message?.message_id ?? ""}`,
          });
        } catch (error) {
          logSafeError(logger, "telegram: join cohost deposit failed", error, {
            userId: user.id,
            marketPda: market.marketPda,
          });
          deposit = { executed: false, reason: "deposit failed" };
        }
        if (deposit.executed && deposit.signature) {
          joinTier = "CO_HOST";
          adminFeeUnlocked = true;
          lpDepositedUsdcE6 = amountUsdcE6;
          cohostUserId = user.id;
          cohostWallet = user.walletPubkey ?? null;
        } else {
          // Fail closed: do not grant Co-Host/admin-fee unlock without a deposit.
          joinTier = "MIRROR";
          statusNote =
            `<blockquote>Co-Host liquidity deposit was not executed${deposit.reason ? ` (${escapeTelegramHtml(deposit.reason)})` : ""}.</blockquote>\n\n` +
            `Joined as a mirror instead.\nUse /join ${escapeTelegramHtml(market.shortCode)} for a mirror card.`;
        }
      }
    }

    // Preserve a higher existing tier/unlock when a plain mirror join arrives,
    // and set the deposit total absolutely (avoids double-counting the
    // two-phase insert-then-card upsert).
    const existing = await loadExistingSyndication(ctx, market.marketPda);
    let effectiveTier: "ORIGIN" | "CO_HOST" | "MIRROR" = joinTier;
    if (
      existing &&
      (existing.joinTier === "ORIGIN" || existing.joinTier === "CO_HOST") &&
      joinTier === "MIRROR"
    ) {
      effectiveTier = existing.joinTier;
    }
    const effectiveAdminUnlocked =
      adminFeeUnlocked || existing?.adminFeeUnlocked === true;
    const effectiveLpDeposited =
      (existing?.lpDepositedUsdcE6 ?? 0n) + lpDepositedUsdcE6;

    // Persist the syndication target first, then post the card and store its id.
    const adminFields =
      wantsCohost && joinTier === "CO_HOST"
        ? { adminUserId: cohostUserId, adminWallet: cohostWallet }
        : {};
    await upsertSyndication(ctx, market, {
      joinTier: effectiveTier,
      adminFeeUnlocked: effectiveAdminUnlocked,
      lpDepositedUsdcE6: effectiveLpDeposited,
      ...adminFields,
    });
    const model = await buildCardModelForChat(market, ctx.chat.id);
    const sent = await sendCard(ctx, model);
    if (sent) {
      await upsertSyndication(ctx, market, {
        joinTier: effectiveTier,
        adminFeeUnlocked: effectiveAdminUnlocked,
        lpDepositedUsdcE6: effectiveLpDeposited,
        ...adminFields,
        cardMessageId: String(sent.messageId),
        renderedBps: sent.renderedBps,
      });
    }
    // P2.5-B2: no separate mirror chatter below the card. Keep error/honest
    // Co-Host receipts only.
    if (statusNote.length > 0) {
      await ctx.reply(statusNote, { parse_mode: "HTML" });
    } else if (effectiveTier === "CO_HOST") {
      await ctx.reply(`Joined ${market.shortCode} as a Co-Host.`);
    }
  }

  /** `/resolve <code> YES|NO` — shared SOCIAL resolution, fail-closed. */
  async function handleResolveCommand(
    ctx: Context,
    rawArgs?: string,
  ): Promise<void> {
    if (!ctx.chat) return;
    const from = ctx.from;
    if (!from) return;
    const raw =
      rawArgs ?? (typeof ctx.match === "string" ? ctx.match : "");
    const tokens = raw.trim().split(/\s+/).filter(Boolean);
    const code = tokens[0] ?? "";
    const sideRaw = (tokens[1] ?? "").toUpperCase();
    if (!code || (sideRaw !== "YES" && sideRaw !== "NO")) {
      await ctx.reply("Usage: /resolve <code> YES|NO");
      return;
    }
    const winningSide: "YES" | "NO" = sideRaw;
    const operatorIds = (
      deps.operatorUserIds ?? resolveOperatorUserIds(config).operatorUserIds
    ).map((value) => String(value));

    let result: ResolveSocialMarketResult;
    try {
      if (deps.resolveSocialMarket) {
        result = await deps.resolveSocialMarket({
          platformUserId: String(from.id),
          shortCode: code,
          winningSide,
          operatorIds,
        });
      } else {
        if (!hasSelect(deps.db)) {
          await ctx.reply("Resolution is unavailable right now.");
          return;
        }
        result = await defaultResolveSocialMarket({
          db: deps.db,
          config,
          connection: deps.connection,
          platform: "TELEGRAM",
          platformUserId: BigInt(from.id),
          operatorIds,
          shortCode: code,
          winningSide,
          client: deps.pmammClient,
        });
      }
    } catch (error) {
      if (error instanceof OperatorDisabledError) {
        await ctx.reply(
          "Market resolution is disabled (AUTHORITY_OPS_ENABLED=false).",
        );
        return;
      }
      logSafeError(logger, "telegram: resolve failed", error, {
        shortCode: code,
      });
      await ctx.reply("Resolution failed. Please try again.");
      return;
    }

    if (result.ok) {
      const proof = result.signature
        ? `\nTx: https://solscan.io/tx/${result.signature}`
        : "";
      await ctx.reply(
        `✅ Resolved ${result.shortCode} as ${result.winningSide}.${proof}`,
      );
      return;
    }
    await ctx.reply(result.message);
  }

  async function handlePortfolioCommand(ctx: Context): Promise<void> {
    if (ctx.chat?.type !== "private" || !ctx.from) {
      await sendDm(ctx, "Open /portfolio in a private chat with me.");
      return;
    }
    const user = await loadUser(BigInt(ctx.from.id));
    if (!user) {
      await ctx.reply("Open /wallet in DM to create or import a wallet first.");
      return;
    }
    const summary = await loadPortfolioSummary(user);
    const keyboard =
      summary.buttons.length > 0
        ? toInlineKeyboard(summary.buttons)
        : undefined;
    await ctx.reply(summary.text, {
      parse_mode: "HTML",
      ...(keyboard ? { reply_markup: keyboard } : {}),
    });
  }

  async function handleCapCommand(
    ctx: Context,
    rawArgs?: string,
  ): Promise<void> {
    if (ctx.chat?.type !== "private" || !ctx.from) {
      await sendDm(ctx, "Open /cap in a private chat with me.");
      return;
    }
    const raw =
      rawArgs ?? (typeof ctx.match === "string" ? ctx.match : "");
    const parsed = parseUsdcAmount(raw);
    if (!parsed) {
      await ctx.reply(CAP_USAGE_HTML, { parse_mode: "HTML" });
      return;
    }
    if (parsed < SAFETY_LIMITS.MIN_WAGER_USDC_E6) {
      await ctx.reply("Your per-transaction cap must be at least $1.00.");
      return;
    }
    const cap =
      parsed > MAX_TX_CAP_USDC_E6 ? MAX_TX_CAP_USDC_E6 : parsed;
    if (!hasUpdate(deps.db)) {
      await ctx.reply("Cap updates are unavailable right now.");
      return;
    }
    try {
      await deps.db
        .update(users)
        .set({ maxTxUsdcE6: cap, updatedAt: new Date() })
        .where(eq(users.tgId, BigInt(ctx.from.id)));
      await ctx.reply(`✅ Per-transaction cap set to ${formatUsdc(cap)}.`);
    } catch {
      await ctx.reply("Cap update failed. Please try again.");
    }
  }

  /**
   * Text-command fallback for transports/tests whose updates omit the
   * `bot_command` entity. Real Telegram updates match `bot.command` first, so
   * this only runs when grammY's command filter does not.
   */
  async function dispatchCommand(
    ctx: Context,
    text: string,
  ): Promise<boolean> {
    const match =
      /^\/([A-Za-z0-9_]+)(?:@[A-Za-z0-9_]+)?(?:\s+([\s\S]*))?$/.exec(
        text.trim(),
      );
    if (!match) return false;
    const name = (match[1] ?? "").toLowerCase();
    const args = match[2] ?? "";
    switch (name) {
      case "start":
        await handleStartCommand(ctx);
        return true;
      case "wallet":
        await handleWalletCommand(ctx);
        return true;
      case "portfolio":
        await handlePortfolioCommand(ctx);
        return true;
      case "predict":
        // Always consumed here so flag-off `/predict` never falls through to
        // the DM key-import parser.
        await handlePredictCommand(ctx, args);
        return true;
      case "cap":
        await handleCapCommand(ctx, args);
        return true;
      case "create":
        await handleCreateCommand(ctx, args);
        return true;
      case "wager":
        await handleWagerCommand(ctx, args);
        return true;
      case "join":
        await handleJoinCommand(ctx, args);
        return true;
      case "resolve":
        await handleResolveCommand(ctx, args);
        return true;
      case "help":
        await handleHelpCommand(ctx);
        return true;
      case "link":
        await handleLinkCommand(ctx);
        return true;
      default:
        return false;
    }
  }

  // ---- registration -------------------------------------------------------

  bot.command("start", handleStartCommand);
  bot.command("wallet", handleWalletCommand);
  bot.command("portfolio", handlePortfolioCommand);
  if (predictEnabled) {
    bot.command("predict", (ctx) => handlePredictCommand(ctx));
  }
  bot.command("cap", (ctx) => handleCapCommand(ctx));
  bot.command("create", (ctx) => handleCreateCommand(ctx));
  bot.command("wager", (ctx) => handleWagerCommand(ctx));
  bot.command("join", (ctx) => handleJoinCommand(ctx));
  bot.command("resolve", (ctx) => handleResolveCommand(ctx));
  bot.command("help", handleHelpCommand);
  bot.command("link", handleLinkCommand);
  bot.on("message:text", async (ctx) => {
    const text = ctx.message?.text ?? "";
    if (text.startsWith("/")) {
      await dispatchCommand(ctx, text);
      return;
    }
    if (ctx.chat?.type !== "private") return;
    // Dispatch persistent reply-tray taps BEFORE key parsing so tray taps are
    // never deleted/parsed as key material.
    if (await handleDmTrayTap(ctx, text)) return;
    // Phase 14: a numeric Co-Host amount is consumed here — BEFORE import key
    // parsing — and non-numeric input stays in the amount prompt (never import).
    if (await handleCohostAmountText(ctx, text)) return;
    await handleImportText(ctx, text);
  });
  bot.on("message:document", handleImportDocument);
  bot.on("callback_query:data", handleCallback);

  bot.catch((error) => {
    // Only redacted, structured fields — never the raw update payload.
    try {
      logger?.error?.(
        "telegram update failed",
        JSON.stringify(describeTelegramError(error)),
      );
    } catch {
      // Logging must never throw.
    }
  });

  // Command list, built once. `is_ephemeral` advertises in-thread privacy on
  // Bot API servers that support it; the standard variant is the 400 fallback.
  const commandsWithEphemeral: BotCommand[] = [
    {
      command: "wager",
      description: "Place a wager (min $10)",
      is_ephemeral: true,
    },
    { command: "join", description: "Post a market card by code" },
    {
      command: "wallet",
      description: "Open your private wallet",
      is_ephemeral: true,
    },
    {
      command: "portfolio",
      description: "View positions & balances",
      is_ephemeral: true,
    },
    ...(predictEnabled
      ? [
          {
            command: "predict",
            description: "Browse Jupiter prediction markets",
            is_ephemeral: true,
          },
        ]
      : []),
    {
      command: "cap",
      description: "Set your per-transaction USDC cap",
      is_ephemeral: true,
    },
    { command: "create", description: "Create a market (operator)" },
    { command: "resolve", description: "Resolve a market (operator)" },
    {
      command: "help",
      description: "Show the command cheat-sheet",
      is_ephemeral: true,
    },
    {
      command: "link",
      description: "Link your Discord account",
      is_ephemeral: true,
    },
  ];
  const standardCommands: BotCommand[] = commandsWithEphemeral.map(
    (command) => ({
      command: command.command,
      description: command.description,
    }),
  );

  const REGISTRATION_TIMEOUT_MS = 10_000;
  let commandsRegistered = false;
  let registrationInFlight: Promise<void> | null = null;

  // Idempotent + retryable: a failed attempt clears the in-flight guard and
  // leaves `commandsRegistered` false, so the next call tries again.
  const registerCommands = async (): Promise<void> => {
    if (commandsRegistered) return;
    if (registrationInFlight) return registrationInFlight;
    registrationInFlight = (async () => {
      try {
        await bot.api.setMyCommands(commandsWithEphemeral);
        commandsRegistered = true;
        logger?.info?.("telegram commands registered", {
          count: commandsWithEphemeral.length,
        });
        return;
      } catch (error) {
        // Older Bot API servers reject `is_ephemeral`. Retry once without it;
        // only fail (and stay retryable) if BOTH attempts fail.
        try {
          await bot.api.setMyCommands(standardCommands);
          commandsRegistered = true;
          logger?.warn?.(
            "telegram commands registered without ephemeral support",
            JSON.stringify(describeTelegramError(error)),
          );
          return;
        } catch (fallbackError) {
          logger?.error?.(
            "telegram command registration failed",
            JSON.stringify(describeTelegramError(fallbackError)),
          );
          throw fallbackError;
        }
      } finally {
        registrationInFlight = null;
      }
    })();
    return registrationInFlight;
  };

  // Boot-time registration for BOTH polling and webhook modes. Bounded so a
  // Telegram API outage cannot hang startup; the failure is logged and ignored.
  const start = async (): Promise<void> => {
    try {
      await withPredictTimeout(registerCommands(), REGISTRATION_TIMEOUT_MS);
    } catch (error) {
      logger?.warn?.(
        "telegram command registration at boot failed",
        JSON.stringify(describeTelegramError(error)),
      );
    }
  };

  const originalInit = bot.init.bind(bot);
  (bot as unknown as {
    init: (signal?: AbortSignal) => Promise<unknown>;
  }).init = async (signal?: AbortSignal) => {
    const info = await originalInit(signal as never);
    // Keep init working for polling/tests; registration is idempotent and its
    // failure is already logged, so never fail init because of it.
    try {
      await registerCommands();
    } catch {
      // Retried later / logged inside registerCommands.
    }
    return info;
  };

  return { bot, nonceStore, registerCommands, start };
}
