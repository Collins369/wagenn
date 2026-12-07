/**
 * 3-tier priority card broadcaster — the SOLE owner of live card edits.
 *
 * Trade handlers mark syndications `is_dirty`; this worker flushes with a
 * Hot 5s / Warm 20s / Idle 60s cadence, abiding `message is not modified`,
 * `429` per-chat + global backoff, and `403` kicked-chat pruning that NEVER
 * blocks fan-out to healthy sibling chats.
 */
import { desc, eq, inArray, sql } from "drizzle-orm";
import { ChannelType, MessageFlags } from "discord-api-types/v10";

import type { Database } from "../db";
import { groupSyndications, lpPositions, markets } from "../db/schema";
import {
  resolveCreatorName,
  resolveUsernameHandle,
  type CardButton,
  type CardStatus,
} from "../bots/cardRenderer";
import { getPoolState, priceBpsFromPoolState } from "../core/poolCache";

// ---------------------------------------------------------------------------
// Tier + policy
// ---------------------------------------------------------------------------

export type BroadcastTier = "HOT" | "WARM" | "IDLE";

export interface TierPolicy {
  readonly intervalMs: number;
  readonly minDeltaBps: number;
}

const TIER_POLICY: Record<BroadcastTier, TierPolicy> = {
  HOT: { intervalMs: 5_000, minDeltaBps: 100 },
  WARM: { intervalMs: 20_000, minDeltaBps: 200 },
  IDLE: { intervalMs: 60_000, minDeltaBps: 500 },
};

/** Derive the chat tier from its last activity timestamp. */
export function tierFor(
  lastActivityAt: number | Date | null | undefined,
  nowMs = Date.now(),
): BroadcastTier {
  if (lastActivityAt == null) return "IDLE";
  const ts =
    lastActivityAt instanceof Date ? lastActivityAt.getTime() : lastActivityAt;
  if (!Number.isFinite(ts)) return "IDLE";
  const age = nowMs - ts;
  if (age < 5 * 60_000) return "HOT";
  if (age < 60 * 60_000) return "WARM";
  return "IDLE";
}

/** Exact flush interval + minimum bps delta for a tier. */
export function tierPolicy(tier: BroadcastTier): TierPolicy {
  return TIER_POLICY[tier];
}

export interface ShouldFlushInput {
  readonly tier: BroadcastTier;
  readonly lastRenderedBps: number | null;
  readonly liveBps: number;
  readonly lastEditedAtMs: number | null;
  readonly nowMs: number;
  readonly statusChanged?: boolean;
  readonly terminal?: boolean;
  readonly manualRefresh?: boolean;
}

/**
 * Decide whether a card should be re-rendered right now. Status changes,
 * terminal statuses and manual refreshes always win; otherwise the tier's
 * interval and bps delta both gate the flush.
 */
export function shouldFlush(input: ShouldFlushInput): boolean {
  if (input.statusChanged || input.terminal || input.manualRefresh) {
    return true;
  }
  if (input.lastRenderedBps == null) return true;
  const policy = tierPolicy(input.tier);
  if (
    input.lastEditedAtMs != null &&
    input.nowMs - input.lastEditedAtMs < policy.intervalMs
  ) {
    return false;
  }
  return Math.abs(input.liveBps - input.lastRenderedBps) >= policy.minDeltaBps;
}

// ---------------------------------------------------------------------------
// Telegram edit error classification
// ---------------------------------------------------------------------------

export type TelegramEditErrorKind =
  | "MESSAGE_NOT_MODIFIED"
  | "RETRY_AFTER"
  | "CHAT_GONE"
  | "BAD_REQUEST"
  | "PERMANENT"
  | "TRANSIENT"
  | "UNKNOWN";

export interface TelegramEditErrorClassification {
  readonly kind: TelegramEditErrorKind;
  readonly retryAfterSec?: number;
  readonly global?: boolean;
}

interface TelegramLikeError {
  error_code?: number;
  status?: number;
  statusCode?: number;
  description?: string;
  message?: string;
  parameters?: { retry_after?: number };
  global?: boolean;
}

function retryAfterFromDescription(description: string): number | undefined {
  const match = /retry after (\d+)/i.exec(description);
  return match ? Number(match[1]) : undefined;
}

/** Map a thrown Telegram edit error into an actionable class. */
export function classifyTelegramEditError(
  error: unknown,
): TelegramEditErrorClassification {
  if (!error || typeof error !== "object") {
    return { kind: "UNKNOWN" };
  }
  const candidate = error as TelegramLikeError;
  const code = candidate.error_code ?? candidate.status ?? candidate.statusCode;
  const description = `${candidate.description ?? ""} ${candidate.message ?? ""}`;

  if (code === 429) {
    const retryAfterSec =
      candidate.parameters?.retry_after ??
      retryAfterFromDescription(description) ??
      1;
    return {
      kind: "RETRY_AFTER",
      retryAfterSec,
      global: candidate.global === true,
    };
  }
  if (code === 400 && /message is not modified/i.test(description)) {
    return { kind: "MESSAGE_NOT_MODIFIED" };
  }
  if (code === 403) {
    return { kind: "CHAT_GONE" };
  }
  if (
    code === 400 &&
    /(message to edit not found|message can't be edited|cannot be edited)/i.test(
      description,
    )
  ) {
    return { kind: "CHAT_GONE" };
  }
  if (code === 400) {
    return { kind: "BAD_REQUEST" };
  }
  if (code === 401 || code === 404) {
    return { kind: "PERMANENT" };
  }
  if (typeof code === "number" && code >= 500) {
    return { kind: "TRANSIENT" };
  }
  if (code === undefined) {
    // Transport / network errors without a Telegram error code.
    return { kind: "TRANSIENT" };
  }
  return { kind: "UNKNOWN" };
}

// ---------------------------------------------------------------------------
// Discord edit error classification + adapter
// ---------------------------------------------------------------------------

/** Reason a Discord card edit was intentionally skipped (never retried). */
export type DiscordEditSkipReason = "ANNOUNCEMENT" | "CROSSPOSTED";

/**
 * Thrown by the Discord adapter when a card must NOT be edited because it lives
 * in a `GuildAnnouncement` channel or is already crossposted (Discord `20022`).
 */
export class DiscordEditSkippedError extends Error {
  readonly reason: DiscordEditSkipReason;
  constructor(reason: DiscordEditSkipReason) {
    super(`Discord card edit skipped (${reason})`);
    this.name = "DiscordEditSkippedError";
    this.reason = reason;
  }
}

export type DiscordEditErrorKind =
  | "PUBLISHED"
  | "OLD_THROTTLED"
  | "CHAT_GONE"
  | "RETRY_AFTER"
  | "TRANSIENT";

export interface DiscordEditErrorClassification {
  readonly kind: DiscordEditErrorKind;
  readonly retryAfterSec?: number;
}

interface DiscordLikeError {
  code?: number;
  status?: number;
  httpStatus?: number;
  retryAfter?: number;
  retry_after?: number;
}

/**
 * Map a thrown Discord edit error into an actionable class:
 *   - `DiscordEditSkippedError` / `code === 20022` → PUBLISHED (skip, keep card)
 *   - `code === 30046` → OLD_THROTTLED (skip, never prune, no dirty loop)
 *   - `code ∈ {10008,10003,50001,50013}` → CHAT_GONE (prune card id only)
 *   - HTTP `429` / `retry_after` → RETRY_AFTER (per-chat + global backoff)
 *   - anything else → TRANSIENT (keep dirty for retry)
 */
export function classifyDiscordEditError(
  error: unknown,
): DiscordEditErrorClassification {
  if (error instanceof DiscordEditSkippedError) {
    return { kind: "PUBLISHED" };
  }
  if (!error || typeof error !== "object") {
    return { kind: "TRANSIENT" };
  }
  const candidate = error as DiscordLikeError;
  const code = candidate.code;

  if (code === 20022) return { kind: "PUBLISHED" };
  if (code === 30046) return { kind: "OLD_THROTTLED" };
  if (
    code === 10008 ||
    code === 10003 ||
    code === 50001 ||
    code === 50013
  ) {
    return { kind: "CHAT_GONE" };
  }
  if (candidate.status === 429 || candidate.httpStatus === 429 || code === 429) {
    const retryAfterSec =
      candidate.retry_after ??
      candidate.retryAfter ??
      1;
    return {
      kind: "RETRY_AFTER",
      retryAfterSec: Number.isFinite(retryAfterSec)
        ? Math.max(1, Math.ceil(retryAfterSec))
        : 1,
    };
  }
  return { kind: "TRANSIENT" };
}

/** Full card embed forwarded verbatim to a platform edit API (Discord). */
export interface CardEmbed {
  readonly title: string;
  readonly description: string;
  readonly color: number;
}

/** Minimal Discord API surface needed to safely edit (or skip) a card. */
export interface DiscordEditMessageParams {
  readonly channelId: string;
  readonly messageId: string;
  readonly text: string;
  readonly buttons?: CardButton[][];
  /** Card short code, used to build the in-place embed title. */
  readonly shortCode?: string;
  /** Explicit embed override (otherwise built from `text` + `shortCode`). */
  readonly embed?: CardEmbed;
}

export interface DiscordCardApi {
  editMessage(params: DiscordEditMessageParams): Promise<unknown>;
  /** Discord `ChannelType` for the channel, or `undefined` when unknown. */
  getChannelType(channelId: string): Promise<number | undefined>;
  /** Whether the message carries the `MessageFlags.Crossposted` (1) bitflag. */
  isCrossposted(channelId: string, messageId: string): Promise<boolean>;
}

/**
 * Discord card adapter. Before editing, refuses to touch cards in
 * `GuildAnnouncement` channels or already-crossposted messages (Discord `20022`)
 * by throwing `DiscordEditSkippedError`, so the broadcaster marks them rendered
 * and never loops on an un-editable message.
 *
 * The target's `shortCode` is forwarded so `editMessage` can rebuild the embed
 * title and update the embed (rather than only `content`) in place.
 */
export function createDiscordCardAdapter(api: DiscordCardApi): CardEditAdapter {
  return {
    platform: "DISCORD",
    async editCard(target, text, buttons, embed) {
      const channelType = await api.getChannelType(target.chatId);
      if (channelType === ChannelType.GuildAnnouncement) {
        throw new DiscordEditSkippedError("ANNOUNCEMENT");
      }
      const messageId = target.cardMessageId ?? "";
      if (await api.isCrossposted(target.chatId, String(messageId))) {
        throw new DiscordEditSkippedError("CROSSPOSTED");
      }
      await api.editMessage({
        channelId: target.chatId,
        messageId: String(messageId),
        text,
        buttons,
        shortCode: target.shortCode,
        // Preserve the freshly rendered embed (title/description/colour) so the
        // in-place edit matches `/join` instead of rebuilding a `⚡ CODE` title.
        ...(embed ? { embed } : {}),
      });
    },
  };
}

/** True when the crosspost bitflag is set (exported for `discord.ts`). */
export function isCrosspostedFlag(flagsValue: number | undefined): boolean {
  if (typeof flagsValue !== "number") return false;
  return (flagsValue & MessageFlags.Crossposted) === MessageFlags.Crossposted;
}

// ---------------------------------------------------------------------------
// Broadcaster
// ---------------------------------------------------------------------------

export interface BroadcastTarget {
  readonly marketPda: string;
  readonly platform: "TELEGRAM" | "DISCORD";
  readonly chatId: string;
  readonly cardMessageId: string | null;
  readonly lastRenderedBps: number | null;
  readonly lastActivityAt: number | Date;
  readonly lastEditedAtMs: number | null;
  readonly isDirty: boolean;
  /**
   * Millisecond timestamp when the Discord card message was first created; used
   * for the Discord error `30046` (>1h-old edit throttle) guard.
   */
  readonly cardCreatedAtMs?: number | null;
  /** Optional card-render fields (populated by the Postgres repository). */
  readonly syndicationId?: string;
  readonly liveBps?: number;
  readonly status?: CardStatus;
  readonly shortCode?: string;
  readonly question?: string;
  readonly poolUsdcE6?: bigint;
  readonly volumeUsdcE6?: bigint;
  readonly uniqueTraders?: number;
  readonly chatCount?: number;
  readonly expiryTs?: bigint;
  readonly presetAsset?: "USDC" | "SOL";
  readonly asset?: "USDC" | "SOL";
  readonly devSafetyCaps?: boolean;
  readonly winningSide?: "YES" | "NO" | null;
  readonly resolver?:
    | { readonly kind: "AUTO" }
    | { readonly kind: "ADMIN"; readonly handle: string };
  readonly creatorName?: string | null;
  readonly cohostName?: string | null;
  readonly isCohosted?: boolean;
  /** Phase 14 — distinct active `lp_positions` users (`Co-hosts: N`). */
  readonly cohostCount?: number;
  readonly statusChanged?: boolean;
  readonly manualRefresh?: boolean;
}

/** A rendered card payload: legacy text-only or text + inline buttons + embed. */
export type CardRenderResult =
  | string
  | {
      readonly text: string;
      readonly buttons?: CardButton[][];
      /** Full platform embed (Discord) forwarded verbatim on in-place edits. */
      readonly embed?: CardEmbed;
    };

export interface BroadcastLogger {
  trace?: (...args: unknown[]) => void;
  debug?: (...args: unknown[]) => void;
  info?: (...args: unknown[]) => void;
  warn?: (...args: unknown[]) => void;
  error?: (...args: unknown[]) => void;
  fatal?: (...args: unknown[]) => void;
}

export interface BroadcastFlushResult {
  edited: number;
  skipped: number;
  gone: number;
  failed: number;
}

export interface CardBroadcasterOptions {
  readonly loadTargets: () => Promise<BroadcastTarget[]>;
  readonly renderCard: (target: BroadcastTarget) => CardRenderResult;
  readonly editCard: (
    target: BroadcastTarget,
    text: string,
    buttons?: CardButton[][],
    embed?: CardEmbed,
  ) => Promise<unknown>;
  readonly markRendered: (target: BroadcastTarget) => Promise<void>;
  readonly markGone: (target: BroadcastTarget) => Promise<void>;
  readonly markDirty: (target: BroadcastTarget) => Promise<void>;
  readonly now?: () => number;
  readonly logger?: BroadcastLogger;
  readonly tickIntervalMs?: number;
}

type Outcome = "edited" | "skipped" | "gone" | "failed";

export class CardBroadcaster {
  private readonly options: CardBroadcasterOptions;
  private readonly now: () => number;
  private readonly tickIntervalMs: number;
  private running = false;
  private timer?: ReturnType<typeof setInterval>;
  private ticking = false;

  private globalBackoffUntil = 0;
  private readonly chatBackoff = new Map<string, number>();
  private readonly refreshRequests = new Set<string>();

  constructor(options: CardBroadcasterOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.tickIntervalMs = options.tickIntervalMs ?? 2_000;
  }

  /** One fan-out pass. Honors per-chat and global 429 backoff windows. */
  async flushOnce(nowMs = this.now()): Promise<BroadcastFlushResult> {
    const result: BroadcastFlushResult = {
      edited: 0,
      skipped: 0,
      gone: 0,
      failed: 0,
    };
    if (this.ticking) return result;
    this.ticking = true;
    try {
      const targets = await this.options.loadTargets();
      if (nowMs < this.globalBackoffUntil) {
        result.skipped = targets.length;
        return result;
      }

      const outcomes = await Promise.allSettled(
        targets.map((target) => this.process(target, nowMs)),
      );
      for (const settled of outcomes) {
        const outcome: Outcome =
          settled.status === "fulfilled" ? settled.value : "failed";
        if (outcome === "edited") result.edited += 1;
        else if (outcome === "gone") result.gone += 1;
        else if (outcome === "skipped") result.skipped += 1;
        else result.failed += 1;
      }
      return result;
    } finally {
      this.ticking = false;
    }
  }

  /** Alias of `flushOnce` for callers that prefer a tick phrasing. */
  async tickOnce(nowMs = this.now()): Promise<BroadcastFlushResult> {
    return this.flushOnce(nowMs);
  }

  /** Manually force a refresh of a syndication on the next pass. */
  requestRefresh(target: BroadcastTarget): void {
    const key = this.targetKey(target);
    this.refreshRequests.add(key);
    void this.options.markDirty(target).catch(() => undefined);
    if (target.syndicationId) {
      this.refreshRequests.add(target.syndicationId);
    }
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.timer = setInterval(() => {
      // DB outages / render failures must never become unhandled rejections.
      void this.flushOnce().catch((error) => {
        this.options.logger?.warn?.("broadcaster: flush failed", error);
      });
    }, this.tickIntervalMs);
    (this.timer as { unref?: () => void }).unref?.();
  }

  stop(): void {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  private targetKey(target: BroadcastTarget): string {
    return target.syndicationId ?? `${target.platform}:${target.chatId}`;
  }

  private async process(
    target: BroadcastTarget,
    nowMs: number,
  ): Promise<Outcome> {
    const chatKey = `${target.platform}:${target.chatId}`;
    const chatUntil = this.chatBackoff.get(chatKey) ?? 0;
    if (nowMs < chatUntil) return "skipped";

    if (!target.cardMessageId) return "skipped";

    let tier = tierFor(target.lastActivityAt, nowMs);
    // Discord error `30046`: messages older than 1h get throttled/refused on
    // edit, so force the slowest tier. terminal/manualRefresh still bypass via
    // shouldFlush below.
    if (
      target.platform === "DISCORD" &&
      target.cardCreatedAtMs != null &&
      nowMs - target.cardCreatedAtMs >= 3_600_000
    ) {
      tier = "IDLE";
    }
    const liveBps =
      typeof target.liveBps === "number"
        ? target.liveBps
        : (target.lastRenderedBps ?? 0);
    const manualRefresh =
      this.refreshRequests.has(this.targetKey(target)) ||
      target.manualRefresh === true;
    const terminal =
      target.status === "RESOLVED" || target.status === "REFUNDED";

    const flush = shouldFlush({
      tier,
      lastRenderedBps: target.lastRenderedBps,
      liveBps,
      lastEditedAtMs: target.lastEditedAtMs,
      nowMs,
      statusChanged: target.statusChanged,
      terminal,
      manualRefresh,
    });
    if (!flush) return "skipped";

    const rendered = this.options.renderCard(target);
    const text = typeof rendered === "string" ? rendered : rendered.text;
    const buttons = typeof rendered === "string" ? undefined : rendered.buttons;
    const embed = typeof rendered === "string" ? undefined : rendered.embed;
    try {
      await this.options.editCard(target, text, buttons, embed);
      await this.options.markRendered(target);
      this.refreshRequests.delete(this.targetKey(target));
      return "edited";
    } catch (error) {
      if (target.platform === "DISCORD") {
        return this.handleDiscordError(target, chatKey, nowMs, error);
      }
      const classified = classifyTelegramEditError(error);
      switch (classified.kind) {
        case "MESSAGE_NOT_MODIFIED":
          await this.options.markRendered(target).catch(() => undefined);
          this.refreshRequests.delete(this.targetKey(target));
          return "skipped";
        case "CHAT_GONE":
          await this.options.markGone(target).catch(() => undefined);
          this.refreshRequests.delete(this.targetKey(target));
          return "gone";
        case "RETRY_AFTER": {
          const delayMs = (classified.retryAfterSec ?? 1) * 1_000;
          this.chatBackoff.set(chatKey, nowMs + delayMs);
          if (classified.global) {
            this.globalBackoffUntil = Math.max(
              this.globalBackoffUntil,
              nowMs + delayMs,
            );
          }
          return "skipped";
        }
        default:
          await this.options.markDirty(target).catch(() => undefined);
          return "failed";
      }
    }
  }

  /** Discord-specific error handling (kept separate from Telegram semantics). */
  private async handleDiscordError(
    target: BroadcastTarget,
    chatKey: string,
    nowMs: number,
    error: unknown,
  ): Promise<Outcome> {
    const classified = classifyDiscordEditError(error);
    switch (classified.kind) {
      case "PUBLISHED":
      case "OLD_THROTTLED":
        // Crossposted/announcement cards and >1h-old cards cannot be edited:
        // mark rendered and skip forever (never prune, never dirty-loop).
        await this.options.markRendered(target).catch(() => undefined);
        this.refreshRequests.delete(this.targetKey(target));
        return "skipped";
      case "CHAT_GONE":
        await this.options.markGone(target).catch(() => undefined);
        this.refreshRequests.delete(this.targetKey(target));
        return "gone";
      case "RETRY_AFTER": {
        const delayMs = (classified.retryAfterSec ?? 1) * 1_000;
        this.chatBackoff.set(chatKey, nowMs + delayMs);
        return "skipped";
      }
      default:
        await this.options.markDirty(target).catch(() => undefined);
        return "failed";
    }
  }
}

// ---------------------------------------------------------------------------
// Platform adapters + Postgres repository (runtime wiring for index.ts)
// ---------------------------------------------------------------------------

export interface CardEditAdapter {
  readonly platform: "TELEGRAM" | "DISCORD";
  editCard(
    target: BroadcastTarget,
    text: string,
    buttons?: CardButton[][],
    embed?: CardEmbed,
  ): Promise<void>;
}

/** Minimal grammY `Api` surface needed to edit a card. */
export interface TelegramCardApi {
  editMessageText(
    chatId: string,
    messageId: number,
    text: string,
    other?: {
      parse_mode?: string;
      link_preview_options?: { is_disabled: boolean };
      reply_markup?: {
        inline_keyboard: TelegramInlineButton[][];
      };
    },
  ): Promise<unknown>;
}

/** One inline keyboard button; optional fields are only emitted when set. */
export interface TelegramInlineButton {
  readonly text: string;
  readonly callback_data?: string;
  readonly style?: "primary" | "success" | "danger";
  readonly copy_text?: { readonly text: string };
}

function mapInlineButton(button: CardButton): TelegramInlineButton {
  return {
    text: button.text,
    ...(button.callbackData !== undefined
      ? { callback_data: button.callbackData }
      : {}),
    ...(button.style !== undefined ? { style: button.style } : {}),
    ...(button.copyText !== undefined
      ? { copy_text: { text: button.copyText.text } }
      : {}),
  };
}

function toInlineKeyboard(
  buttons?: CardButton[][],
): { inline_keyboard: TelegramInlineButton[][] } | undefined {
  if (!buttons || buttons.length === 0) return undefined;
  return {
    inline_keyboard: buttons.map((row) => row.map(mapInlineButton)),
  };
}

/** Telegram adapter; Phase 3 adds a Discord adapter with the same interface. */
export function createTelegramCardAdapter(api: TelegramCardApi): CardEditAdapter {
  return {
    platform: "TELEGRAM",
    async editCard(target, text, buttons) {
      const messageId = Number(target.cardMessageId);
      if (!Number.isFinite(messageId)) {
        throw new Error("invalid card message id");
      }
      const replyMarkup = toInlineKeyboard(buttons);
      await api.editMessageText(target.chatId, messageId, text, {
        parse_mode: "HTML",
        // Market-card edits link out to brand/proof pages; suppress previews.
        link_preview_options: { is_disabled: true },
        // H1: always carry quick-bet buttons so edits never strip them.
        ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
      });
    },
  };
}

export interface SyndicationRepository {
  listDirty(limit?: number): Promise<BroadcastTarget[]>;
  markFlushed(target: BroadcastTarget): Promise<void>;
  clearCardMessage(target: BroadcastTarget): Promise<void>;
  markDirty(target: BroadcastTarget): Promise<void>;
}

/** Postgres-backed syndication repository (join `group_syndications`/`markets`). */
export function createPostgresSyndicationRepository(
  db: Database,
  options: { readonly devSafetyCaps?: boolean } = {},
): SyndicationRepository {
  return {
    async listDirty(limit = 200) {
      const rows = await db
        .select({
          id: groupSyndications.id,
          marketPda: groupSyndications.marketPda,
          platform: groupSyndications.platform,
          chatId: groupSyndications.chatId,
          cardMessageId: groupSyndications.cardMessageId,
          lastRenderedBps: groupSyndications.lastRenderedBps,
          lastActivityAt: groupSyndications.lastActivityAt,
          lastEditedAt: groupSyndications.lastEditedAt,
          isDirty: groupSyndications.isDirty,
          cardCreatedAt: groupSyndications.cardCreatedAt,
          shortCode: markets.shortCode,
          question: markets.question,
          status: markets.status,
          marketType: markets.marketType,
          resolverHandle: markets.resolverHandle,
          poolUsdcE6: markets.poolUsdcE6,
          volumeUsdcE6: markets.volumeUsdcE6,
          uniqueTraders: markets.uniqueTraders,
          expiryTs: markets.expiryTs,
          yesPriceBps: markets.yesPriceBps,
          winningSide: markets.winningSide,
          creatorName: sql<
            string | null
          >`(select u.username from users u where u.id = ${markets.creatorUserId})`,
          creatorTgId: sql<
            string | null
          >`(select u.tg_id::text from users u where u.id = ${markets.creatorUserId})`,
          cohostName: sql<
            string | null
          >`(select u.username from users u where u.id = ${groupSyndications.adminUserId})`,
          isCohosted: sql<boolean>`(${groupSyndications.joinTier} = 'CO_HOST' OR (${groupSyndications.joinTier} = 'ORIGIN' AND ${groupSyndications.adminUserId} IS NOT NULL))`,
        })
        .from(groupSyndications)
        .innerJoin(
          markets,
          eq(groupSyndications.marketPda, markets.marketPda),
        )
        .where(eq(groupSyndications.isDirty, true))
        .orderBy(desc(groupSyndications.lastActivityAt))
        .limit(limit);

      // H1: real per-market syndicated chat count (not a hardcoded 0).
      const marketIds = [...new Set(rows.map((row) => row.marketPda))];
      const chatCounts = new Map<string, number>();
      const activeLpDepth = new Map<string, bigint>();
      const cohostCounts = new Map<string, number>();
      const hasLpPositions = new Set<string>();
      if (marketIds.length > 0) {
        const countRows = await db
          .select({
            marketPda: groupSyndications.marketPda,
            count: sql<number>`count(*)::int`,
          })
          .from(groupSyndications)
          .where(inArray(groupSyndications.marketPda, marketIds))
          .groupBy(groupSyndications.marketPda);
        for (const countRow of countRows) {
          chatCounts.set(countRow.marketPda, countRow.count);
        }

        // F4: active LP depth (0 when all LPs withdraw; fallback only when no rows).
        const lpRows = await db
          .select({
            marketPda: lpPositions.marketPda,
            count: sql<number>`count(*)::int`,
            active: sql<string>`coalesce(sum(${lpPositions.usdcContributedE6}) filter (where ${lpPositions.withdrawn} = false), 0)::text`,
            // Phase 14: distinct active contributors (repeat deposits count once).
            cohostCount: sql<number>`count(distinct ${lpPositions.userId}) filter (where ${lpPositions.withdrawn} = false)::int`,
          })
          .from(lpPositions)
          .where(inArray(lpPositions.marketPda, marketIds))
          .groupBy(lpPositions.marketPda);
        for (const lpRow of lpRows) {
          hasLpPositions.add(lpRow.marketPda);
          activeLpDepth.set(lpRow.marketPda, BigInt(lpRow.active ?? "0"));
          cohostCounts.set(lpRow.marketPda, Number(lpRow.cohostCount ?? 0));
        }
      }

      return rows.map((row) => {
        const state = getPoolState(row.marketPda);
        const effectivePoolUsdcE6 = hasLpPositions.has(row.marketPda)
          ? (activeLpDepth.get(row.marketPda) ?? 0n)
          : row.poolUsdcE6;
        return {
          syndicationId: row.id,
          marketPda: row.marketPda,
          platform: row.platform,
          chatId: row.chatId,
          cardMessageId: row.cardMessageId,
          lastRenderedBps: row.lastRenderedBps,
          lastActivityAt: row.lastActivityAt.getTime(),
          lastEditedAtMs: row.lastEditedAt ? row.lastEditedAt.getTime() : null,
          isDirty: row.isDirty,
          cardCreatedAtMs: row.cardCreatedAt
            ? row.cardCreatedAt.getTime()
            : null,
          status: row.status,
          shortCode: row.shortCode,
          question: row.question,
          poolUsdcE6: effectivePoolUsdcE6,
          volumeUsdcE6: row.volumeUsdcE6,
          uniqueTraders: row.uniqueTraders,
          chatCount: chatCounts.get(row.marketPda) ?? 0,
          expiryTs: row.expiryTs,
          presetAsset: "USDC",
          asset: "USDC",
          winningSide: row.winningSide ?? null,
          creatorName: resolveCreatorName({
            username: row.creatorName ?? null,
            tgId: row.creatorTgId ?? null,
          }),
          cohostName: resolveUsernameHandle(row.cohostName ?? null),
          isCohosted: row.isCohosted === true,
          cohostCount: cohostCounts.get(row.marketPda) ?? 0,
          devSafetyCaps: options.devSafetyCaps ?? true,
          resolver:
            row.marketType === "PRICE_PYTH"
              ? { kind: "AUTO" }
              : { kind: "ADMIN", handle: row.resolverHandle ?? "" },
          liveBps: state
            ? priceBpsFromPoolState(state)
            : row.yesPriceBps,
        } satisfies BroadcastTarget;
      });
    },
    async markFlushed(target) {
      if (!target.syndicationId) return;
      const renderedBps = target.liveBps ?? target.lastRenderedBps ?? 0;
      // M3 self-healing: only clear `is_dirty` when the persisted market price
      // still matches what was just rendered. If a concurrent listener update
      // advanced it, the row stays dirty for the next tier tick.
      await db
        .update(groupSyndications)
        .set({
          lastRenderedBps: renderedBps,
          lastEditedAt: new Date(),
          isDirty: sql<boolean>`coalesce(
            (select m.yes_price_bps <> ${renderedBps}
               from ${markets} as m
              where m.market_pda = ${groupSyndications.marketPda}),
            false
          )`,
        })
        .where(eq(groupSyndications.id, target.syndicationId));
    },
    async clearCardMessage(target) {
      if (!target.syndicationId) return;
      // Neon Decision: 403 kicked-chat pruning clears card_message_id + dirty,
      // never deletes the syndication row.
      await db
        .update(groupSyndications)
        .set({ cardMessageId: null, isDirty: false })
        .where(eq(groupSyndications.id, target.syndicationId));
    },
    async markDirty(target) {
      if (!target.syndicationId) return;
      await db
        .update(groupSyndications)
        .set({ isDirty: true })
        .where(eq(groupSyndications.id, target.syndicationId));
    },
  };
}
