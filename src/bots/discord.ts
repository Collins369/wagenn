/**
 * Phase 3 Discord bot (`discord.js@14.28.1`).
 *
 * Uses ONLY the non-privileged `GatewayIntentBits.Guilds` intent (no
 * `MessageContent`). Every command, button and modal is routed through
 * injectable handlers so tests can exercise the full surface without a live
 * Discord gateway connection.
 *
 * Locked safety rules enforced here:
 *   - Import Existing Wallet uses a `ModalBuilder` and calls `showModal()`
 *     IMMEDIATELY (before any DB/RPC, never after `deferReply`). Keys are never
 *     collected via DM chat messages and are never logged.
 *   - Key export is ephemeral, `||KEY||` spoiler-formatted, and auto-deleted.
 *   - Trade/join/portfolio/resolve replies defer ephemeral within 3s, use the
 *     single-use `ConfirmNonceStore`, and delete the ephemeral on confirm/cancel.
 *   - Trade handlers NEVER edit market cards directly; they only mark
 *     `group_syndications.is_dirty = true` for `CardBroadcaster` to flush.
 */
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  Client,
  Events,
  GatewayIntentBits,
  MessageFlags,
  ModalBuilder,
  REST,
  SlashCommandBuilder,
  StringSelectMenuBuilder,
  StringSelectMenuOptionBuilder,
  TextInputBuilder,
  TextInputStyle,
} from "discord.js";
import { Routes } from "discord-api-types/v10";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";

import {
  DEV_SAFETY_CAPS,
  MIN_POOL_SEED_USDC_E6,
  SAFETY_LIMITS,
  type AppConfig,
} from "../config";
import type { Database } from "../db";
import { groupSyndications, lpPositions, markets, trades, users } from "../db/schema";
import { getQuickBetPresets } from "../core/canonical";
import { checkPredictSolBalance } from "../core/predictSolPreflight";
import { logSafeError, logSafeWarn } from "../core/safeError";
import {
  computeSolPresets,
  convertAmountPure,
  validateWagerFloor,
} from "./assetConvert";
import {
  getPoolState,
  isPoolStale,
  priceBpsFromPoolState,
  quotePool,
  type PoolState,
} from "../core/poolCache";
import type { PmAmmClient } from "@pm-amm/sdk";
import type { Connection } from "@solana/web3.js";
import {
  claimResultMessage,
  formatClaimUsdc,
  withdrawLpResultMessage,
  type ClaimWinningsFn,
  type ClaimWinningsResult,
  type WithdrawLpResult,
} from "../core/autoClaim";
import {
  exportUserSecretKeyBase58,
  getUserByPlatformIdentity,
  provisionWallet as defaultProvisionWallet,
  type DeleteOrUnbindWalletResult,
} from "../wallet/manager";
import {
  DISCORD_CARD_COLOR,
  decodeCallbackData,
  encodeCallbackData,
  formatPortfolioText,
  formatUsdc,
  renderDiscordMarketCard,
  resolveUsernameHandle,
  type CallbackPayload,
  type CardButton,
  type MarketCardModel,
  type PortfolioPositionLine,
  type PortfolioTextInput,
} from "./cardRenderer";
import {
  ConfirmNonceStore,
  type ConfirmBinding,
} from "./confirmNonce";
import {
  OperatorDisabledError,
  resolveSocialMarket as defaultResolveSocialMarket,
  type ResolveSocialMarketParams,
  type ResolveSocialMarketResult,
} from "./authorityOps";
import { formatExpiryMinuteUtc } from "../core/pythCreateSpec";
import { normalizeLinkCode, LinkCodeStore } from "./linkCodes";
import { persistCardMessage } from "./syndicationCard";
import {
  DiscordEditSkippedError,
  type DiscordCardApi,
} from "../workers/cardBroadcaster";
import {
  JupPredictError,
  assertBuyGuards,
  isBisonfiProviderOrId,
  type JupPredictBotPort,
  type JupPredictEvent,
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

export interface DiscordLogger {
  debug?: (...args: unknown[]) => void;
  info?: (...args: unknown[]) => void;
  warn?: (...args: unknown[]) => void;
  error?: (...args: unknown[]) => void;
}

export interface DiscordMarketLookup {
  readonly marketPda: string;
  readonly shortCode: string;
  readonly question: string;
  readonly poolUsdcE6: bigint;
  readonly status: string;
  readonly volumeUsdcE6?: bigint;
  readonly uniqueTraders?: number;
  readonly expiryTs?: bigint;
  readonly winningSide?: "YES" | "NO" | null;
  readonly chatCount?: number;
  readonly resolutionProofUrl?: string | null;
  readonly creatorName?: string | null;
  readonly cohostName?: string | null;
  readonly isCohosted?: boolean;
  readonly cohostCount?: number;
}

export interface DiscordWagerRequest {
  readonly userId: string;
  readonly marketPda: string | undefined;
  readonly side: "YES" | "NO";
  readonly asset: "USDC" | "SOL";
  readonly amountRaw: bigint;
  readonly sourceChatId?: string;
}

/** Minimal interaction surface shared by command/button/modal interactions. */
interface DiscordInteractionLike {
  readonly user: { readonly id: string; readonly username?: string };
  readonly channelId?: string | null;
  /** `null` in a DM; a guild id in a server channel. */
  readonly guildId?: string | null;
  readonly channel?: {
    readonly id: string;
    readonly type?: number;
    send?(payload: unknown): Promise<{
      id?: string;
      pin?(): Promise<unknown>;
    }>;
  } | null;
  deferred?: boolean;
  replied?: boolean;
  deferReply(options?: unknown): Promise<unknown>;
  editReply(options?: unknown): Promise<unknown>;
  reply(options?: unknown): Promise<unknown>;
  followUp?(options?: unknown): Promise<unknown>;
  deleteReply?(): Promise<unknown>;
  showModal(modal: unknown): Promise<unknown>;
  /** The message a component interaction is attached to (card message id). */
  readonly message?: { readonly id?: string } | null;
  /** StringSelectMenu payload values + in-place update. */
  readonly values?: readonly string[];
  update?(payload: unknown): Promise<unknown>;
  isFromMessage?(): boolean;
}

interface ChatInputLike extends DiscordInteractionLike {
  readonly commandName: string;
  options: {
    getString(name: string, required?: boolean): string | null;
    getBoolean(name: string): boolean | null;
    getInteger(name: string): number | null;
  };
}

interface ButtonLike extends DiscordInteractionLike {
  readonly customId: string;
}

interface SelectMenuLike extends DiscordInteractionLike {
  readonly customId: string;
  readonly values: readonly string[];
}

interface ModalSubmitLike extends DiscordInteractionLike {
  readonly customId: string;
  fields: {
    getTextInputValue(customId: string): string;
  };
}

export interface DiscordBotDeps {
  readonly config: AppConfig;
  readonly db: Database;
  readonly connection?: Connection;
  readonly pmammClient?: PmAmmClient;
  readonly logger?: DiscordLogger;
  readonly now?: () => number;
  readonly scheduleDelete?: (fn: () => void, delayMs: number) => void;
  readonly operatorUserIds?: readonly string[];
  readonly nonceStore?: ConfirmNonceStore;
  /** Shared Telegram→Discord link-code store (index passes one shared instance). */
  readonly linkCodes?: LinkCodeStore;
  /** Best-effort Telegram DM delivery (index wires via telegram.bot.api). */
  readonly notifyTelegramUser?: (
    tgId: bigint,
    text: string,
  ) => Promise<unknown> | unknown;
  /** Injected Discord client (tests / advanced wiring). */
  readonly client?: Client;
  /** Auto-login on `start()` (defaults to true when a token is configured). */
  readonly autoLogin?: boolean;
  readonly provisionWallet?: (params: unknown) => Promise<unknown>;
  readonly loadKeyExport?: (userId: string) => Promise<{ text: string }>;
  readonly loadMarketByCode?: (
    shortCode: string,
  ) => Promise<DiscordMarketLookup | null>;
  readonly executeWager?: (
    request: DiscordWagerRequest,
  ) => Promise<{ ok: boolean; message?: string }>;
  readonly resolveSocialMarket?: (
    params: ResolveSocialMarketParams,
  ) => Promise<ResolveSocialMarketResult>;
  /** Operator-gated market creation (`/wager`), wired from index.ts. */
  readonly createMarket?: (request: {
    raw: string;
    platformUserId: string;
    idempotencyKey: string;
    chatId?: string;
  }) => Promise<unknown>;
  readonly estimateAtaSetup?: (
    userId: string,
    marketPda: string,
  ) => Promise<{ missingAtaCount: number; reimbUsdcE6: bigint }>;
  readonly getSolUsdE6?: () => Promise<bigint> | bigint;
  readonly loadWalletBalances?: (walletPubkey: string) => Promise<{
    usdcE6: bigint;
    lamports: bigint;
  }>;
  readonly deleteWallet?: (request: {
    platformUserId: string;
    expectedWalletPubkey: string;
  }) => Promise<DeleteOrUnbindWalletResult>;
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
  readonly refreshCardNow?: (request: {
    marketPda: string;
    chatId: string;
    messageId: string;
    rendered: { embed: unknown; rows: CardButton[][] };
  }) => Promise<unknown>;
  readonly isMarketFresh?: (marketPda: string) => boolean;
  readonly refreshMarketState?: (
    marketPda: string,
  ) => Promise<PoolState | null>;
  /**
   * Phase 11: one-shot hydrate + subscribe a freshly created market so its live
   * channel card is correct immediately (index-wired to
   * `HeliusMarketListener.subscribeMarket`).
   */
  readonly hydrateMarket?: (marketPda: string) => Promise<PoolState | null>;
  readonly liveTradingEnabled?: boolean;
  /**
   * Injected Jupiter Prediction service (Phase 8). Receives no key material.
   * Present only when `JUP_PREDICT_ENABLED=true`.
   */
  readonly prediction?: JupPredictBotPort;
  /**
   * Phase 9: shared DM claim service. The user is derived from
   * `interaction.user.id`; no user id travels in the (≤100-char) callback data.
   */
  readonly claimWinnings?: ClaimWinningsFn;
  /**
   * Phase 13: shared DM LP-withdraw service (same autoClaim deps as claims).
   * The user is derived from `interaction.user.id`; the callback carries no id.
   */
  readonly withdrawLiquidity?: (request: {
    userId: string;
    marketPda?: string;
    shortCode: string;
    source: "manual";
  }) => Promise<WithdrawLpResult>;
}

export interface DiscordHandlers {
  handleCommand(interaction: ChatInputLike): Promise<void>;
  handleButton(interaction: ButtonLike): Promise<void>;
  handleSelectMenu(interaction: SelectMenuLike): Promise<void>;
  handleModal(interaction: ModalSubmitLike): Promise<void>;
}

export interface DiscordBotHandle {
  readonly client: Client;
  readonly nonceStore: ConfirmNonceStore;
  readonly handlers: DiscordHandlers;
  start(): Promise<void>;
  destroy(): Promise<void>;
}

// ---------------------------------------------------------------------------
// CustomId namespaces + component helpers
// ---------------------------------------------------------------------------

const DISCORD_BUTTON_STYLE: Record<string, ButtonStyle> = {
  primary: ButtonStyle.Primary,
  success: ButtonStyle.Success,
  danger: ButtonStyle.Danger,
};

/** Map the shared `CardButton` model rows into Discord action rows. */
export function toDiscordComponents(
  rows: readonly CardButton[][],
): ActionRowBuilder<ButtonBuilder>[] {
  const components: ActionRowBuilder<ButtonBuilder>[] = [];
  for (const row of rows) {
    const buttons = row
      .filter((button) => button.callbackData !== undefined)
      .slice(0, 5)
      .map((button) => {
        const built = new ButtonBuilder()
          .setCustomId(String(button.callbackData))
          .setLabel(button.text.slice(0, 80));
        built.setStyle(
          button.style ? DISCORD_BUTTON_STYLE[button.style] ?? ButtonStyle.Secondary : ButtonStyle.Secondary,
        );
        return built;
      });
    if (buttons.length > 0) {
      components.push(
        new ActionRowBuilder<ButtonBuilder>().addComponents(...buttons),
      );
    }
    if (components.length >= 5) break;
  }
  return components;
}

/** Slash-command JSON definition (structural subset for testing). */
export interface DiscordSlashCommand {
  name: string;
  description: string;
  options?: Array<Record<string, unknown>>;
}

/** Build the slash command definitions (parity with Telegram). */
export function buildDiscordSlashCommands(
  options: { includePredict?: boolean } = {},
): DiscordSlashCommand[] {
  const wager = new SlashCommandBuilder()
    .setName("wager")
    .setDescription("Place a wager (min $10)")
    .addStringOption((option) =>
      option.setName("code").setDescription("Market code").setRequired(true),
    )
    .addStringOption((option) =>
      option
        .setName("side")
        .setDescription("YES or NO")
        .setRequired(true)
        .addChoices({ name: "YES", value: "yes" }, { name: "NO", value: "no" }),
    )
    .addStringOption((option) =>
      option
        .setName("amount")
        .setDescription("Amount (e.g. 25 or 0.05)")
        .setRequired(true),
    )
    .addStringOption((option) =>
      option
        .setName("asset")
        .setDescription("USDC or SOL (defaults to your preference)")
        .setRequired(false)
        .addChoices(
          { name: "USDC", value: "usdc" },
          { name: "SOL", value: "sol" },
        ),
    );
  const join = new SlashCommandBuilder()
    .setName("join")
    .setDescription("Post a market card by code")
    .addStringOption((option) =>
      option.setName("code").setDescription("Market code").setRequired(true),
    )
    .addBooleanOption((option) =>
      option
        .setName("cohost")
        .setDescription("Join as a Co-Host (liquidity)")
        .setRequired(false),
    )
    .addStringOption((option) =>
      option
        .setName("amount")
        .setDescription("Co-Host amount in USDC (e.g. 5 or 5.50)")
        .setRequired(false),
    );
  const wallet = new SlashCommandBuilder()
    .setName("wallet")
    .setDescription("Open your private wallet");
  const portfolio = new SlashCommandBuilder()
    .setName("portfolio")
    .setDescription("View positions and balances");
  const cap = new SlashCommandBuilder()
    .setName("cap")
    .setDescription("Set your per-transaction USDC cap")
    .addStringOption((option) =>
      option.setName("usd").setDescription("Cap in USD (e.g. 25)").setRequired(true),
    );
  const create = new SlashCommandBuilder()
    .setName("create")
    .setDescription("Create a market (operator only)")
    .addStringOption((option) =>
      option
        .setName("raw")
        .setDescription(
          'XRP above 0.50 in 15m · PRICE_PYTH XRP ABOVE 0.50 2026-12-07 · "Will ...?" 15m',
        )
        .setRequired(false),
    );
  const resolve = new SlashCommandBuilder()
    .setName("resolve")
    .setDescription("Resolve a SOCIAL market (operator only)")
    .addStringOption((option) =>
      option.setName("code").setDescription("Market code").setRequired(true),
    )
    .addStringOption((option) =>
      option
        .setName("side")
        .setDescription("Winning side")
        .setRequired(true)
        .addChoices(
          { name: "YES", value: "YES" },
          { name: "NO", value: "NO" },
        ),
    );
  const help = new SlashCommandBuilder()
    .setName("help")
    .setDescription("Show the command cheat-sheet");
  const link = new SlashCommandBuilder()
    .setName("link")
    .setDescription("Link your Telegram account to this Discord account")
    .addStringOption((option) =>
      option
        .setName("code")
        .setDescription("Link code from the Wagenn Telegram bot (/link)")
        .setRequired(false),
    );
  const commands: Array<{ toJSON: () => unknown }> = [
    wager,
    join,
    wallet,
    portfolio,
    cap,
    create,
    resolve,
    help,
    link,
  ];
  if (options.includePredict) {
    commands.push(
      new SlashCommandBuilder()
        .setName("predict")
        .setDescription("Browse Jupiter prediction markets")
        .addStringOption((option) =>
          option
            .setName("query")
            .setDescription("Search prediction markets")
            .setRequired(false),
        )
        .addStringOption((option) =>
          option
            .setName("market")
            .setDescription("Open a market by ID")
            .setRequired(false),
        )
        .addStringOption((option) =>
          option
            .setName("provider")
            .setDescription("Filter by provider")
            .setRequired(false)
            .addChoices(
              { name: "Polymarket", value: "polymarket" },
              { name: "Kalshi", value: "kalshi" },
            ),
        ),
    );
  }
  return commands.map(
    (builder) => builder.toJSON() as unknown as DiscordSlashCommand,
  );
}

/** Register slash commands with Discord (guild-scoped when a guild id is set). */
export async function registerDiscordCommands(params: {
  token: string;
  appId: string;
  guildId?: string;
  commands?: DiscordSlashCommand[];
  /** When true, include `/predict` (Phase 8). */
  includePredict?: boolean;
}): Promise<void> {
  const body =
    params.commands ??
    buildDiscordSlashCommands({ includePredict: params.includePredict });
  const rest = new REST({ version: "10" }).setToken(params.token);
  if (params.guildId) {
    await rest.put(
      Routes.applicationGuildCommands(params.appId, params.guildId),
      { body },
    );
    return;
  }
  await rest.put(Routes.applicationCommands(params.appId), { body });
}

// ---------------------------------------------------------------------------
// Modal + wallet panel builders
// ---------------------------------------------------------------------------

export const IMPORT_KEY_MODAL_ID = "d:modal:import";
export const IMPORT_KEY_INPUT_ID = "d:modal:import:key";

/** Build the "Import Existing Wallet" modal (a `ModalBuilder`, never chat). */
export function buildImportKeyModal(): ModalBuilder {
  const input = new TextInputBuilder()
    .setCustomId(IMPORT_KEY_INPUT_ID)
    .setLabel("Base58 key or JSON byte array")
    .setStyle(TextInputStyle.Paragraph)
    .setRequired(true)
    .setMaxLength(4000);
  return new ModalBuilder()
    .setCustomId(IMPORT_KEY_MODAL_ID)
    .setTitle("Import Existing Wallet")
    .addComponents(
      new ActionRowBuilder<TextInputBuilder>().addComponents(input),
    );
}

/** Equal-weight two-button onboarding row (no wallet yet). */
export function buildNoWalletButtons(): ActionRowBuilder<ButtonBuilder>[] {
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId("d:wallet:generate")
      .setLabel("Generate New Wallet")
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId("d:wallet:import")
      .setLabel("Import Existing Wallet")
      .setStyle(ButtonStyle.Primary),
  );
  return [row];
}

/** Wallet control panel row (Deposit / Export / Delete / Portfolio). */
export function buildWalletPanelButtons(): ActionRowBuilder<ButtonBuilder>[] {
  return [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId("d:wallet:deposit")
        .setLabel("Deposit Address")
        .setStyle(ButtonStyle.Primary),
      new ButtonBuilder()
        .setCustomId("d:wallet:export")
        .setLabel("Export Key")
        .setStyle(ButtonStyle.Secondary),
    ),
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId("d:wallet:delete")
        .setLabel("Delete Wallet")
        .setStyle(ButtonStyle.Danger),
      new ButtonBuilder()
        .setCustomId("d:wallet:portfolio")
        .setLabel("Portfolio")
        .setStyle(ButtonStyle.Secondary),
    ),
  ];
}

/**
 * Full-width ephemeral wallet control menu (Discord-only). All four options stay
 * visible. State-invalid options cannot be greyed out (Discord has no per-option
 * `disabled`), so they carry explanatory `description`s and are guarded by the
 * handler:
 *   - no wallet        ⇒ Export/Delete "Create a wallet first"
 *   - has wallet       ⇒ Generate "Wallet already created"
 *   - linked to TG     ⇒ Generate/Import/Delete "Linked to Telegram — unlink first"
 *
 * When `linkedToTelegram` the menu customId is suffixed `:linked` so the handler
 * can enforce the linked guards without a DB read before `showModal`.
 */
export function buildWalletMenu(
  hasWallet: boolean,
  linkedToTelegram = false,
): ActionRowBuilder<StringSelectMenuBuilder> {
  const generate = new StringSelectMenuOptionBuilder()
    .setLabel("🆕 Generate Wallet")
    .setValue("generate");
  if (linkedToTelegram) generate.setDescription("Linked to Telegram — manage there");
  else if (hasWallet) generate.setDescription("Wallet already created");

  const importKey = new StringSelectMenuOptionBuilder()
    .setLabel("🔑 Import Private Key")
    .setValue("import");
  if (linkedToTelegram) importKey.setDescription("Linked to Telegram — manage there");

  const exportKey = new StringSelectMenuOptionBuilder()
    .setLabel("📤 Export Private Key")
    .setValue("export");
  if (!hasWallet) exportKey.setDescription("Create a wallet first");

  const remove = new StringSelectMenuOptionBuilder()
    .setLabel("🗑️ Delete Wallet")
    .setValue("delete");
  if (linkedToTelegram) remove.setDescription("Linked to Telegram — unlink first");
  else if (!hasWallet) remove.setDescription("Create a wallet first");

  const menu = new StringSelectMenuBuilder()
    .setCustomId(linkedToTelegram ? "d:wallet:menu:linked" : "d:wallet:menu")
    .setPlaceholder("Manage your wallet")
    .setMinValues(1)
    .setMaxValues(1)
    .addOptions(generate, importKey, exportKey, remove);
  return new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu);
}

// ---------------------------------------------------------------------------
// Card API from a live client
// ---------------------------------------------------------------------------

interface FetchableMessage {
  flags: { has(flag: number): boolean };
  edit(options: {
    content?: string;
    embeds?: unknown[];
    components?: unknown[];
  }): Promise<unknown>;
}
interface FetchableChannel {
  type: number;
  messages: { fetch(id: string): Promise<FetchableMessage> };
}

/**
 * True when a thrown Discord error carries a REST/JSON error code or a 429
 * status. Coded errors must propagate to `classifyDiscordEditError` (e.g.
 * `10003` → `CHAT_GONE`) instead of being swallowed into a generic failure.
 */
function isCodedDiscordRestError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as {
    code?: unknown;
    status?: unknown;
    httpStatus?: unknown;
  };
  return (
    typeof candidate.code === "number" ||
    candidate.status === 429 ||
    candidate.httpStatus === 429
  );
}

async function resolveChannel(
  client: Client,
  channelId: string,
): Promise<FetchableChannel | null> {
  const cached = client.channels.cache.get(channelId) as unknown;
  if (cached) return cached as FetchableChannel;
  try {
    const fetched = await client.channels.fetch(channelId);
    return (fetched as unknown as FetchableChannel) ?? null;
  } catch (error) {
    // NEVER swallow a coded Discord REST error: let it propagate so the
    // broadcaster can classify/prune (e.g. 10003 Unknown Channel → CHAT_GONE).
    if (isCodedDiscordRestError(error)) throw error;
    return null;
  }
}

/** Recover a market short code from a card button's callback data. */
function shortCodeFromButtons(
  buttons: CardButton[][] | undefined,
): string | undefined {
  if (!buttons) return undefined;
  for (const row of buttons) {
    for (const button of row) {
      if (!button.callbackData) continue;
      const decoded = decodeCallbackData(button.callbackData);
      if (decoded && "shortCode" in decoded) {
        const value = (decoded as { shortCode?: unknown }).shortCode;
        if (typeof value === "string" && value.length > 0) return value;
      }
    }
  }
  return undefined;
}

/**
 * Build a `DiscordCardApi` backed by a live `discord.js` client. The adapter
 * checks `channel.type === GuildAnnouncement` AND `flags.has(Crossposted)`
 * BEFORE `msg.edit(...)` so crossposted/announcement cards are never edited.
 *
 * Edits send the full embed (matching the `/join` card) plus `content` so the
 * embed updates IN PLACE with zero stale embed.
 */
export function createDiscordCardApiFromClient(client: Client): DiscordCardApi {
  return {
    async getChannelType(channelId) {
      const channel = await resolveChannel(client, channelId);
      return channel?.type;
    },
    async isCrossposted(channelId, messageId) {
      const channel = await resolveChannel(client, channelId);
      if (!channel) return false;
      try {
        const message = await channel.messages.fetch(messageId);
        return message.flags.has(MessageFlags.Crossposted);
      } catch (error) {
        if (isCodedDiscordRestError(error)) throw error;
        return false;
      }
    },
    async editMessage({ channelId, messageId, text, buttons, shortCode, embed }) {
      const channel = await resolveChannel(client, channelId);
      if (!channel) throw new Error("channel_unavailable");
      if (channel.type === ChannelType.GuildAnnouncement) {
        throw new DiscordEditSkippedError("ANNOUNCEMENT");
      }
      const message = await channel.messages.fetch(messageId);
      if (message.flags.has(MessageFlags.Crossposted)) {
        throw new DiscordEditSkippedError("CROSSPOSTED");
      }
      const resolvedShortCode = shortCode ?? shortCodeFromButtons(buttons);
      const cardEmbed = embed ?? {
        title: resolvedShortCode ? `⚡ ${resolvedShortCode}` : "⚡ Wagenn",
        description: text,
        color: DISCORD_CARD_COLOR,
      };
      // The embed is the single source of truth: send empty `content` so the
      // card body is not rendered twice (mirrors `/join`). `components` are
      // preserved exactly.
      await message.edit({
        content: "",
        embeds: [cardEmbed],
        components: toDiscordComponents(buttons ?? []),
      });
    },
  };
}

// ---------------------------------------------------------------------------
// Bot factory
// ---------------------------------------------------------------------------

export function createDiscordBot(deps: DiscordBotDeps): DiscordBotHandle {
  const now = deps.now ?? Date.now;
  const nonceStore = deps.nonceStore ?? new ConfirmNonceStore();
  const linkCodes = deps.linkCodes ?? new LinkCodeStore();
  const logger = deps.logger;
  const predictEnabled =
    deps.config.JUP_PREDICT_ENABLED === true && deps.prediction !== undefined;
  const predictTokens = new PredictTokenStore({ now });
  const client =
    deps.client ??
    new Client({ intents: [GatewayIntentBits.Guilds] });

  /** Schedule deferred cleanup; falls back to an unref'd timer. */
  function scheduleDelete(fn: () => void, delayMs: number): void {
    if (deps.scheduleDelete) {
      deps.scheduleDelete(fn, delayMs);
      return;
    }
    const timer = setTimeout(fn, delayMs);
    (timer as { unref?: () => void }).unref?.();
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

  function ephemeralDeferred(interaction: DiscordInteractionLike): boolean {
    return interaction.deferred === true || interaction.replied === true;
  }

  async function deferEphemeral(interaction: DiscordInteractionLike): Promise<void> {
    if (ephemeralDeferred(interaction)) return;
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  }

  async function replyEphemeral(
    interaction: DiscordInteractionLike,
    content: string,
    components?: unknown[],
  ): Promise<void> {
    const payload = {
      content,
      flags: MessageFlags.Ephemeral,
      ...(components ? { components } : {}),
    };
    if (ephemeralDeferred(interaction)) {
      await interaction.editReply(payload);
    } else {
      await interaction.reply(payload);
    }
  }

  /** DM-only guard: Discord DM (type 1) / group DM (type 3). */
  function isDirectMessage(interaction: DiscordInteractionLike): boolean {
    const type = interaction.channel?.type;
    if (type === 1 || type === 3) return true;
    if (type == null) return interaction.guildId == null;
    return false;
  }

  // ---- user/market lookups ------------------------------------------------

  async function loadUser(userId: string) {
    try {
      return await getUserByPlatformIdentity(deps.db, {
        platform: "DISCORD",
        platformUserId: BigInt(userId),
      });
    } catch {
      return null;
    }
  }

  async function loadMarket(shortCode: string): Promise<DiscordMarketLookup | null> {
    if (deps.loadMarketByCode) {
      try {
        return await deps.loadMarketByCode(shortCode);
      } catch {
        return null;
      }
    }
    try {
      const rows = await deps.db
        .select()
        .from(markets)
        .where(eq(markets.shortCode, shortCode))
        .limit(1);
      const row = rows[0];
      if (!row) return null;
      return {
        marketPda: row.marketPda,
        shortCode: row.shortCode,
        question: row.question,
        poolUsdcE6: row.poolUsdcE6,
        status: row.status,
        volumeUsdcE6: row.volumeUsdcE6,
        uniqueTraders: row.uniqueTraders,
        expiryTs: row.expiryTs,
        winningSide: row.winningSide ?? null,
        resolutionProofUrl: row.resolutionProofUrl ?? null,
      };
    } catch {
      return null;
    }
  }

  async function loadPortfolio(user: {
    id: string;
    walletPubkey?: string | null;
  } | null): Promise<PortfolioTextInput> {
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
    if (user) {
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
                })
                .from(markets)
                .where(inArray(markets.marketPda, pdas))
            : [];
        const byPda = new Map(marketRows.map((row) => [row.marketPda, row]));
        for (const trade of tradeRows) {
          const market = byPda.get(trade.marketPda);
          if (!market) continue;
          const side: "YES" | "NO" | null =
            trade.action === "BUY_YES" || trade.action === "COMMIT_YES"
              ? "YES"
              : trade.action === "BUY_NO" || trade.action === "COMMIT_NO"
                ? "NO"
                : null;
          const line: PortfolioPositionLine = {
            shortCode: market.shortCode,
            side,
            shares: trade.shares,
            status: market.status,
          };
          if (market.status === "RESOLVED" || market.status === "REFUNDED") {
            closedPositions.push(line);
          } else {
            openPositions.push(line);
          }
        }
      } catch {
        // Honest balances-only fallback.
      }
    }
    return { balances, solUsdE6, openPositions, closedPositions };
  }

  /**
   * Phase 9: DM-only claim buttons for the caller's RESOLVED pm-AMM markets.
   * Callback grammar `c:<code>:USDC` (15 bytes ≪ 100-char Discord limit); the
   * user identity is re-derived server-side on tap.
   */
  async function loadClaimRows(user: { id: string } | null): Promise<CardButton[][]> {
    if (!user) return [];
    try {
      const tradeRows = await deps.db
        .select({ marketPda: trades.marketPda })
        .from(trades)
        .where(eq(trades.userId, user.id))
        .orderBy(desc(trades.createdAt))
        .limit(50);
      const pdas = [...new Set(tradeRows.map((row) => row.marketPda))];
      if (pdas.length === 0) return [];
      const marketRows = await deps.db
        .select({
          marketPda: markets.marketPda,
          shortCode: markets.shortCode,
          status: markets.status,
          winningSide: markets.winningSide,
        })
        .from(markets)
        .where(inArray(markets.marketPda, pdas));
      const seen = new Set<string>();
      const rows: CardButton[][] = [];
      for (const market of marketRows) {
        if (market.status !== "RESOLVED" || market.winningSide == null) continue;
        if (seen.has(market.shortCode)) continue;
        seen.add(market.shortCode);
        rows.push([
          {
            text: `🏆 Claim ${market.shortCode}`,
            callbackData: encodeCallbackData({
              type: "claim",
              shortCode: market.shortCode,
              asset: "USDC",
            }),
          },
        ]);
      }
      return rows;
    } catch {
      return [];
    }
  }

  /**
   * Phase 13: DM-only LP-withdraw buttons for resolved markets where the caller
   * still has a non-withdrawn `lp_positions` row (e.g. creator seed). Callback
   * grammar `c:<code>:LP` (≤14 bytes) — identity is re-derived server-side.
   */
  async function loadLpClaimRows(
    user: { id: string } | null,
  ): Promise<CardButton[][]> {
    if (!user) return [];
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
      const seen = new Set<string>();
      const rows: CardButton[][] = [];
      for (const lpRow of lpRows) {
        if (lpRow.status !== "RESOLVED") continue;
        if (seen.has(lpRow.shortCode)) continue;
        seen.add(lpRow.shortCode);
        rows.push([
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
      return rows;
    } catch {
      return [];
    }
  }

  // ---- /wallet ------------------------------------------------------------

  async function handleWallet(interaction: DiscordInteractionLike): Promise<void> {
    // Guardrail #3: defer ephemeral BEFORE the user DB lookup, then editReply.
    await deferEphemeral(interaction);
    const user = await loadUser(interaction.user.id);
    const hasWallet = Boolean(user?.walletPubkey);
    const linked = user?.tgId != null;
    // Full-width select menu replaces the action-button rows in BOTH states.
    const components: unknown[] = [buildWalletMenu(hasWallet, linked)];
    if (hasWallet) {
      // Keep the deposit-address copy affordance alongside the menu.
      components.push(
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder()
            .setCustomId("d:wallet:deposit")
            .setLabel("📥 Deposit Address")
            .setStyle(ButtonStyle.Secondary),
        ),
      );
    }
    const text = hasWallet
      ? `💼 **Wallet**${linked ? "\n🔗 Linked to Telegram" : ""}\n\`${user?.walletPubkey}\``
      : "No wallet yet. Create or import a wallet here, or link your Telegram wallet with `/link` (get a code via `/link` in the Telegram bot DM).";
    await replyEphemeral(interaction, text, components);
  }

  // ---- /portfolio ---------------------------------------------------------

  async function handlePortfolio(
    interaction: DiscordInteractionLike,
  ): Promise<void> {
    await deferEphemeral(interaction);
    const user = await loadUser(interaction.user.id);
    const input = await loadPortfolio(user);
    let text = formatPortfolioText(input, { markup: "markdown" });
    const components: unknown[] = [];

    // Phase 8: append Prediction lines/buttons only on success. A provider
    // timeout/error appends NOTHING (byte-identical output).
    if (predictEnabled && deps.prediction && user?.walletPubkey) {
      try {
        const positions = await withPredictTimeout(
          deps.prediction.getPositions(user.walletPubkey),
          4_000,
        );
        const lines: PredictPortfolioLineView[] = positions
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
          const sellCallback = issuePredictToken(interaction.user.id, "sell", {
            positionPubkey: position.positionPubkey,
            provider: position.provider,
          });
          const claimCallback =
            position.claimable && !position.claimed
              ? issuePredictToken(interaction.user.id, "claim", {
                  positionPubkey: position.positionPubkey,
                  provider: position.provider,
                })
              : undefined;
          return { ...base, sellCallback, claimCallback };
        });
        const rendered = renderPortfolioBlock(lines, { platform: "DISCORD" });
        text = `${text}\n${rendered.text}`;
        if (rendered.buttons.length > 0) {
          components.push(...toDiscordComponents(rendered.buttons));
        }
      } catch (error) {
        logger?.warn?.("discord: prediction portfolio unavailable", {
          code: predictErrorCode(error),
        });
      }
    }

    // Phase 9: DM-only fail-safe claim buttons for resolved markets.
    if (isDirectMessage(interaction) && deps.claimWinnings) {
      const claimRows = await loadClaimRows(user);
      if (claimRows.length > 0) {
        components.push(...toDiscordComponents(claimRows));
      }
    }
    // Phase 13: DM-only LP-withdraw buttons for resolved funded markets.
    if (isDirectMessage(interaction) && deps.withdrawLiquidity) {
      const lpRows = await loadLpClaimRows(user);
      if (lpRows.length > 0) {
        components.push(...toDiscordComponents(lpRows));
      }
    }

    await replyEphemeral(
      interaction,
      text,
      components.length > 0 ? components : undefined,
    );
  }

  // ---- /predict (Phase 8) -------------------------------------------------

  function predictDisabledText(): string {
    return "Jupiter Prediction is disabled (JUP_PREDICT_ENABLED=false).";
  }

  function issuePredictToken(
    userId: string,
    action: "event" | "market" | "ticket" | "buy" | "sell" | "claim" | "cancel" | "page",
    payload: Record<string, unknown>,
  ): string {
    return encodePredictCallback(
      predictTokens.issue({ platform: "DISCORD", userId, action, payload }),
    );
  }

  function predictErrorCode(error: unknown): string {
    return error instanceof JupPredictError ? error.code : "UNKNOWN";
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

  async function sendPredictRendered(
    interaction: DiscordInteractionLike,
    rendered: { text: string; buttons: CardButton[][] },
  ): Promise<void> {
    await replyEphemeral(
      interaction,
      rendered.text,
      rendered.buttons.length > 0
        ? toDiscordComponents(rendered.buttons)
        : undefined,
    );
  }

  async function replyPredictError(
    interaction: DiscordInteractionLike,
    error: unknown,
  ): Promise<void> {
    logger?.warn?.("discord: prediction failed", {
      code: predictErrorCode(error),
    });
    const message =
      error instanceof JupPredictError
        ? error.message
        : "Prediction request failed. Please try again.";
    await replyEphemeral(interaction, message);
  }

  async function sendPredictReceipt(
    interaction: DiscordInteractionLike,
    content: string,
  ): Promise<void> {
    if (typeof interaction.followUp === "function") {
      await interaction.followUp({
        content,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    await interaction.reply({ content, flags: MessageFlags.Ephemeral });
  }

  async function sendPredictEvents(
    interaction: DiscordInteractionLike,
    userId: string,
    events: readonly JupPredictEvent[],
    heading?: string,
  ): Promise<void> {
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
    await sendPredictRendered(
      interaction,
      renderEventList(items, {
        platform: "DISCORD",
        ...(heading ? { heading } : {}),
      }),
    );
  }

  async function sendPredictMarketCard(
    interaction: DiscordInteractionLike,
    userId: string,
    marketId: string,
    eventTitle: string | undefined,
  ): Promise<void> {
    if (!deps.prediction) return;
    const market = await deps.prediction.getMarket(marketId);
    const callbacks: {
      buyYes5?: string;
      buyYes10?: string;
      buyNo5?: string;
      buyNo10?: string;
    } = {};
    if (market.provider !== "kalshi" && market.status === "open") {
      const payload = {
        marketId: market.marketId,
        provider: market.provider,
        status: market.status,
        eventTitle: eventTitle ?? "",
        marketTitle: market.title,
      };
      callbacks.buyYes5 = issuePredictToken(userId, "ticket", {
        ...payload,
        isYes: true,
        amountUsdcE6: "5000000",
      });
      callbacks.buyYes10 = issuePredictToken(userId, "ticket", {
        ...payload,
        isYes: true,
        amountUsdcE6: "10000000",
      });
      callbacks.buyNo5 = issuePredictToken(userId, "ticket", {
        ...payload,
        isYes: false,
        amountUsdcE6: "5000000",
      });
      callbacks.buyNo10 = issuePredictToken(userId, "ticket", {
        ...payload,
        isYes: false,
        amountUsdcE6: "10000000",
      });
    }
    await sendPredictRendered(
      interaction,
      renderMarketCard(
        {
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
        },
        callbacks,
        { platform: "DISCORD" },
      ),
    );
  }

  async function handlePredictCommand(
    interaction: ChatInputLike,
  ): Promise<void> {
    await deferEphemeral(interaction);
    if (!predictEnabled || !deps.prediction) {
      await replyEphemeral(interaction, predictDisabledText());
      return;
    }
    const userId = interaction.user.id;
    const query = interaction.options.getString("query") ?? "";
    const marketId = interaction.options.getString("market") ?? "";
    const provider = interaction.options.getString("provider") ?? undefined;
    try {
      if (marketId.length > 0) {
        await sendPredictMarketCard(interaction, userId, marketId, undefined);
        return;
      }
      if (query.trim().length > 0) {
        const events = await deps.prediction.searchEvents({
          query: query.trim(),
          ...(provider ? { provider } : {}),
          limit: 10,
        });
        await sendPredictEvents(
          interaction,
          userId,
          events,
          `🔎 Results for “${query.trim()}”`,
        );
        return;
      }
      const events = await deps.prediction.getTrendingEvents({
        ...(provider ? { provider } : {}),
        limit: 10,
      });
      await sendPredictEvents(interaction, userId, events);
    } catch (error) {
      await replyPredictError(interaction, error);
    }
  }

  async function handlePredictButton(
    interaction: ButtonLike,
  ): Promise<void> {
    const parsed = parsePredictCallback(interaction.customId);
    await deferEphemeral(interaction);
    if (!parsed) {
      await replyEphemeral(interaction, "This action is no longer available.");
      return;
    }
    if (!predictEnabled || !deps.prediction) {
      await replyEphemeral(interaction, predictDisabledText());
      return;
    }
    const userId = interaction.user.id;
    const probe = predictTokens.peek(parsed.token, {
      platform: "DISCORD",
      userId,
    });
    if (!probe) {
      await replyEphemeral(interaction, "This quote expired. Open /predict again.");
      return;
    }
    const action = probe.binding.action;

    try {
      if (action === "event") {
        const entry = predictTokens.peek(parsed.token, {
          platform: "DISCORD",
          userId,
          action,
        });
        if (!entry) return;
        const eventId = String(entry.binding.payload.eventId ?? "");
        if (!eventId) {
          await replyEphemeral(interaction, "This event is no longer available.");
          return;
        }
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
          interaction,
          renderMarketList(markets, {
            platform: "DISCORD",
            heading: event.title,
          }),
        );
        return;
      }

      if (action === "market" || action === "page") {
        const entry = predictTokens.peek(parsed.token, {
          platform: "DISCORD",
          userId,
          action,
        });
        if (!entry) return;
        await sendPredictMarketCard(
          interaction,
          userId,
          String(entry.binding.payload.marketId ?? ""),
          typeof entry.binding.payload.eventTitle === "string"
            ? entry.binding.payload.eventTitle
            : undefined,
        );
        return;
      }

      if (action === "ticket") {
        const entry = predictTokens.consume(parsed.token, {
          platform: "DISCORD",
          userId,
          action: "ticket",
        });
        if (!entry) {
          await replyEphemeral(
            interaction,
            "This selection expired. Open /predict again.",
          );
          return;
        }
        await handlePredictTicket(interaction, entry, userId);
        return;
      }

      if (action === "buy") {
        const entry = predictTokens.consume(parsed.token, {
          platform: "DISCORD",
          userId,
          action: "buy",
        });
        if (!entry) {
          await replyEphemeral(interaction, "This quote expired.");
          return;
        }
        if (interaction.deleteReply) {
          await interaction.deleteReply().catch(() => undefined);
        }
        await handlePredictBuy(interaction, entry, userId);
        return;
      }

      if (action === "cancel") {
        const entry = predictTokens.consume(parsed.token, {
          platform: "DISCORD",
          userId,
          action: "cancel",
        });
        if (interaction.deleteReply) {
          await interaction.deleteReply().catch(() => undefined);
        }
        if (entry) {
          const buyToken = entry.binding.payload.buyToken;
          if (typeof buyToken === "string") predictTokens.release(buyToken);
        }
        await sendPredictReceipt(interaction, "❌ Prediction cancelled.");
        return;
      }

      if (action === "sell" || action === "claim") {
        const entry = predictTokens.consume(parsed.token, {
          platform: "DISCORD",
          userId,
          action,
        });
        if (!entry) {
          await replyEphemeral(interaction, "This position action expired.");
          return;
        }
        await handlePredictPositionAction(interaction, entry, userId, action);
        return;
      }
    } catch (error) {
      await replyPredictError(interaction, error);
    }
  }

  async function handlePredictTicket(
    interaction: DiscordInteractionLike,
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

    const user = await loadUser(userId);
    if (!user?.walletPubkey) {
      await replyEphemeral(
        interaction,
        "Create or import a wallet with /wallet first.",
      );
      return;
    }

    const market = await deps.prediction.getMarket(marketId);
    try {
      assertBuyGuards({
        status: market.status,
        provider: market.provider || provider,
        depositUsdcE6: amountUsdcE6,
        maxTxUsdcE6: user.maxTxUsdcE6,
        devSafetyCaps: deps.config.devSafetyCaps,
        liveTradingEnabled: deps.config.liveTradingEnabled,
      });
    } catch (error) {
      await replyEphemeral(interaction, (error as Error).message);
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
      platform: "DISCORD",
      userId,
      action: "buy",
      payload: {
        marketId: market.marketId,
        provider: market.provider,
        status: market.status,
        eventTitle: eventTitle ?? "",
        marketTitle: market.title,
        isYes,
        amountUsdcE6: amountUsdcE6.toString(),
      },
    });
    const cancelToken = predictTokens.issue({
      platform: "DISCORD",
      userId,
      action: "cancel",
      payload: { buyToken },
    });

    await sendPredictRendered(
      interaction,
      renderTicket(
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
        { platform: "DISCORD" },
      ),
    );
  }

  async function handlePredictBuy(
    interaction: DiscordInteractionLike,
    entry: PredictTokenEntry,
    userId: string,
  ): Promise<void> {
    if (!deps.prediction) return;
    const payload = entry.binding.payload;
    const marketId = String(payload.marketId ?? "");
    const isYes = payload.isYes === true;
    const amountUsdcE6 = BigInt(String(payload.amountUsdcE6 ?? "0"));

    const user = await loadUser(userId);
    if (!user?.walletPubkey) {
      await sendPredictReceipt(
        interaction,
        "Create or import a wallet with /wallet first.",
      );
      return;
    }
    const solPreflight = await checkPredictSolBalance({
      connection: deps.connection,
      walletPubkey: user.walletPubkey,
    });
    if (!solPreflight.ok) {
      logSafeWarn(
        logger,
        "discord: predict buy sol preflight rejected",
        solPreflight.reason,
        { userId: user.id },
      );
      await sendPredictReceipt(interaction, solPreflight.message);
      return;
    }

    try {
      const market = await deps.prediction.getMarket(marketId);
      const build = await deps.prediction.prepareBuyOrder({
        ownerPubkey: user.walletPubkey,
        market: { marketId: market.marketId, status: market.status },
        provider: market.provider,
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
      await sendPredictReceipt(interaction, lines.join("\n"));
    } catch (error) {
      logger?.warn?.("discord: prediction buy failed", {
        code: predictErrorCode(error),
      });
      await sendPredictReceipt(
        interaction,
        error instanceof JupPredictError
          ? error.message
          : "Prediction request failed. Please try again.",
      );
    }
  }

  async function handlePredictPositionAction(
    interaction: DiscordInteractionLike,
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
      await replyEphemeral(interaction, "This position is not supported.");
      return;
    }
    if (String(payload.provider ?? "") === "kalshi") {
      await replyEphemeral(
        interaction,
        "Kalshi sell/claim is not available yet.",
      );
      return;
    }
    const positionPubkey = String(payload.positionPubkey ?? "");
    if (!positionPubkey) {
      await replyEphemeral(interaction, "This position is no longer available.");
      return;
    }
    const user = await loadUser(userId);
    if (!user?.walletPubkey) {
      await replyEphemeral(
        interaction,
        "Create or import a wallet with /wallet first.",
      );
      return;
    }
    const solPreflight = await checkPredictSolBalance({
      connection: deps.connection,
      walletPubkey: user.walletPubkey,
    });
    if (!solPreflight.ok) {
      logSafeWarn(
        logger,
        "discord: predict position sol preflight rejected",
        solPreflight.reason,
        { userId: user.id, kind },
      );
      await replyEphemeral(interaction, solPreflight.message);
      return;
    }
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
      await replyEphemeral(
        interaction,
        `✅ Prediction ${kind === "sell" ? "sell" : "claim"} submitted\nTx: https://solscan.io/tx/${result.signature}`,
      );
    } catch (error) {
      await replyPredictError(interaction, error);
    }
  }

  // ---- /create (operator-only) -------------------------------------------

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
    const candidate = result as { shortCode?: unknown; seed?: unknown };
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
        return `✅ SOCIAL market created: ${code} — "${question}" · resolves ${expiry} UTC · admin @${handle}.${hint}`;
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
   * Short confirmation following a posted card. A dedup hit links the existing
   * WGN code. Never reduces a real create to only "Market creation submitted."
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
        return `Market ${code} already exists; this channel joined it. Use the card above to trade.${hint}`;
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
        return `✅ SOCIAL market ${code} is live: "${question}" · resolves ${expiry} UTC · admin @${handle}.${hint}`;
      }
      return `✅ Market ${code} is live. Use the card above to trade.${hint}`;
    }
    return `✅ Market is live. Use the card above to trade.${hint}`;
  }

  /** Read the persisted card message id for `(marketPda, DISCORD, channelId)`. */
  async function loadSyndicationCardId(
    marketPda: string,
    chatId: string,
  ): Promise<string | null> {
    try {
      const rows = await deps.db
        .select({ cardMessageId: groupSyndications.cardMessageId })
        .from(groupSyndications)
        .where(
          and(
            eq(groupSyndications.marketPda, marketPda),
            eq(groupSyndications.platform, "DISCORD"),
            eq(groupSyndications.chatId, chatId),
          ),
        )
        .limit(1);
      return rows[0]?.cardMessageId ?? null;
    } catch {
      return null;
    }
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

  async function handleCreateCommand(
    interaction: ChatInputLike,
  ): Promise<void> {
    await deferEphemeral(interaction);
    const operatorIds = deps.operatorUserIds ?? deps.config.adminDiscordUserIds;
    if (!operatorIds.map(String).includes(interaction.user.id)) {
      await replyEphemeral(
        interaction,
        "Market creation is unavailable: only a configured operator may use /create.",
      );
      return;
    }
    if (!deps.config.authorityOpsEnabled) {
      await replyEphemeral(
        interaction,
        "Market creation is currently disabled (AUTHORITY_OPS_ENABLED=false).",
      );
      return;
    }
    if (!deps.createMarket) {
      await replyEphemeral(
        interaction,
        "Market creation is currently disabled (operator-gated).",
      );
      return;
    }
    const raw = interaction.options.getString("raw") ?? "";
    try {
      const result = await deps.createMarket({
        raw,
        platformUserId: interaction.user.id,
        idempotencyKey: `dc:create:${now()}`,
        chatId:
          interaction.channelId ?? interaction.channel?.id ?? undefined,
      });
      const failure = createFailureMessage(result);
      if (failure) {
        await replyEphemeral(interaction, failure);
        return;
      }
      await finishCreateSuccess(interaction, result);
    } catch (error) {
      if (error instanceof OperatorDisabledError) {
        await replyEphemeral(
          interaction,
          "Market creation is currently disabled (AUTHORITY_OPS_ENABLED=false).",
        );
        return;
      }
      logSafeError(logger, "discord: create market failed", error, {
        chatId: interaction.channelId ?? interaction.channel?.id,
      });
      await replyEphemeral(interaction, "Market creation is unavailable right now.");
    }
  }

  /**
   * Post the live `/join` channel card for a just-created market, best-effort
   * pin it, and persist its real message id via a card-only upsert. Never
   * double-posts (an existing card is linked instead). Falls back to an
   * ephemeral text confirmation when the channel/card is unavailable.
   */
  async function finishCreateSuccess(
    interaction: ChatInputLike,
    result: unknown,
  ): Promise<void> {
    const data = extractCreateSuccess(result);
    if (!data) {
      await replyEphemeral(interaction, createSuccessMessage(result));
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
    const channelId = interaction.channelId ?? interaction.channel?.id ?? "";
    if (!channelId) {
      await replyEphemeral(interaction, createSuccessMessage(result));
      return;
    }
    const existingCardId = await loadSyndicationCardId(data.marketPda, channelId);
    if (existingCardId) {
      await replyEphemeral(interaction, createCardConfirmation(result, true));
      return;
    }
    const market = await loadMarket(data.shortCode);
    if (!market) {
      await replyEphemeral(interaction, createSuccessMessage(result));
      return;
    }
    const model = await buildDiscordModel(market, channelId);
    const card = renderDiscordMarketCard(model);
    const channel = interaction.channel;
    let messageId: string | null = null;
    if (channel && typeof channel.send === "function") {
      try {
        const sent = await channel.send({
          embeds: [card.embed],
          components: toDiscordComponents(card.rows),
        });
        messageId = sent?.id ?? null;
        // Best-effort pin; a missing permission / 50-pin cap is swallowed.
        try {
          if (typeof sent?.pin === "function") await sent.pin();
        } catch {
          // Pin is best-effort; the card still posted.
        }
      } catch {
        messageId = null;
      }
    }
    if (!messageId) {
      // channel.send unavailable/failed → ephemeral confirmation only, no id.
      await replyEphemeral(interaction, createSuccessMessage(result));
      return;
    }
    await persistCardMessage({
      db: deps.db,
      platform: "DISCORD",
      marketPda: market.marketPda,
      chatId: channelId,
      messageId,
      renderedBps: model.yesPriceBps,
      nowMs: now(),
    });
    await replyEphemeral(interaction, createCardConfirmation(result, false));
  }

  // ---- /wager (all users) -------------------------------------------------

  function resolveUserAsset(user: { defaultAsset?: string | null } | null): "USDC" | "SOL" {
    return user?.defaultAsset === "SOL" ? "SOL" : "USDC";
  }

  async function handleWagerCommand(interaction: ChatInputLike): Promise<void> {
    await deferEphemeral(interaction);
    const code = interaction.options.getString("code") ?? "";
    const sideRaw = (interaction.options.getString("side") ?? "").toLowerCase();
    const amountText = interaction.options.getString("amount") ?? "";
    if (!code || (sideRaw !== "yes" && sideRaw !== "no") || !amountText) {
      await replyEphemeral(
        interaction,
        "Usage: /wager <code> <yes|no> <amount> [usdc|sol]",
      );
      return;
    }
    const side: "YES" | "NO" = sideRaw === "yes" ? "YES" : "NO";
    const market = await loadMarket(code);
    if (!market) {
      await replyEphemeral(interaction, "Unknown market code.");
      return;
    }
    const user = await loadUser(interaction.user.id);
    if (!user?.id) {
      await replyEphemeral(interaction, "Open /wallet to create a wallet first.");
      return;
    }
    const assetToken = (interaction.options.getString("asset") ?? "").toLowerCase();
    const asset: "USDC" | "SOL" =
      assetToken === "sol"
        ? "SOL"
        : assetToken === "usdc"
          ? "USDC"
          : resolveUserAsset(user);
    const amountRaw = parseMinorUnits(amountText, asset === "USDC" ? 6 : 9);
    if (!amountRaw) {
      await replyEphemeral(
        interaction,
        asset === "USDC"
          ? "Enter a positive USDC amount (max 6 decimals)."
          : "Enter a positive SOL amount (max 9 decimals).",
      );
      return;
    }
    const validate = await validateWagerAmount(asset, amountRaw, user);
    if (validate) {
      await replyEphemeral(interaction, validate);
      return;
    }
    const binding: ConfirmBinding = {
      platform: "DISCORD",
      userId: BigInt(interaction.user.id),
      shortCode: code,
      side,
      asset,
      amountRaw,
      quoteTs: now(),
    };
    await issueConfirmQuote(interaction, binding);
  }

  /** Shared floor/cap validation; returns an error message or null. */
  async function validateWagerAmount(
    asset: "USDC" | "SOL",
    amountRaw: bigint,
    user: { maxTxUsdcE6?: bigint | null } | null,
  ): Promise<string | null> {
    const devCaps = deps.config.devSafetyCaps;
    const solUsdE6 =
      !devCaps && asset === "SOL"
        ? deps.getSolUsdE6
          ? await deps.getSolUsdE6()
          : 0n
        : null;
    const floorError = validateWagerFloor({
      asset,
      amountRaw,
      devSafetyCaps: devCaps,
      solUsdE6,
    });
    if (floorError) return floorError;
    if (asset === "USDC" && user?.maxTxUsdcE6 && amountRaw > user.maxTxUsdcE6) {
      return "That exceeds your per-transaction cap.";
    }
    return null;
  }

  // ---- /cap ---------------------------------------------------------------

  async function handleCapCommand(interaction: ChatInputLike): Promise<void> {
    await deferEphemeral(interaction);
    const raw = interaction.options.getString("usd") ?? "";
    const parsed = parseMinorUnits(raw, 6);
    if (!parsed) {
      await replyEphemeral(interaction, "Usage: /cap <usd> (for example /cap 25)");
      return;
    }
    if (parsed < SAFETY_LIMITS.MIN_WAGER_USDC_E6) {
      await replyEphemeral(interaction, "Your per-transaction cap must be at least $1.00.");
      return;
    }
    const cap = parsed > 1_000_000_000n ? 1_000_000_000n : parsed;
    try {
      await deps.db
        .update(users)
        .set({ maxTxUsdcE6: cap, updatedAt: new Date(now()) })
        .where(eq(users.discordId, BigInt(interaction.user.id)));
      await replyEphemeral(
        interaction,
        `✅ Per-transaction cap set to $${Number(cap) / 1_000_000}.`,
      );
    } catch {
      await replyEphemeral(interaction, "Cap update failed. Please try again.");
    }
  }

  // ---- /help --------------------------------------------------------------

  async function handleHelpCommand(
    interaction: DiscordInteractionLike,
  ): Promise<void> {
    const help =
      "⚡ **Wagenn help**\n" +
      "/wager <code> <yes|no> <amount> — place a wager (min $10)\n" +
      "/join <code> — post a market card here\n" +
      "/wallet — create/import/manage your wallet\n" +
      "/portfolio — view positions & balances\n" +
      (predictEnabled ? "/predict — browse Jupiter prediction markets\n" : "") +
      "/cap <usd> — set your per-transaction cap\n" +
      "/create <spec> — create a market (operators)\n" +
      "  • XRP above 0.50 in 15m\n" +
      "  • XRP above 0.50 by Mon 15:00 UTC\n" +
      "  • PRICE_PYTH XRP ABOVE 0.50 2026-12-07\n" +
      '  • "Will Wagenn ship Phase 10?" 15m\n' +
      "/resolve <code> <YES|NO> — resolve a SOCIAL market (operators)\n" +
      "/link [code] — link your Telegram account\n" +
      "/help — this help";
    await replyEphemeral(interaction, help);
  }

  // ---- /link (Telegram ⇄ Discord account linking) ------------------------

  async function loadUserByTgId(tgId: bigint) {
    try {
      const rows = await deps.db
        .select()
        .from(users)
        .where(eq(users.tgId, tgId))
        .limit(1);
      return rows[0] ?? null;
    } catch {
      return null;
    }
  }

  const DISCORD_UNLINK_TTL_MS = 60_000;
  const discordUnlinkNonces = new Map<
    string,
    { rowId: string; discordId: bigint; expiresAtMs: number }
  >();

  function issueDiscordUnlinkNonce(rowId: string, discordId: bigint): string {
    const nowMs = now();
    // TTL hygiene: drop expired entries so they don't linger to capacity.
    for (const [key, entry] of discordUnlinkNonces) {
      if (nowMs >= entry.expiresAtMs) discordUnlinkNonces.delete(key);
    }
    if (discordUnlinkNonces.size >= 1_000) {
      const oldest = discordUnlinkNonces.keys().next();
      if (!oldest.done) discordUnlinkNonces.delete(oldest.value);
    }
    const nonce = Bun.randomUUIDv7();
    discordUnlinkNonces.set(nonce, {
      rowId,
      discordId,
      expiresAtMs: nowMs + DISCORD_UNLINK_TTL_MS,
    });
    return nonce;
  }

  function consumeDiscordUnlinkNonce(
    nonce: string,
    discordId: bigint,
  ): string | null {
    const entry = discordUnlinkNonces.get(nonce);
    if (!entry) return null;
    discordUnlinkNonces.delete(nonce);
    if (now() >= entry.expiresAtMs) return null;
    if (entry.discordId !== discordId) return null;
    return entry.rowId;
  }

  async function handleDiscordUnlinkPrompt(
    interaction: DiscordInteractionLike,
  ): Promise<void> {
    await deferEphemeral(interaction);
    const caller = BigInt(interaction.user.id);
    const callerRow = await loadUser(interaction.user.id);
    if (!callerRow || callerRow.tgId == null) {
      await replyEphemeral(interaction, "This Discord account is not linked to Telegram.");
      return;
    }
    const nonce = issueDiscordUnlinkNonce(callerRow.id, caller);
    await replyEphemeral(
      interaction,
      "⚠️ **Unlink Discord?**\nYour wallet, keys, and trade history are preserved.",
      toDiscordComponents([
        [
          {
            text: "⚠️ Confirm Unlink",
            style: "danger",
            callbackData: `d:link:unlinkyes:${nonce}`,
          },
          { text: "← Cancel", style: "primary", callbackData: "d:link:cancel" },
        ],
      ]),
    );
  }

  async function handleDiscordUnlinkConfirm(
    interaction: DiscordInteractionLike,
    nonce: string,
  ): Promise<void> {
    await deferEphemeral(interaction);
    const caller = BigInt(interaction.user.id);
    const rowId = consumeDiscordUnlinkNonce(nonce, caller);
    if (!rowId) {
      await replyEphemeral(interaction, "This confirmation expired. Run `/link` again.");
      return;
    }
    try {
      await deps.db
        .update(users)
        .set({ discordId: null, updatedAt: new Date() })
        .where(and(eq(users.id, rowId), eq(users.discordId, caller)));
    } catch {
      await replyEphemeral(interaction, "Unlinking failed. Please try again.");
      return;
    }
    await replyEphemeral(
      interaction,
      "✅ Discord unlinked. Your wallet is unchanged.",
    );
  }

  async function linkWithCode(
    interaction: ChatInputLike,
    rawCode: string,
  ): Promise<void> {
    const caller = BigInt(interaction.user.id);
    const consumed = linkCodes.consume(normalizeLinkCode(rawCode));
    if (!consumed) {
      // Generic: never reveal whether a code exists.
      await replyEphemeral(interaction, "Invalid or expired link code.");
      return;
    }
    const tgId = consumed.tgUserId;
    const target = await loadUserByTgId(tgId);
    if (!target) {
      await replyEphemeral(interaction, "Invalid or expired link code.");
      return;
    }
    if (target.discordId != null && target.discordId !== caller) {
      await replyEphemeral(
        interaction,
        "That Telegram account is already linked to another Discord account.",
      );
      return;
    }
    if (target.discordId === caller) {
      await replyEphemeral(
        interaction,
        `✅ Already linked.\nShared wallet: \`${target.walletPubkey ?? "(no wallet yet)"}\``,
      );
      return;
    }
    // Explicit guard: the caller's Discord account is already linked to a
    // DIFFERENT Telegram account (distinct from a genuine standalone row).
    const callerRow = await loadUser(interaction.user.id);
    const needsDetach = Boolean(callerRow && callerRow.id !== target.id);
    if (callerRow && callerRow.id !== target.id) {
      if (callerRow.tgId != null) {
        await replyEphemeral(
          interaction,
          "This Discord account is already linked to a Telegram account. Unlink it first with `/link`.",
        );
        return;
      }
      // Genuine standalone row: never orphan keys.
      const hasKeys = Boolean(
        callerRow.walletPubkey ||
          callerRow.encSecretKeyB64 ||
          callerRow.encIvB64 ||
          callerRow.encAuthTagB64,
      );
      if (hasKeys) {
        await replyEphemeral(
          interaction,
          "You already have a standalone Discord wallet. Export and delete it first (via `/wallet`) before linking to Telegram.",
        );
        return;
      }
    }
    // Detach (walletless standalone) + bind the canonical TG row. When the DB
    // client exposes `transaction`, both run atomically so a failed bind rolls
    // the detach back; otherwise they run sequentially (see handoff note).
    const runMutation = async (exec: {
      update: (table: typeof users) => any;
    }): Promise<void> => {
      if (needsDetach && callerRow) {
        await exec
          .update(users)
          .set({ discordId: null, updatedAt: new Date() })
          .where(and(eq(users.id, callerRow.id), eq(users.discordId, caller)));
      }
      // Bind the canonical Telegram row (CAS on discord_id IS NULL).
      await exec
        .update(users)
        .set({ discordId: caller, updatedAt: new Date() })
        .where(and(eq(users.id, target.id), isNull(users.discordId)));
    };
    try {
      const txn = (deps.db as { transaction?: unknown }).transaction;
      if (needsDetach && typeof txn === "function") {
        await deps.db.transaction(async (tx) => runMutation(tx as never));
      } else {
        await runMutation(deps.db);
      }
    } catch (error) {
      if ((error as { code?: string } | null)?.code === "23505") {
        await replyEphemeral(
          interaction,
          "That account is already linked. Please try again.",
        );
        return;
      }
      await replyEphemeral(interaction, "Linking failed. Please try again.");
      return;
    }
    await replyEphemeral(
      interaction,
      `✅ **Linked to Telegram!**\nShared wallet: \`${target.walletPubkey ?? "(no wallet yet)"}\``,
    );
    try {
      await deps.notifyTelegramUser?.(
        tgId,
        "✅ Discord linked successfully to your Wagenn wallet.",
      );
    } catch {
      // Best-effort DM; never block on it.
    }
  }

  async function handleLinkCommand(interaction: ChatInputLike): Promise<void> {
    await deferEphemeral(interaction);
    const rawCode = interaction.options.getString("code") ?? "";
    if (rawCode.trim().length > 0) {
      await linkWithCode(interaction, rawCode);
      return;
    }
    const callerRow = await loadUser(interaction.user.id);
    if (callerRow?.tgId != null) {
      await replyEphemeral(
        interaction,
        `🔗 **Linked to Telegram**\nShared wallet: \`${callerRow.walletPubkey ?? "(no wallet yet)"}\``,
        toDiscordComponents([
          [
            {
              text: "🔓 Unlink Discord",
              style: "danger",
              callbackData: "d:link:unlink",
            },
          ],
        ]),
      );
      return;
    }
    await replyEphemeral(
      interaction,
      "To link your Telegram and Discord accounts:\n1) In a DM with the Wagenn Telegram bot, run `/link` to get a code.\n2) Return here and run `/link code:CODE`.",
    );
  }

  // ---- /join --------------------------------------------------------------

  async function handleJoinCommand(interaction: ChatInputLike): Promise<void> {
    await deferEphemeral(interaction);
    const code = interaction.options.getString("code") ?? "";
    const wantsCohost = interaction.options.getBoolean("cohost") ?? false;
    const amountText = interaction.options.getString("amount");
    if (!code) {
      await replyEphemeral(interaction, "Usage: /join <code> [cohost] [amount]");
      return;
    }
    const market = await loadMarket(code);
    if (!market) {
      await replyEphemeral(interaction, "Unknown market code.");
      return;
    }
    const channelId = interaction.channelId ?? interaction.channel?.id ?? "";
    if (!channelId) {
      await replyEphemeral(interaction, "Join must be used in a server channel.");
      return;
    }

    let joinTier: "CO_HOST" | "MIRROR" = "MIRROR";
    let adminFeeUnlocked = false;
    let lpDepositedUsdcE6 = 0n;
    let statusNote = "";
    if (wantsCohost) {
      // D16: accept decimal USDC (6dp) exactly like Telegram.
      const defaultAmount = deps.config.devSafetyCaps ? 1_000_000n : 25_000_000n;
      const amountUsdcE6 = amountText
        ? parseMinorUnits(amountText, 6)
        : defaultAmount;
      if (!amountUsdcE6) {
        await replyEphemeral(
          interaction,
          "Co-Host amount must be a positive USDC value (max 6 decimals).",
        );
        return;
      }
      if (amountUsdcE6 < SAFETY_LIMITS.MIN_WAGER_USDC_E6) {
        await replyEphemeral(interaction, "Co-Host liquidity must be at least $1.00 USDC.");
        return;
      }
      if (deps.config.devSafetyCaps && amountUsdcE6 > DEV_SAFETY_CAPS.MAX_SEED_USDC_E6) {
        await replyEphemeral(interaction, "Co-Host liquidity exceeds the $10 dev cap.");
        return;
      }
      const user = await loadUser(interaction.user.id);
      if (!user?.id) {
        await replyEphemeral(
          interaction,
          "Open /wallet to create or import a wallet before Co-Hosting.",
        );
        return;
      }
      if (deps.depositLiquidity) {
        let deposit: { executed: boolean; signature?: string | null; reason?: string };
        try {
          deposit = await deps.depositLiquidity({
            userId: user.id,
            marketPda: market.marketPda,
            shortCode: market.shortCode,
            chatId: channelId,
            amountUsdcE6,
            idempotencyKey: `discord:cohost:${interaction.user.id}:${now()}`,
          });
        } catch (error) {
          logSafeError(logger, "discord: cohost deposit failed", error, {
            userId: user.id,
            marketPda: market.marketPda,
          });
          deposit = { executed: false, reason: "deposit failed" };
        }
        if (deposit.executed && deposit.signature) {
          joinTier = "CO_HOST";
          adminFeeUnlocked = true;
          lpDepositedUsdcE6 = amountUsdcE6;
        } else {
          statusNote =
            "Co-Host deposit was not executed; joined as a mirror instead.";
        }
      } else {
        statusNote = "Co-Host deposits are unavailable; joined as a mirror.";
      }
    }

    const model = await buildDiscordModel(market, channelId);
    const card = renderDiscordMarketCard(model);

    // D1: post a PUBLIC channel card (channel.send) and persist its real id;
    // the interaction reply is only an ephemeral status/confirmation.
    let messageId: string | null = null;
    let postedPublic = false;
    const channel = interaction.channel;
    if (channel && typeof channel.send === "function") {
      try {
        const sent = await channel.send({
          embeds: [card.embed],
          components: toDiscordComponents(card.rows),
        });
        messageId = sent?.id ?? null;
        postedPublic = true;
      } catch {
        messageId = null;
      }
    }
    if (!postedPublic) {
      try {
        const sent = (await interaction.editReply({
          content: "",
          embeds: [card.embed],
          components: toDiscordComponents(card.rows),
        })) as { id?: string } | undefined;
        messageId = sent?.id ?? null;
      } catch {
        messageId = null;
      }
    }

    try {
      await deps.db
        .insert(groupSyndications)
        .values({
          marketPda: market.marketPda,
          platform: "DISCORD",
          chatId: channelId,
          joinTier,
          adminFeeUnlocked,
          lpDepositedUsdcE6,
          cardMessageId: messageId,
          cardCreatedAt: messageId ? new Date(now()) : null,
          lastRenderedBps: model.yesPriceBps,
          lastEditedAt: messageId ? new Date(now()) : null,
          isDirty: !messageId,
        })
        .onConflictDoUpdate({
          target: [
            groupSyndications.marketPda,
            groupSyndications.platform,
            groupSyndications.chatId,
          ],
          set: {
            // D3: never downgrade ORIGIN/CO_HOST → MIRROR; accumulate LP.
            joinTier: sql`case when ${groupSyndications.joinTier} in ('ORIGIN','CO_HOST') then ${groupSyndications.joinTier} else excluded.join_tier end`,
            adminFeeUnlocked: sql`${groupSyndications.adminFeeUnlocked} or excluded.admin_fee_unlocked`,
            lpDepositedUsdcE6: sql`${groupSyndications.lpDepositedUsdcE6} + excluded.lp_deposited_usdc_e6`,
            ...(messageId
              ? {
                  cardMessageId: messageId,
                  cardCreatedAt: new Date(now()),
                  lastRenderedBps: model.yesPriceBps,
                  lastEditedAt: new Date(now()),
                  isDirty: false,
                }
              : { isDirty: true }),
          },
        });
    } catch {
      // Syndication persistence is best-effort; the card still posted.
    }

    if (postedPublic) {
      await replyEphemeral(
        interaction,
        statusNote ||
          `✅ Posted ${market.shortCode} card${joinTier === "CO_HOST" ? " as Co-Host" : ""}.`,
      );
    }
  }

  async function buildDiscordModel(
    market: DiscordMarketLookup,
    channelId: string,
  ): Promise<MarketCardModel> {
    const state = getPoolState(market.marketPda);
    let creatorName: string | null = market.creatorName ?? "Wagenn";
    let cohostName: string | null = market.cohostName ?? null;
    let isCohosted = market.isCohosted ?? false;
    let mirrors = market.chatCount ?? 0;
    let cohostCount = market.cohostCount ?? 0;
    let resolver: MarketCardModel["resolver"] = { kind: "AUTO" };
    let proofUrl: string | null = market.resolutionProofUrl ?? null;
    try {
      const rows = await deps.db
        .select({
          creatorUsername: users.username,
          marketType: markets.marketType,
          resolverHandle: markets.resolverHandle,
          resolutionProofUrl: markets.resolutionProofUrl,
        })
        .from(markets)
        .leftJoin(users, eq(markets.creatorUserId, users.id))
        .where(eq(markets.marketPda, market.marketPda))
        .limit(1);
      const row = rows[0];
      if (row) {
        creatorName = resolveUsernameHandle(row.creatorUsername ?? null) ?? "Wagenn";
        resolver =
          row.marketType === "PRICE_PYTH"
            ? { kind: "AUTO" }
            : { kind: "ADMIN", handle: row.resolverHandle ?? "" };
        if (row.resolutionProofUrl) proofUrl = row.resolutionProofUrl;
      }
      const countRows = await deps.db
        .select({ count: sql<number>`count(*)::int` })
        .from(groupSyndications)
        .where(eq(groupSyndications.marketPda, market.marketPda));
      mirrors = countRows[0]?.count ?? mirrors;
      // Phase 14: one aggregate for distinct active Co-Hosts (repeat = once).
      const lpRows = await deps.db
        .select({
          count: sql<number>`count(distinct ${lpPositions.userId})::int`,
        })
        .from(lpPositions)
        .where(
          and(
            eq(lpPositions.marketPda, market.marketPda),
            eq(lpPositions.withdrawn, false),
          ),
        );
      cohostCount = Number(lpRows[0]?.count ?? cohostCount);
      if (channelId) {
        const syn = await deps.db
          .select({
            joinTier: groupSyndications.joinTier,
            adminUserId: groupSyndications.adminUserId,
          })
          .from(groupSyndications)
          .where(
            and(
              eq(groupSyndications.marketPda, market.marketPda),
              eq(groupSyndications.platform, "DISCORD"),
              eq(groupSyndications.chatId, channelId),
            ),
          )
          .limit(1);
        const s = syn[0];
        isCohosted =
          s?.joinTier === "CO_HOST" ||
          (s?.joinTier === "ORIGIN" && s?.adminUserId != null);
        if (isCohosted && s?.adminUserId) {
          const admin = await deps.db
            .select({ username: users.username })
            .from(users)
            .where(eq(users.id, s.adminUserId))
            .limit(1);
          cohostName = resolveUsernameHandle(admin[0]?.username ?? null);
        }
      }
    } catch {
      // Fall back to defaults / unclaimed.
    }
    return {
      shortCode: market.shortCode,
      question: market.question,
      status: market.status as MarketCardModel["status"],
      yesPriceBps: state ? priceBpsFromPoolState(state) : 5_000,
      poolUsdcE6: market.poolUsdcE6,
      volumeUsdcE6: market.volumeUsdcE6 ?? 0n,
      uniqueTraders: market.uniqueTraders ?? 0,
      chatCount: mirrors,
      expiryTs: market.expiryTs ?? BigInt(Math.floor(now() / 1000)),
      resolver,
      devSafetyCaps: deps.config.devSafetyCaps,
      presetAsset: "USDC",
      asset: "USDC",
      winningSide: market.winningSide ?? null,
      creatorName,
      cohostName,
      isCohosted,
      cohostCount,
      resolutionProofUrl: proofUrl,
    };
  }

  // ---- /resolve -----------------------------------------------------------

  async function handleResolveCommand(
    interaction: ChatInputLike,
  ): Promise<void> {
    await deferEphemeral(interaction);
    const code = interaction.options.getString("code") ?? "";
    const sideRaw = (interaction.options.getString("side") ?? "").toUpperCase();
    if (!code || (sideRaw !== "YES" && sideRaw !== "NO")) {
      await replyEphemeral(interaction, "Usage: /resolve <code> YES|NO");
      return;
    }
    const resolve = deps.resolveSocialMarket ?? defaultResolveSocialMarket;
    let result: ResolveSocialMarketResult;
    try {
      result = await resolve({
        db: deps.db,
        config: deps.config,
        connection: deps.connection,
        platform: "DISCORD",
        platformUserId: interaction.user.id,
        operatorIds: deps.operatorUserIds ?? deps.config.adminDiscordUserIds,
        shortCode: code,
        winningSide: sideRaw,
        client: deps.pmammClient,
      });
    } catch (error) {
      if (error instanceof OperatorDisabledError) {
        await replyEphemeral(
          interaction,
          "Market resolution is disabled (AUTHORITY_OPS_ENABLED=false).",
        );
        return;
      }
      logSafeError(logger, "discord: resolve failed", error, {
        shortCode: code,
      });
      await replyEphemeral(interaction, "Resolution failed. Please try again.");
      return;
    }
    if (result.ok) {
      const proof = result.signature
        ? `\nTx: https://solscan.io/tx/${result.signature}`
        : "";
      await replyEphemeral(
        interaction,
        `✅ Resolved ${result.shortCode} as ${result.winningSide}.${proof}`,
      );
      return;
    }
    await replyEphemeral(interaction, result.message);
  }

  // ---- wallet lifecycle ---------------------------------------------------

  async function provision(
    interaction: DiscordInteractionLike,
    mode: "GENERATE" | "IMPORT",
    payload?: string | Uint8Array,
  ): Promise<void> {
    try {
      const params = {
        db: deps.db,
        config: deps.config,
        platform: "DISCORD" as const,
        platformUserId: BigInt(interaction.user.id),
        mode,
        importPayload: payload,
        username: interaction.user.username ?? null,
        logger: deps.logger,
      };
      if (deps.provisionWallet) {
        await deps.provisionWallet(params);
      } else {
        await defaultProvisionWallet(params as never);
      }
      await replyEphemeral(
        interaction,
        mode === "GENERATE"
          ? "✅ New wallet created. Use /wallet to view it."
          : "✅ Wallet imported successfully.",
      );
    } catch {
      // Never log the payload (or an error that may echo it).
      await replyEphemeral(
        interaction,
        mode === "GENERATE"
          ? "❌ Wallet creation failed. Please try again later."
          : "❌ Import failed. Please check the key and try again.",
      );
    }
  }

  async function handleWalletButton(
    interaction: ButtonLike,
    forcedAction?: "generate" | "export" | "delete",
  ): Promise<void> {
    // The select menu reuses this exact handler by forcing the action id so
    // the generate/export/delete paths stay byte-identical to the button flow.
    const customId = forcedAction
      ? `d:wallet:${forcedAction}`
      : interaction.customId;
    if (customId === "d:wallet:import") {
      // LOCKED: showModal IMMEDIATELY, BEFORE any DB/RPC, NEVER after defer.
      await interaction.showModal(buildImportKeyModal());
      return;
    }
    if (customId === "d:wallet:generate") {
      const user = await loadUser(interaction.user.id);
      if (user?.tgId != null) {
        await replyEphemeral(
          interaction,
          "🔗 Unavailable while linked to Telegram; unlink first or manage your wallet in Telegram.",
        );
        return;
      }
      if (user?.walletPubkey) {
        await replyEphemeral(
          interaction,
          `💼 **Wallet**\n\`${user.walletPubkey}\``,
          buildWalletPanelButtons(),
        );
        return;
      }
      await deferEphemeral(interaction);
      await provision(interaction, "GENERATE");
      return;
    }
    if (customId === "d:wallet:deposit") {
      const user = await loadUser(interaction.user.id);
      if (!user?.walletPubkey) {
        await replyEphemeral(interaction, "Open /wallet to create a wallet first.");
        return;
      }
      await replyEphemeral(
        interaction,
        `Deposit address:\n\`${user.walletPubkey}\``,
      );
      return;
    }
    if (customId === "d:wallet:export") {
      await deferEphemeral(interaction);
      const user = await loadUser(interaction.user.id);
      if (!user?.id || !user.walletPubkey) {
        await replyEphemeral(interaction, "No wallet is linked to this account.");
        return;
      }
      // D11: warning confirmation step BEFORE the spoiler export (mirrors TG).
      const nonce = issueWalletNonce(
        interaction.user.id,
        user.walletPubkey,
        "export",
      );
      await replyEphemeral(
        interaction,
        "⚠️ **Export Warning**\nAnyone with this key controls your funds. The key is shown once (spoiler) and auto-deleted after 30 seconds. Export only in private.",
        toDiscordComponents([
          [
            {
              text: "✅ Reveal Key (30s)",
              style: "success",
              callbackData: `d:wallet:exportyes:${nonce}`,
            },
            { text: "← Cancel", style: "danger", callbackData: "d:wallet:cancel" },
          ],
        ]),
      );
      return;
    }
    if (customId.startsWith("d:wallet:exportyes:")) {
      const nonce = customId.slice("d:wallet:exportyes:".length);
      await deferEphemeral(interaction);
      const user = await loadUser(interaction.user.id);
      if (!user?.id || !user.walletPubkey) {
        await replyEphemeral(interaction, "No wallet is linked to this account.");
        return;
      }
      if (
        !consumeWalletNonce(nonce, interaction.user.id, user.walletPubkey, "export")
      ) {
        await replyEphemeral(
          interaction,
          "This export confirmation expired. Tap Export Key again.",
        );
        return;
      }
      let key: string;
      try {
        key = deps.loadKeyExport
          ? (await deps.loadKeyExport(user.id)).text
          : await exportUserSecretKeyBase58(deps.db, deps.config, user.id);
      } catch {
        await replyEphemeral(interaction, "Key export is unavailable right now.");
        return;
      }
      await interaction.editReply({
        content: `||${key}||\n\n_Auto-deletes shortly. Never share this key._`,
        flags: MessageFlags.Ephemeral,
      });
      if (interaction.deleteReply) {
        scheduleDelete(() => {
          void interaction.deleteReply?.().catch(() => undefined);
        }, 30_000);
      }
      return;
    }
    if (customId === "d:wallet:portfolio") {
      await deferEphemeral(interaction);
      const user = await loadUser(interaction.user.id);
      const input = await loadPortfolio(user);
      await replyEphemeral(
        interaction,
        formatPortfolioText(input, { markup: "markdown" }),
      );
      return;
    }
    if (customId === "d:wallet:delete") {
      await deferEphemeral(interaction);
      const user = await loadUser(interaction.user.id);
      if (!user?.id || !user.walletPubkey) {
        await replyEphemeral(interaction, "No wallet is linked to this account.");
        return;
      }
      if (user.tgId != null) {
        // Never delete the canonical Telegram-linked wallet from Discord.
        await replyEphemeral(
          interaction,
          "🔗 This wallet is linked to Telegram. Unlink first (run `/link` → Unlink Discord) or manage it in Telegram.",
        );
        return;
      }
      if (!deps.deleteWallet) {
        await replyEphemeral(interaction, "Wallet deletion is unavailable right now.");
        return;
      }
      // D10: 2-step confirmation with live balances + 60s nonce (mirrors TG).
      let balanceText = "Balance unavailable";
      if (deps.loadWalletBalances) {
        try {
          const b = await deps.loadWalletBalances(user.walletPubkey);
          balanceText = `${(Number(b.usdcE6) / 1_000_000).toFixed(2)} USDC · ${(Number(b.lamports) / 1_000_000_000).toFixed(3)} SOL`;
        } catch {
          // Keep the honest "unavailable" label.
        }
      }
      const nonce = issueWalletNonce(
        interaction.user.id,
        user.walletPubkey,
        "delete",
      );
      await replyEphemeral(
        interaction,
        `🗑 **Delete Wallet**\nLive balance: ${balanceText}\nExport your key first — deletion is irreversible and funds become inaccessible.`,
        toDiscordComponents([
          [
            {
              text: "⚠️ Confirm Delete",
              style: "danger",
              callbackData: `d:wallet:deleteyes:${nonce}`,
            },
            {
              text: "← Cancel",
              style: "primary",
              callbackData: "d:wallet:cancel",
            },
          ],
        ]),
      );
      return;
    }
    if (customId.startsWith("d:wallet:deleteyes:")) {
      const nonce = customId.slice("d:wallet:deleteyes:".length);
      await deferEphemeral(interaction);
      const user = await loadUser(interaction.user.id);
      if (!user?.id || !user.walletPubkey) {
        await replyEphemeral(interaction, "No wallet is linked to this account.");
        return;
      }
      if (user.tgId != null) {
        // Hard guard: the real delete handler must never delete a linked row.
        await replyEphemeral(
          interaction,
          "🔗 This wallet is linked to Telegram. Unlink first before deleting.",
        );
        return;
      }
      if (!deps.deleteWallet) {
        await replyEphemeral(interaction, "Wallet deletion is unavailable right now.");
        return;
      }
      if (
        !consumeWalletNonce(nonce, interaction.user.id, user.walletPubkey, "delete")
      ) {
        await replyEphemeral(
          interaction,
          "This delete confirmation expired. Tap Delete Wallet again.",
        );
        return;
      }
      try {
        await deps.deleteWallet({
          platformUserId: interaction.user.id,
          expectedWalletPubkey: user.walletPubkey,
        });
        await replyEphemeral(
          interaction,
          "✅ Wallet deleted. Open /wallet to start again.",
        );
      } catch {
        await replyEphemeral(interaction, "Wallet deletion failed. Please try again.");
      }
      return;
    }
    if (customId === "d:wallet:cancel") {
      await replyEphemeral(interaction, "Cancelled.");
      return;
    }
    await replyEphemeral(interaction, "This action is no longer available.");
  }

  /**
   * Route a full-width `/wallet` select-menu choice. `import` shows the Modal
   * IMMEDIATELY (before any defer/DB call); the other actions reuse the exact
   * existing button handler paths so behavior is identical.
   */
  async function handleWalletMenuSelect(
    interaction: SelectMenuLike,
  ): Promise<void> {
    const choice = interaction.values[0] ?? "";
    const linked = interaction.customId.endsWith(":linked");
    if (linked && (choice === "generate" || choice === "import" || choice === "delete")) {
      // Enforced from render-time linked state — no DB read before showModal.
      const action =
        choice === "delete"
          ? "deleting"
          : choice === "import"
            ? "importing a wallet"
            : "creating a wallet";
      await replyEphemeral(
        interaction,
        `🔗 This wallet is linked to Telegram. Unlink first (run \`/link\` → Unlink Discord, or manage it in Telegram) before ${action}.`,
      );
      return;
    }
    if (choice === "import") {
      // LOCKED: showModal IMMEDIATELY, before any deferReply/DB call.
      await interaction.showModal(buildImportKeyModal());
      return;
    }
    if (choice === "generate" || choice === "export" || choice === "delete") {
      await handleWalletButton(interaction, choice);
      return;
    }
    await replyEphemeral(interaction, "This action is no longer available.");
  }

  // ---- hybrid stake ticket (public `o:` card trigger) ---------------------

  const TICKET_SELECT_PREFIX = "d:ticket:";
  const TICKET_MODAL_PREFIX = "d:modal:ticket:";
  const TICKET_MODAL_AMOUNT = "d:modal:ticket:amount";

  function confirmButtons(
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
          text:
            asset === "USDC" ? "⇄ Switch to SOL" : "⇄ Switch to USDC",
          style: "primary",
          callbackData: encodeCallbackData({ type: "toggle", shortCode: nonce }),
        },
      ],
    ];
  }

  function buildTicketSelect(
    shortCode: string,
    side: "YES" | "NO",
    asset: "USDC" | "SOL",
    presets: Array<{ amountRaw: bigint; label: string }>,
  ): ActionRowBuilder<StringSelectMenuBuilder> {
    const menu = new StringSelectMenuBuilder()
      .setCustomId(
        `${TICKET_SELECT_PREFIX}${shortCode}:${side === "YES" ? "y" : "n"}`,
      )
      .setPlaceholder("Pick a wager amount");
    for (const preset of presets) {
      menu.addOptions(
        new StringSelectMenuOptionBuilder()
          .setLabel(preset.label)
          .setValue(`p:${asset}:${preset.amountRaw.toString()}`),
      );
    }
    menu.addOptions(
      new StringSelectMenuOptionBuilder()
        .setLabel("✏️ Custom amount")
        .setValue("custom"),
    );
    return new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu);
  }

  function buildTicketAmountModal(
    shortCode: string,
    side: "YES" | "NO",
  ): ModalBuilder {
    const input = new TextInputBuilder()
      .setCustomId(TICKET_MODAL_AMOUNT)
      .setLabel("Amount")
      .setStyle(TextInputStyle.Short)
      .setRequired(true)
      .setMaxLength(24);
    return new ModalBuilder()
      .setCustomId(
        `${TICKET_MODAL_PREFIX}${shortCode}:${side === "YES" ? "y" : "n"}`,
      )
      .setTitle("Custom wager amount")
      .addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(input));
  }

  async function handleTicketButton(
    interaction: ButtonLike,
    shortCode: string,
    side: "YES" | "NO",
  ): Promise<void> {
    await deferEphemeral(interaction);
    const market = await loadMarket(shortCode);
    if (!market) {
      await replyEphemeral(interaction, "Market not found.");
      return;
    }
    if (
      market.status === "RESOLVED" ||
      market.status === "REFUNDED" ||
      market.status === "LOCKED"
    ) {
      await replyEphemeral(interaction, "This market is no longer accepting wagers.");
      return;
    }
    const user = await loadUser(interaction.user.id);
    const asset = resolveUserAsset(user);
    let solUsdE6 = 0n;
    if (asset === "SOL" && deps.getSolUsdE6) {
      try {
        solUsdE6 = await deps.getSolUsdE6();
      } catch {
        solUsdE6 = 0n;
      }
    }
    const presets =
      asset === "SOL"
        ? computeSolPresets(solUsdE6, deps.config.devSafetyCaps).map((p) => ({
            amountRaw: p.lamports,
            label: p.label,
          }))
        : getQuickBetPresets(market.poolUsdcE6, deps.config.devSafetyCaps).map(
            (p) => ({ amountRaw: p.amountUsdcE6, label: p.label }),
          );
    const rows = [
      buildTicketSelect(shortCode, side, asset, presets),
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId("d:ticket:cancel")
          .setLabel("❌ Cancel")
          .setStyle(ButtonStyle.Danger),
      ),
    ];
    await interaction.editReply({
      content: `🎟 **Stake ticket**\n${market.question}\nSide: **${side}** · Asset: ${asset}`,
      components: rows,
      flags: MessageFlags.Ephemeral,
    });
  }

  async function completeTicketQuote(
    interaction: SelectMenuLike | ModalSubmitLike,
    shortCode: string,
    side: "YES" | "NO",
    asset: "USDC" | "SOL",
    amountRaw: bigint,
    inPlace: boolean,
  ): Promise<void> {
    const user = await loadUser(interaction.user.id);
    const err = await validateWagerAmount(asset, amountRaw, user);
    if (err) {
      await replyEphemeral(interaction, err);
      return;
    }
    const binding: ConfirmBinding = {
      platform: "DISCORD",
      userId: BigInt(interaction.user.id),
      shortCode,
      side,
      asset,
      amountRaw,
      quoteTs: now(),
    };
    const market = await loadMarket(shortCode);
    const preview = await buildQuotePreview(binding, market);
    const nonce = nonceStore.issue(binding);
    const payload = {
      content: `Confirm wager?\n${preview}`,
      components: toDiscordComponents(confirmButtons(nonce, asset)),
      flags: MessageFlags.Ephemeral,
    };
    if (inPlace && typeof interaction.update === "function") {
      await interaction.update(payload);
      return;
    }
    await deferEphemeral(interaction);
    await interaction.editReply(payload);
  }

  async function handleTicketSelect(
    interaction: SelectMenuLike,
  ): Promise<void> {
    const match = /^d:ticket:([^:]+):([yn])$/.exec(interaction.customId);
    if (!match) return;
    const code = match[1] ?? "";
    const side: "YES" | "NO" = match[2] === "y" ? "YES" : "NO";
    const value = interaction.values[0] ?? "";
    if (value === "custom") {
      await interaction.showModal(buildTicketAmountModal(code, side));
      return;
    }
    const parsed = /^p:(USDC|SOL):(\d+)$/.exec(value);
    if (!parsed) return;
    const asset = (parsed[1] ?? "USDC") as "USDC" | "SOL";
    const amountRaw = BigInt(parsed[2] ?? "0");
    await completeTicketQuote(interaction, code, side, asset, amountRaw, true);
  }

  /** Handle the custom-amount modal; returns true when it was a ticket modal. */
  async function handleTicketModal(interaction: ModalSubmitLike): Promise<boolean> {
    if (!interaction.customId.startsWith(TICKET_MODAL_PREFIX)) return false;
    const match = /^d:modal:ticket:([^:]+):([yn])$/.exec(interaction.customId);
    if (!match) return true;
    const code = match[1] ?? "";
    const side: "YES" | "NO" = match[2] === "y" ? "YES" : "NO";
    const raw = interaction.fields.getTextInputValue(TICKET_MODAL_AMOUNT);
    const user = await loadUser(interaction.user.id);
    const asset = resolveUserAsset(user);
    const amountRaw = parseMinorUnits(raw, asset === "USDC" ? 6 : 9);
    if (!amountRaw) {
      await replyEphemeral(interaction, "Enter a positive amount.");
      return true;
    }
    const fromMessage =
      typeof interaction.isFromMessage === "function"
        ? interaction.isFromMessage()
        : false;
    await completeTicketQuote(interaction, code, side, asset, amountRaw, fromMessage);
    return true;
  }

  // ---- Phase 14: ephemeral multi-user Co-Host panel -----------------------

  const COHOST_PRESETS_USDC_E6 = [2_000_000n, 5_000_000n, 10_000_000n] as const;
  const COHOST_MODAL_PREFIX = "d:modal:cohost:";
  const COHOST_MODAL_AMOUNT = "d:modal:cohost:amount";

  function isCohostTerminalStatus(status: string | null | undefined): boolean {
    return status === "LOCKED" || status === "RESOLVED" || status === "REFUNDED";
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

  async function countMarketCohosts(marketPda: string): Promise<number> {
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

  async function readCohostBalance(
    user: { walletPubkey?: string | null } | null,
  ): Promise<bigint | null> {
    if (!user?.walletPubkey || !deps.loadWalletBalances) return null;
    try {
      const balances = await deps.loadWalletBalances(user.walletPubkey);
      return balances.usdcE6;
    } catch (error) {
      logSafeWarn(logger, "discord: cohost balance read failed", error);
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

  function buildCohostAmountModal(shortCode: string): ModalBuilder {
    const input = new TextInputBuilder()
      .setCustomId(COHOST_MODAL_AMOUNT)
      .setLabel("Amount (USDC, $2–$10)")
      .setStyle(TextInputStyle.Short)
      .setRequired(true)
      .setMaxLength(12);
    return new ModalBuilder()
      .setCustomId(`${COHOST_MODAL_PREFIX}${shortCode}`)
      .setTitle("Custom Co-Host amount")
      .addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(input));
  }

  function buildCohostPanelComponents(
    shortCode: string,
    presets: readonly bigint[],
  ): ActionRowBuilder<ButtonBuilder>[] {
    const rows: ActionRowBuilder<ButtonBuilder>[] = [];
    if (presets.length > 0) {
      rows.push(
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          ...presets.map((amount) =>
            new ButtonBuilder()
              .setCustomId(`d:cohost:p:${shortCode}:${amount.toString(36)}`)
              .setLabel(`$${Number(amount) / 1_000_000}`)
              .setStyle(ButtonStyle.Primary),
          ),
        ),
      );
    }
    rows.push(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(`d:cohost:c:${shortCode}`)
          .setLabel("✏️ Custom Amount")
          .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
          .setCustomId("d:cohost:d")
          .setLabel("✕ Dismiss")
          .setStyle(ButtonStyle.Secondary),
      ),
    );
    return rows;
  }

  /** Public-card `[ 💧 Co-Host ]` (`c:<CODE>`) → private ephemeral panel. */
  async function handleCohostButton(
    interaction: ButtonLike,
    shortCode: string,
  ): Promise<void> {
    await deferEphemeral(interaction);
    const market = await loadMarket(shortCode);
    if (!market) {
      await replyEphemeral(interaction, "Market not found.");
      return;
    }
    if (isCohostTerminalStatus(market.status)) {
      await replyEphemeral(
        interaction,
        "This market is closed; Co-Host is unavailable.",
      );
      return;
    }
    const user = await loadUser(interaction.user.id);
    const balance = await readCohostBalance(user);
    const cohostCount = await countMarketCohosts(market.marketPda);
    const hasWallet = Boolean(user?.walletPubkey);
    const userCap = user?.maxTxUsdcE6 ?? 0n;
    const presets = hasWallet
      ? COHOST_PRESETS_USDC_E6.filter(
          (amount) =>
            amount >= MIN_POOL_SEED_USDC_E6 &&
            amount <= DEV_SAFETY_CAPS.MAX_SEED_USDC_E6 &&
            amount <= userCap &&
            (balance === null || balance >= amount),
        )
      : [];
    const lines = [
      `💧 Co-Host ${shortCode}`,
      `Pool: ${formatUsdc(market.poolUsdcE6)}`,
      `Co-hosts: ${cohostCount}`,
      hasWallet
        ? `Your balance: ${balance === null ? "unavailable" : formatUsdc(balance)} USDC`
        : "Open /wallet to create or import a wallet before Co-Hosting.",
      "",
      hasWallet
        ? `Seed a private tranche (${formatUsdc(MIN_POOL_SEED_USDC_E6)}–${formatUsdc(DEV_SAFETY_CAPS.MAX_SEED_USDC_E6)}):`
        : "Then tap Co-Host again.",
    ];
    await interaction.editReply({
      content: lines.join("\n"),
      components: hasWallet ? buildCohostPanelComponents(shortCode, presets) : buildCohostPanelComponents(shortCode, []),
      flags: MessageFlags.Ephemeral,
    });
  }

  /**
   * Phase 14 — shared pre-flight + deposit + receipt. The interaction must
   * already be deferred ephemerally; rejections spend no deposit / DB write.
   */
  async function completeCohostDeposit(
    interaction: ButtonLike | ModalSubmitLike,
    shortCode: string,
    amountUsdcE6: bigint,
  ): Promise<void> {
    if (deps.liveTradingEnabled === false) {
      await replyEphemeral(interaction, "Live trading is disabled.");
      return;
    }
    const market = await loadMarket(shortCode);
    if (!market) {
      await replyEphemeral(interaction, "Unknown market code.");
      return;
    }
    if (isCohostTerminalStatus(market.status)) {
      await replyEphemeral(
        interaction,
        "This market is closed; Co-Host is unavailable.",
      );
      return;
    }
    const user = await loadUser(interaction.user.id);
    if (
      !user?.id ||
      !user.walletPubkey ||
      !user.encSecretKeyB64 ||
      !user.encIvB64 ||
      !user.encAuthTagB64
    ) {
      await replyEphemeral(
        interaction,
        "Open /wallet to create a wallet before Co-Hosting.",
      );
      return;
    }
    if (amountUsdcE6 < MIN_POOL_SEED_USDC_E6) {
      await replyEphemeral(
        interaction,
        `Co-Host amount must be at least ${formatUsdc(MIN_POOL_SEED_USDC_E6)}.`,
      );
      return;
    }
    if (amountUsdcE6 > DEV_SAFETY_CAPS.MAX_SEED_USDC_E6) {
      await replyEphemeral(
        interaction,
        `Co-Host amount must be at most ${formatUsdc(DEV_SAFETY_CAPS.MAX_SEED_USDC_E6)}.`,
      );
      return;
    }
    if (amountUsdcE6 > user.maxTxUsdcE6) {
      await replyEphemeral(
        interaction,
        `That exceeds your per-transaction cap (${formatUsdc(user.maxTxUsdcE6)}).`,
      );
      return;
    }
    const balance = await readCohostBalance(user);
    if (balance !== null && balance < amountUsdcE6) {
      await replyEphemeral(
        interaction,
        `Insufficient USDC: you have ${formatUsdc(balance)}, need ${formatUsdc(amountUsdcE6)}.`,
      );
      return;
    }
    const deposit = deps.depositLiquidity;
    if (!deposit) {
      await replyEphemeral(
        interaction,
        "Co-Host deposits are unavailable in this build.",
      );
      return;
    }
    const chatId = interaction.channelId ?? interaction.channel?.id ?? "";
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
        chatId,
        amountUsdcE6,
        idempotencyKey: `cohost:${interaction.user.id}:${now()}`,
      });
    } catch (error) {
      logSafeError(logger, "discord: join cohost deposit failed", error, {
        userId: user.id,
        marketPda: market.marketPda,
      });
      result = { executed: false, reason: "deposit failed" };
    }
    if (!result.executed || !result.signature) {
      await replyEphemeral(
        interaction,
        `Co-Host deposit was not executed${result.reason ? ` (${result.reason})` : ""}.`,
      );
      return;
    }
    if (result.ledgerPersisted === false) {
      await replyEphemeral(
        interaction,
        "Deposit confirmed on-chain; ledger reconciliation pending — contact support.",
      );
      return;
    }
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
    try {
      await deps.db
        .update(groupSyndications)
        .set({ isDirty: true, lastActivityAt: new Date() })
        .where(eq(groupSyndications.marketPda, market.marketPda));
    } catch {
      // Best-effort: the broadcaster has the direct ledger aggregate.
    }
    const refreshed = await loadMarket(shortCode);
    const poolUsdcE6 =
      refreshed?.poolUsdcE6 ?? market.poolUsdcE6 + amountUsdcE6;
    await replyEphemeral(
      interaction,
      cohostReceiptText({
        shortCode: market.shortCode,
        amountUsdcE6,
        poolUsdcE6,
        signature: result.signature,
      }),
    );
  }

  /** Route `d:cohost:*` button custom ids. */
  async function handleCohostButtonCustomId(
    interaction: ButtonLike,
    customId: string,
  ): Promise<void> {
    if (customId === "d:cohost:d") {
      await replyEphemeral(interaction, "Dismissed.", []);
      return;
    }
    const custom = /^d:cohost:c:(.+)$/.exec(customId);
    if (custom?.[1]) {
      // Modal must be shown immediately — never after deferReply.
      await interaction.showModal(buildCohostAmountModal(custom[1]));
      return;
    }
    const preset = /^d:cohost:p:([^:]+):([0-9a-z]+)$/.exec(customId);
    if (preset?.[1]) {
      const amountUsdcE6 = parseBase36BigInt(preset[2] ?? "");
      await deferEphemeral(interaction);
      if (amountUsdcE6 === null) {
        await replyEphemeral(interaction, "That Co-Host amount is invalid.");
        return;
      }
      await completeCohostDeposit(interaction, preset[1], amountUsdcE6);
      return;
    }
    await replyEphemeral(interaction, "This action is no longer available.");
  }

  /** Handle the custom Co-Host amount modal; returns true when consumed. */
  async function handleCohostModal(
    interaction: ModalSubmitLike,
  ): Promise<boolean> {
    if (!interaction.customId.startsWith(COHOST_MODAL_PREFIX)) return false;
    const code = interaction.customId.slice(COHOST_MODAL_PREFIX.length);
    // Defer ephemerally BEFORE any on-chain work.
    await deferEphemeral(interaction);
    const raw = interaction.fields.getTextInputValue(COHOST_MODAL_AMOUNT);
    const amountUsdcE6 = parseMinorUnits(raw, 6);
    if (amountUsdcE6 === null) {
      await replyEphemeral(
        interaction,
        `Enter a USDC amount between ${formatUsdc(MIN_POOL_SEED_USDC_E6)} and ${formatUsdc(DEV_SAFETY_CAPS.MAX_SEED_USDC_E6)}.`,
      );
      return true;
    }
    await completeCohostDeposit(interaction, code, amountUsdcE6);
    return true;
  }

  // ---- wallet action nonces (delete/export confirmation) ------------------

  interface WalletNonceEntry {
    readonly userId: string;
    readonly walletPubkey: string;
    readonly kind: "delete" | "export";
    readonly expiresAtMs: number;
  }
  const WALLET_NONCE_TTL_MS = 60_000;
  const walletNonces = new Map<string, WalletNonceEntry>();

  function issueWalletNonce(
    userId: string,
    walletPubkey: string,
    kind: "delete" | "export",
  ): string {
    if (walletNonces.size >= 1_000) {
      const oldest = walletNonces.keys().next();
      if (!oldest.done) walletNonces.delete(oldest.value);
    }
    const nonce = Bun.randomUUIDv7();
    walletNonces.set(nonce, {
      userId,
      walletPubkey,
      kind,
      expiresAtMs: now() + WALLET_NONCE_TTL_MS,
    });
    return nonce;
  }

  function consumeWalletNonce(
    nonce: string,
    userId: string,
    walletPubkey: string,
    kind: "delete" | "export",
  ): boolean {
    const entry = walletNonces.get(nonce);
    if (!entry) return false;
    walletNonces.delete(nonce);
    if (now() >= entry.expiresAtMs) return false;
    return (
      entry.userId === userId &&
      entry.walletPubkey === walletPubkey &&
      entry.kind === kind
    );
  }

  // ---- card buttons (bet / refresh / cohost / portfolio) ------------------

  async function issueConfirmQuote(
    interaction: DiscordInteractionLike,
    binding: ConfirmBinding,
  ): Promise<void> {
    const market = await loadMarket(binding.shortCode);
    const preview = await buildQuotePreview(binding, market);
    const nonce = nonceStore.issue(binding);
    await deferEphemeral(interaction);
    await interaction.editReply({
      content: `Confirm wager?\n${preview}`,
      components: toDiscordComponents(confirmButtons(nonce, binding.asset)),
      flags: MessageFlags.Ephemeral,
    });
  }

  async function buildQuotePreview(
    binding: ConfirmBinding,
    market: DiscordMarketLookup | null,
  ): Promise<string> {
    const amountLabel =
      binding.asset === "USDC"
        ? `${(Number(binding.amountRaw) / 1_000_000).toFixed(2)} USDC`
        : `${(Number(binding.amountRaw) / 1_000_000_000).toFixed(2)} SOL`;
    let preview = `${binding.side} ${amountLabel} on ${binding.shortCode}`;
    if (!market) return preview;
    const fresh = (candidate: PoolState | undefined): boolean =>
      candidate != null &&
      (!isPoolStale(candidate) ||
        deps.isMarketFresh?.(market.marketPda) === true);
    let state = getPoolState(market.marketPda);
    if (!fresh(state)) {
      try {
        const refreshed = await deps.refreshMarketState?.(market.marketPda);
        if (refreshed) state = refreshed;
      } catch {
        // Fall through to stale warning.
      }
    }
    if (!state || !fresh(state)) {
      return `${preview}\n⚠️ Live price is stale; it will refresh before execution.`;
    }
    let quoteAmount = binding.amountRaw;
    if (binding.asset === "SOL") {
      try {
        const solUsdE6 = deps.getSolUsdE6 ? await deps.getSolUsdE6() : 0n;
        if (solUsdE6 > 0n) {
          quoteAmount = (binding.amountRaw * solUsdE6) / 1_000_000_000n;
        }
      } catch {
        // Keep default conversion.
      }
    }
    let missingAtaCount = 0;
    let reimbUsdcE6 = 0n;
    if (deps.estimateAtaSetup) {
      try {
        const estimate = await deps.estimateAtaSetup(
          binding.userId.toString(),
          market.marketPda,
        );
        missingAtaCount = estimate.missingAtaCount;
        reimbUsdcE6 = estimate.reimbUsdcE6;
      } catch {
        // Best-effort.
      }
    }
    if (quoteAmount > 0n) {
      try {
        const quote = quotePool(state, {
          direction: binding.side === "YES" ? "usdcToYes" : "usdcToNo",
          amountInRaw: quoteAmount,
          slippageBps: 200,
          missingAtaCount,
          rentReimbUsdcE6: reimbUsdcE6,
          cardYesPriceBps: priceBpsFromPoolState(state),
        });
        preview += `\nEst. fill ${(quote.estFillPriceBps / 100).toFixed(2)}¢ · impact ${quote.priceImpactBps} bps`;
      } catch {
        // Keep generic preview.
      }
    }
    return preview;
  }

  async function handleCardButton(
    interaction: ButtonLike,
    payload: CallbackPayload,
  ): Promise<void> {
    switch (payload.type) {
      case "ticket": {
        await handleTicketButton(interaction, payload.shortCode, payload.side);
        return;
      }
      case "bet": {
        const amountRaw = payload.amountUsdcE6 ?? payload.amountLamports;
        if (amountRaw === undefined || amountRaw <= 0n) {
          await replyEphemeral(interaction, "That wager amount is invalid.");
          return;
        }
        const user = await loadUser(interaction.user.id);
        const asset = payload.asset ?? resolveUserAsset(user);
        const err = await validateWagerAmount(asset, amountRaw, user);
        if (err) {
          await replyEphemeral(interaction, err);
          return;
        }
        const binding: ConfirmBinding = {
          platform: "DISCORD",
          userId: BigInt(interaction.user.id),
          shortCode: payload.shortCode,
          side: payload.side,
          asset,
          amountRaw,
          quoteTs: now(),
        };
        await issueConfirmQuote(interaction, binding);
        return;
      }
      case "confirm": {
        const entry = nonceStore.peek(payload.nonce);
        if (
          !entry ||
          entry.binding.platform !== "DISCORD" ||
          entry.binding.userId !== BigInt(interaction.user.id)
        ) {
          await replyEphemeral(
            interaction,
            "This confirmation expired. Tap the card again.",
          );
          return;
        }
        const binding = entry.binding;
        // D8: availability pre-check BEFORE consuming the nonce.
        const unavailable = deps.executeWager
          ? deps.liveTradingEnabled === false
            ? "Live trading is disabled."
            : null
          : "Trading is not enabled in this build.";
        if (unavailable) {
          await replyEphemeral(interaction, unavailable);
          return;
        }
        // D9: re-validate against fresh state.
        const market = await loadMarket(binding.shortCode);
        const freshUser = await loadUser(interaction.user.id);
        if (!freshUser?.id || !market) {
          await replyEphemeral(interaction, "This wager is no longer available.");
          return;
        }
        if (
          market.status === "RESOLVED" ||
          market.status === "REFUNDED" ||
          market.status === "LOCKED"
        ) {
          await replyEphemeral(interaction, "This market is no longer accepting wagers.");
          return;
        }
        const revalidate = await validateWagerAmount(
          binding.asset,
          binding.amountRaw,
          freshUser,
        );
        if (revalidate) {
          await replyEphemeral(interaction, revalidate);
          return;
        }
        const consumed = nonceStore.consume(payload.nonce, binding);
        if (!consumed) {
          await replyEphemeral(interaction, "This confirmation was already used.");
          return;
        }
        // D8: remove the ticket/quote ephemeral, show "Submitting…", then post
        // an ephemeral receipt (tx link on success / error on failure).
        if (interaction.deleteReply) {
          await interaction.deleteReply().catch(() => undefined);
        }
        if (interaction.followUp) {
          await interaction
            .followUp({ content: "Submitting…", flags: MessageFlags.Ephemeral })
            .catch(() => undefined);
        }
        let result: { ok: boolean; message?: string };
        try {
          result = await deps.executeWager!({
            userId: interaction.user.id,
            marketPda: market.marketPda,
            side: binding.side,
            asset: binding.asset,
            amountRaw: binding.amountRaw,
            sourceChatId:
              interaction.channelId ?? interaction.channel?.id ?? undefined,
          });
        } catch {
          result = { ok: false, message: "Wager failed. Please try again." };
        }
        const receipt =
          result.message ??
          (result.ok ? "Wager submitted." : "Wager not submitted.");
        if (interaction.followUp) {
          await interaction
            .followUp({ content: receipt, flags: MessageFlags.Ephemeral })
            .catch(() => undefined);
        }
        return;
      }
      case "cancel": {
        if (payload.nonce) nonceStore.release(payload.nonce);
        // No tombstone: collapse the quote message in place instead of deleting.
        const collapse = {
          content: "❌ Wager cancelled.",
          embeds: [],
          components: [],
        };
        if (
          !ephemeralDeferred(interaction) &&
          typeof interaction.update === "function"
        ) {
          await interaction.update(collapse);
        } else {
          await interaction.editReply(collapse);
        }
        return;
      }
      case "toggle": {
        // `t:<nonce>` toggles the quote asset; otherwise a card refresh.
        const entry = nonceStore.peek(payload.shortCode);
        if (entry && interaction.deleteReply) {
          await interaction.deleteReply().catch(() => undefined);
        }
        if (entry) {
          const nextAsset: "USDC" | "SOL" =
            entry.binding.asset === "USDC" ? "SOL" : "USDC";
          // D6: reuse Telegram's exact conversion (+3% buffer + ATA rent).
          let extraUsdcE6 = 0n;
          if (nextAsset === "SOL" && deps.estimateAtaSetup) {
            try {
              const market = await loadMarket(entry.binding.shortCode);
              if (market) {
                const est = await deps.estimateAtaSetup(
                  entry.binding.userId.toString(),
                  market.marketPda,
                );
                extraUsdcE6 = est.reimbUsdcE6;
              }
            } catch {
              // Best-effort ATA rent inclusion.
            }
          }
          let solUsdE6: bigint | null = null;
          if (deps.getSolUsdE6) {
            try {
              solUsdE6 = await deps.getSolUsdE6();
            } catch {
              solUsdE6 = null;
            }
          }
          const nextAmount = convertAmountPure({
            amount: entry.binding.amountRaw,
            from: entry.binding.asset,
            to: nextAsset,
            solUsdE6,
            extraUsdcE6,
            devSafetyCaps: deps.config.devSafetyCaps,
          });
          nonceStore.release(payload.shortCode);
          await issueConfirmQuote(interaction, {
            ...entry.binding,
            asset: nextAsset,
            amountRaw: nextAmount,
            quoteTs: now(),
          });
          return;
        }
        await handleRefreshButton(interaction, payload.shortCode);
        return;
      }
      case "refresh":
        await handleRefreshButton(interaction, payload.shortCode);
        return;
      case "portfolio": {
        await deferEphemeral(interaction);
        const user = await loadUser(interaction.user.id);
        const input = await loadPortfolio(user);
        await replyEphemeral(
          interaction,
          formatPortfolioText(input, { markup: "markdown" }),
        );
        return;
      }
      case "claim": {
        if (payload.asset === "LP") {
          await handleLpWithdrawButton(interaction, payload.shortCode);
          return;
        }
        await deferEphemeral(interaction);
        // DM-only; identity is server-derived from the interaction.
        if (!isDirectMessage(interaction)) {
          await replyEphemeral(
            interaction,
            "Open /portfolio in a DM to claim winnings.",
          );
          return;
        }
        if (!deps.claimWinnings) {
          await replyEphemeral(interaction, "Claims are unavailable in this build.");
          return;
        }
        const user = await loadUser(interaction.user.id);
        if (!user?.id) {
          await replyEphemeral(
            interaction,
            "Open /wallet to create a wallet first.",
          );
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
        await replyEphemeral(
          interaction,
          claimResultMessage(payload.shortCode, result),
        );
        return;
      }
      case "cohost": {
        // Phase 14: private ephemeral panel (stale/terminal fails closed inside).
        await handleCohostButton(interaction, payload.shortCode);
        return;
      }
      default:
        await replyEphemeral(interaction, "Open /portfolio to manage positions.");
    }
  }

  const REFRESH_DEBOUNCE_MS = 3_000;
  const refreshCooldown = new Map<string, number>();

  /**
   * Phase 13: DM fail-safe LP withdraw (`c:<CODE>:LP`). DM-only, server-derived
   * identity; group/forged taps are refused. A successful withdraw marks
   * syndications dirty inside the shared service.
   */
  async function handleLpWithdrawButton(
    interaction: ButtonLike,
    shortCode: string,
  ): Promise<void> {
    await deferEphemeral(interaction);
    if (!isDirectMessage(interaction)) {
      await replyEphemeral(
        interaction,
        "Open /portfolio in a DM to withdraw LP.",
      );
      return;
    }
    if (!deps.withdrawLiquidity) {
      await replyEphemeral(
        interaction,
        "LP withdrawal is unavailable in this build.",
      );
      return;
    }
    const user = await loadUser(interaction.user.id);
    if (!user?.id) {
      await replyEphemeral(
        interaction,
        "Open /wallet to create a wallet first.",
      );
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
    await replyEphemeral(interaction, withdrawLpResultMessage(shortCode, result));
  }

  async function handleRefreshButton(
    interaction: ButtonLike,
    shortCode: string,
  ): Promise<void> {
    const channelId = interaction.channelId ?? interaction.channel?.id ?? "";
    const nowMs = now();
    const last = refreshCooldown.get(channelId) ?? 0;
    await deferEphemeral(interaction);
    if (channelId && nowMs - last < REFRESH_DEBOUNCE_MS) {
      await replyEphemeral(
        interaction,
        "Refresh is cooling down — try again in a moment.",
      );
      return;
    }
    if (channelId) refreshCooldown.set(channelId, nowMs);
    const market = await loadMarket(shortCode);
    if (!market) {
      await replyEphemeral(interaction, "Market not found.");
      return;
    }
    try {
      await deps.refreshMarketState?.(market.marketPda);
    } catch {
      // Fall back to cached state.
    }
    const model = await buildDiscordModel(market, channelId);
    const card = renderDiscordMarketCard(model);
    const messageId = interaction.message?.id ?? "";
    if (deps.refreshCardNow && channelId && messageId) {
      try {
        await deps.refreshCardNow({
          marketPda: market.marketPda,
          chatId: channelId,
          messageId,
          rendered: { embed: card.embed, rows: card.rows },
        });
      } catch {
        // Best-effort live refresh via the broadcaster.
      }
      return;
    }
    // Never edit the card here: only mark it dirty for the broadcaster.
    try {
      await deps.db
        .update(groupSyndications)
        .set({ isDirty: true, lastActivityAt: new Date(now()) })
        .where(
          and(
            eq(groupSyndications.marketPda, market.marketPda),
            eq(groupSyndications.platform, "DISCORD"),
            eq(groupSyndications.chatId, channelId),
          ),
        );
    } catch {
      // Best-effort.
    }
  }

  // ---- dispatch -----------------------------------------------------------

  const handlers: DiscordHandlers = {
    async handleCommand(interaction) {
      switch (interaction.commandName) {
        case "wallet":
          await handleWallet(interaction);
          return;
        case "portfolio":
          await handlePortfolio(interaction);
          return;
        case "predict":
          await handlePredictCommand(interaction);
          return;
        case "wager":
          await handleWagerCommand(interaction);
          return;
        case "join":
          await handleJoinCommand(interaction);
          return;
        case "cap":
          await handleCapCommand(interaction);
          return;
        case "create":
          await handleCreateCommand(interaction);
          return;
        case "resolve":
          await handleResolveCommand(interaction);
          return;
        case "help":
          await handleHelpCommand(interaction);
          return;
        case "link":
          await handleLinkCommand(interaction);
          return;
        default:
          await replyEphemeral(interaction, "Unknown command.");
      }
    },
    async handleButton(interaction) {
      const customId = interaction.customId;
      if (customId.startsWith("d:cohost:")) {
        await handleCohostButtonCustomId(interaction, customId);
        return;
      }
      if (customId.startsWith("d:wallet:")) {
        await handleWalletButton(interaction);
        return;
      }
      if (customId.startsWith("d:link:")) {
        if (customId === "d:link:unlink") {
          await handleDiscordUnlinkPrompt(interaction);
          return;
        }
        if (customId === "d:link:cancel") {
          await replyEphemeral(interaction, "Cancelled.");
          return;
        }
        if (customId.startsWith("d:link:unlinkyes:")) {
          await handleDiscordUnlinkConfirm(
            interaction,
            customId.slice("d:link:unlinkyes:".length),
          );
          return;
        }
        await replyEphemeral(interaction, "This action is no longer available.");
        return;
      }
      if (customId === "d:ticket:cancel") {
        // Stake-picker cancel: collapse in place, never tombstone/defer.
        const collapse = {
          content: "❌ Wager cancelled.",
          embeds: [],
          components: [],
        };
        if (
          !ephemeralDeferred(interaction) &&
          typeof interaction.update === "function"
        ) {
          await interaction.update(collapse);
        } else {
          await interaction.editReply(collapse);
        }
        return;
      }
      if (customId.startsWith("j:")) {
        await handlePredictButton(interaction);
        return;
      }
      const decoded = decodeCallbackData(customId);
      if (!decoded) {
        await replyEphemeral(interaction, "This action is no longer available.");
        return;
      }
      await handleCardButton(interaction, decoded);
    },
    async handleSelectMenu(interaction) {
      if (interaction.customId.startsWith("d:wallet:menu")) {
        await handleWalletMenuSelect(interaction);
        return;
      }
      if (interaction.customId.startsWith(TICKET_SELECT_PREFIX)) {
        await handleTicketSelect(interaction);
        return;
      }
    },
    async handleModal(interaction) {
      if (await handleTicketModal(interaction)) return;
      if (await handleCohostModal(interaction)) return;
      if (interaction.customId !== IMPORT_KEY_MODAL_ID) return;
      // LOCKED: defer ephemeral FIRST, then read + provision the raw input.
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      let raw: string | undefined;
      try {
        raw = interaction.fields.getTextInputValue(IMPORT_KEY_INPUT_ID);
        await provision(interaction, "IMPORT", raw);
      } finally {
        // Scrub the local reference; never log the raw input.
        raw = "";
      }
    },
  };

  // ---- client wiring ------------------------------------------------------

  if (typeof client.on === "function") {
    client.on(Events.InteractionCreate, (interaction: unknown) => {
      const candidate = interaction as {
        isChatInputCommand?: () => boolean;
        isButton?: () => boolean;
        isStringSelectMenu?: () => boolean;
        isModalSubmit?: () => boolean;
      };
      void (async () => {
        try {
          if (candidate.isChatInputCommand?.()) {
            await handlers.handleCommand(interaction as ChatInputLike);
          } else if (candidate.isButton?.()) {
            await handlers.handleButton(interaction as ButtonLike);
          } else if (candidate.isStringSelectMenu?.()) {
            await handlers.handleSelectMenu(interaction as SelectMenuLike);
          } else if (candidate.isModalSubmit?.()) {
            await handlers.handleModal(interaction as ModalSubmitLike);
          }
        } catch {
          // Never log raw interaction payloads / key material.
        }
      })();
    });
    client.on(Events.Error, () => {
      logger?.warn?.("discord: client error");
    });
  }

  let started = false;
  return {
    client,
    nonceStore,
    handlers,
    async start() {
      if (started) return;
      started = true;
      const token = deps.config.DISCORD_BOT_TOKEN;
      if (!token) return;
      if (deps.autoLogin === false) return;
      await client.login(token);
    },
    async destroy() {
      try {
        await client.destroy();
      } catch {
        // Already destroyed.
      }
    },
  };
}
