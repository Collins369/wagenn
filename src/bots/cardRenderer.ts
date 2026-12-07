/**
 * Platform-agnostic market card renderer + compact callback_data codec.
 *
 * Phase 2 targets Telegram; the model/codec intentionally stay platform-neutral
 * so Phase 3 (Discord) can reuse them without schema or contract churn.
 *
 * Money stays integer minor units; this module only formats for display.
 */
import { DEV_SAFETY_CAPS, SAFETY_LIMITS } from "../config";
import { getQuickBetPresets } from "../core/canonical";

/** Chat platforms that render the shared card model. */
export type CardPlatform = "TELEGRAM" | "DISCORD";

/** Honest market-status badge set (Blueprint §4.5). */
export type CardStatus =
  | "FUNDING"
  | "THIN"
  | "LIVE"
  | "LOCKED"
  | "RESOLVED"
  | "REFUNDED";

/** Resolver identity shown on every card. */
export type CardResolver =
  | { readonly kind: "AUTO" }
  | { readonly kind: "ADMIN"; readonly handle: string };

/** Platform-agnostic card model. No PII / private identifiers. */
export interface MarketCardModel {
  readonly shortCode: string;
  readonly question: string;
  readonly status: CardStatus;
  readonly yesPriceBps: number;
  readonly poolUsdcE6: bigint;
  readonly volumeUsdcE6: bigint;
  readonly uniqueTraders: number;
  readonly chatCount: number;
  readonly expiryTs: bigint;
  readonly resolver: CardResolver;
  readonly devSafetyCaps?: boolean;
  readonly presetAsset?: "USDC" | "SOL";
  /** Quote asset for the quick-bet buttons (defaults to `presetAsset`). */
  readonly asset?: "USDC" | "SOL";
  readonly winningSide?: "YES" | "NO" | null;
  readonly nowSecs?: bigint;
  /** Market creator display name (`@username` or fallback `"Wagenn"`). */
  readonly creatorName?: string | null;
  /** Legacy group co-host display name (no longer rendered). */
  readonly cohostName?: string | null;
  /** Legacy group join-tier flag (no longer gates the Co-Host button). */
  readonly isCohosted?: boolean;
  /** Phase 14 — distinct active Co-Host count for the market (`Co-hosts: N`). */
  readonly cohostCount?: number;
  /** Public Solscan/Hermes proof (Solscan tx or Pyth Hermes) on a RESOLVED card. */
  readonly resolutionProofUrl?: string | null;
}

/**
 * Resolve a Telegram creator/co-host display handle from a user row.
 * Requires a real Telegram identity (tg_id) and a valid username; rejects
 * blank, raw-pubkey-like, and `canary*` (CLI/protocol) usernames.
 */
export function resolveUsernameHandle(
  username?: string | null,
): string | null {
  const raw = username?.trim();
  if (!raw) return null;
  const handle = raw.replace(/^@+/, "");
  if (handle.length === 0 || handle.length > 32) return null;
  // Raw Solana pubkeys (base58, 32–44 chars) must never appear as a name.
  if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(handle)) return null;
  if (/^canary/i.test(handle)) return null;
  return `@${handle}`;
}

export function resolveTelegramDisplayName(input: {
  readonly username?: string | null;
  readonly tgId?: bigint | number | string | null;
}): string | null {
  if (input.tgId === null || input.tgId === undefined || input.tgId === "") {
    return null;
  }
  return resolveUsernameHandle(input.username);
}

/** `Creator:` value — a Telegram handle, otherwise always `"Wagenn"`. */
export function resolveCreatorName(input: {
  readonly username?: string | null;
  readonly tgId?: bigint | number | string | null;
}): string {
  return resolveTelegramDisplayName(input) ?? "Wagenn";
}

/** Telegram Bot API button style (Bot API 10.x). */
export type ButtonStyle = "primary" | "success" | "danger";

/** One inline keyboard button (callback or copy_text). */
export interface CardButton {
  readonly text: string;
  /** Callback payload; omitted for `copy_text` buttons. */
  readonly callbackData?: string;
  readonly style?: ButtonStyle;
  /** When present, the button copies this text instead of firing a callback. */
  readonly copyText?: { readonly text: string };
}

/** Rendered card: Telegram-HTML (or Discord-markdown) text + button grid. */
export interface RenderedCard {
  readonly text: string;
  readonly buttons: CardButton[][];
}

/** Telegram's hard callback_data ceiling, in UTF-8 bytes. */
export const MAX_CALLBACK_DATA_BYTES = 64;

/** Public brand link rendered in the card footer (`Wager with wagenn`). */
export const WAGENN_BRAND_URL = "https://x.com/dili369_";

const clampBps = (value: number): number => {
  if (!Number.isFinite(value)) return 0;
  return Math.min(10_000, Math.max(0, Math.round(value)));
};

const escapeHtml = (value: string): string =>
  value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

/**
 * Discord-markdown-safe escaping: escapes characters that could otherwise
 * inject formatting (`\ * _ ~ ` | [ ] < >`). Unlike `escapeHtml` it never
 * emits `&amp;`/`&lt;` entities, so card text renders cleanly in Discord.
 */
const escapeMarkdown = (value: string): string =>
  value.replace(/([\\*_~`|\[\]<>])/g, "\\$1");

function groupDigits(value: bigint): string {
  const raw = value.toString();
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    if (i > 0 && (raw.length - i) % 3 === 0) out += ",";
    out += raw[i];
  }
  return out;
}

/** Format a micro-USDC amount as `$1`, `$1,000`, or `$2.50`. */
export function formatUsdc(e6: bigint): string {
  const negative = e6 < 0n;
  const abs = negative ? -e6 : e6;
  const whole = abs / 1_000_000n;
  const frac = abs % 1_000_000n;
  let body = groupDigits(whole);
  if (frac !== 0n) {
    const decimals = frac.toString().padStart(6, "0").slice(0, 2).replace(/0+$/, "");
    if (decimals.length > 0) body += `.${decimals}`;
  }
  return `${negative ? "-" : ""}$${body}`;
}

/** A visual YES/NO odds bar using filled (`█`) and empty (`░`) cells. */
export function formatOddsBar(yesPriceBps: number, cells = 20): string {
  const width = Number.isFinite(cells) ? Math.max(1, Math.floor(cells)) : 20;
  const bps = clampBps(yesPriceBps);
  const filled = Math.min(
    width,
    Math.max(0, Math.round((bps / 10_000) * width)),
  );
  return "█".repeat(filled) + "░".repeat(width - filled);
}

/**
 * Mobile-safe 2-line odds display: a single percentage line plus a compact
 * 12-block bar. `formatOddsBar` itself is unchanged for callers/tests.
 */
export function formatOddsBarLines(
  yesPriceBps: number,
  cells = 12,
): string {
  const bps = clampBps(yesPriceBps);
  const yesPct = Math.round(bps / 100);
  const noPct = 100 - yesPct;
  return [
    `🟢 YES ${yesPct}%  ·  🔴 NO ${noPct}%`,
    formatOddsBar(bps, cells),
  ].join("\n");
}

/**
 * Thresholds for the group card's `🔥 HOT` marker.
 */
export const HOT_MARKET_THRESHOLDS = Object.freeze({
  MIN_VOLUME_USDC_E6: 100_000_000n, // $100
  MIN_TRADERS: 10,
  MIN_MIRRORS: 3,
});

export function isHotMarket(
  model: Pick<MarketCardModel, "volumeUsdcE6" | "uniqueTraders" | "chatCount">,
): boolean {
  return (
    model.volumeUsdcE6 >= HOT_MARKET_THRESHOLDS.MIN_VOLUME_USDC_E6 &&
    model.uniqueTraders >= HOT_MARKET_THRESHOLDS.MIN_TRADERS &&
    model.chatCount >= HOT_MARKET_THRESHOLDS.MIN_MIRRORS
  );
}

/** Compact volume/pool display: `$2.20`, `$1.2K`, `$3.4M`. */
export function formatCompactUsd(usdcE6: bigint): string {
  const negative = usdcE6 < 0n;
  const abs = negative ? -usdcE6 : usdcE6;
  const sign = negative ? "-" : "";
  if (abs >= 1_000_000_000_000n) {
    return `${sign}$${(Number(abs) / 1_000_000_000_000).toFixed(1)}M`;
  }
  if (abs >= 1_000_000_000n) {
    return `${sign}$${(Number(abs) / 1_000_000_000).toFixed(1)}K`;
  }
  return `${sign}$${(Number(abs) / 1_000_000).toFixed(2)}`;
}

/** Countdown like `13d 11h 42m` (or `Ended`). */
export function formatEndsCountdown(
  expiryTs: bigint,
  nowSecs = BigInt(Math.floor(Date.now() / 1000)),
): string {
  const diff = expiryTs - nowSecs;
  if (diff <= 0n) return "Ended";
  const totalMinutes = diff / 60n;
  const days = totalMinutes / (60n * 24n);
  const hours = (totalMinutes % (60n * 24n)) / 60n;
  const minutes = totalMinutes % 60n;
  return `${days}d ${hours}h ${minutes}m`;
}

// ---------------------------------------------------------------------------
// Shared Portfolio formatter (DM + Group ephemeral)
// ---------------------------------------------------------------------------

export interface PortfolioBalanceSnapshot {
  readonly usdcE6: bigint;
  readonly lamports: bigint;
}

export interface PortfolioPositionLine {
  readonly shortCode: string;
  readonly side?: "YES" | "NO" | null;
  /** Raw outcome-token base units (6 decimals). */
  readonly shares?: bigint | null;
  readonly status?: string | null;
}

export interface PortfolioTextInput {
  readonly balances?: PortfolioBalanceSnapshot | null;
  readonly solUsdE6?: bigint | null;
  readonly openPositions?: readonly PortfolioPositionLine[];
  readonly closedPositions?: readonly PortfolioPositionLine[];
}

function formatUsd2(e6: bigint): string {
  const negative = e6 < 0n;
  const abs = negative ? -e6 : e6;
  const whole = abs / 1_000_000n;
  const cents = (abs % 1_000_000n) / 10_000n;
  return `${negative ? "-" : ""}$${whole}.${cents.toString().padStart(2, "0")}`;
}

function formatSolAmount(lamports: bigint): string {
  const negative = lamports < 0n;
  const abs = negative ? -lamports : lamports;
  const whole = abs / 1_000_000_000n;
  const fraction = (abs % 1_000_000_000n)
    .toString()
    .padStart(9, "0")
    .replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole}${
    fraction.length > 0 ? `.${fraction}` : ""
  }`;
}

function formatShareAmount(shares: bigint): string {
  const whole = shares / 1_000_000n;
  const fraction = (shares % 1_000_000n)
    .toString()
    .padStart(6, "0")
    .replace(/0+$/, "");
  return `${whole}${fraction.length > 0 ? `.${fraction}` : ""}`;
}

function formatPortfolioAssets(input: PortfolioTextInput): string {
  if (!input.balances) return "💼 Assets: Balance unavailable";
  const { usdcE6, lamports } = input.balances;
  let line = `💼 Assets: ${formatUsd2(usdcE6)} USDC · ${formatSolAmount(
    lamports,
  )} SOL`;
  if (input.solUsdE6 != null && input.solUsdE6 > 0n) {
    const totalE6 =
      usdcE6 + (lamports * input.solUsdE6) / 1_000_000_000n;
    line += ` (~${formatUsd2(totalE6)} total)`;
  }
  return line;
}

function formatPortfolioPosition(
  line: PortfolioPositionLine,
  markup: "html" | "markdown" = "html",
): string {
  const side = line.side ? ` ${line.side}` : "";
  const shares =
    line.shares != null ? ` ${formatShareAmount(line.shares)}` : "";
  const status = line.status ? ` · ${line.status}` : "";
  const code =
    markup === "markdown"
      ? escapeMarkdown(line.shortCode)
      : escapeHtml(line.shortCode);
  return `• ${code}${side}${shares}${status}`;
}

function formatPortfolioGroup(
  label: string,
  positions: readonly PortfolioPositionLine[],
  markup: "html" | "markdown" = "html",
): string {
  const bold =
    markup === "markdown"
      ? (text: string): string => `**${text}**`
      : (text: string): string => `<b>${text}</b>`;
  if (positions.length === 0) return `${bold(`${label} (0):`)} None`;
  return [
    `${bold(`${label} (${positions.length}):`)}`,
    ...positions.map((position) => formatPortfolioPosition(position, markup)),
  ].join("\n");
}

/**
 * Pure, platform-aware portfolio text shared by DM `/portfolio`, Group
 * ephemeral `📊 Portfolio`, and Discord `/portfolio` + wallet panel.
 *
 * The default (`"html"`) output is byte-identical to the Phase 2 formatter.
 * `"markdown"` emits `**bold**` headings and markdown-safe escaping (no HTML
 * entities), for Discord. It never emits relayer/balance telemetry.
 */
export function formatPortfolioText(
  input: PortfolioTextInput,
  options: { markup?: "html" | "markdown" } = {},
): string {
  const markup = options.markup ?? "html";
  return [
    formatPortfolioAssets(input),
    formatPortfolioGroup("Open", input.openPositions ?? [], markup),
    formatPortfolioGroup("Closed", input.closedPositions ?? [], markup),
  ].join("\n");
}

/** Resolver identity string (`Auto: Pyth` / `Admin: @handle`). */
export function formatResolverIdentity(model: MarketCardModel): string {
  if (model.resolver.kind === "AUTO") return "Auto: Pyth";
  const handle = model.resolver.handle.trim().replace(/^@+/, "");
  return handle.length > 0 ? `Admin: @${handle}` : "Admin: (unclaimed)";
}

/**
 * Compact card status for the header. Pool lives in the stats block and the
 * winner lives in the question blockquote, so neither is repeated here.
 */
function compactStatus(model: MarketCardModel): string {
  switch (model.status) {
    case "FUNDING":
      return "FUNDING";
    case "THIN":
      return "THIN";
    case "LIVE":
      return "LIVE";
    case "LOCKED":
      return "🔒 LOCKED";
    case "RESOLVED":
      return "✅ RESOLVED";
    case "REFUNDED":
      return "↩️ REFUNDED";
  }
}

/**
 * Terminal states (LOCKED/RESOLVED/REFUNDED) hide betting affordances and the
 * `🔥` activity marker; only active markets are promoted.
 */
function isTerminalStatus(status: CardStatus): boolean {
  return status === "RESOLVED" || status === "REFUNDED" || status === "LOCKED";
}

/**
 * Cards render ONLY the resolution proof. Any appended per-user payout proofs
 * (`... | claim: https://...`) are stripped so public cards stay clean.
 */
function resolutionProofOnly(
  url: string | null | undefined,
): string | null {
  if (!url) return null;
  const first = url.split(" | claim:")[0]?.trim();
  return first && first.length > 0 ? first : null;
}

interface ResolutionProof {
  readonly url: string;
  readonly label: string;
}

/**
 * Resolve the public resolution proof into a safe, labelled link.
 *
 * - Strips any per-user ` | claim:` suffixes so only the resolution proof is
 *   public; claim proofs and API keys are never appended.
 * - Accepts ONLY `https:` URLs; anything else yields no Proof line.
 * - Labels the link by host: Pyth Hermes snapshots vs. Solscan transactions,
 *   falling back to a neutral `Verify` label for any other host.
 *
 * The URL itself is preserved (minus claim suffixes): persisted proof URLs are
 * already API-key-free (`assertNoApiKeyInUrl`), and Pyth Hermes links rely on
 * their public feed-id query string, so it must not be stripped.
 */
function resolutionProof(
  url: string | null | undefined,
): ResolutionProof | null {
  const candidate = resolutionProofOnly(url);
  if (!candidate) return null;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  const host = parsed.hostname.toLowerCase();
  const label = host.endsWith("hermes.pyth.network")
    ? "Pyth Hermes"
    : host.endsWith("solscan.io")
      ? "Solscan"
      : "Verify";
  return { url: candidate, label };
}

/** USDC quick-bet preset labels, clamped to `DEV_SAFETY_CAPS` / thin pools. */
function usdcPresetLabels(model: MarketCardModel): string[] {
  return getQuickBetPresets(
    model.poolUsdcE6,
    model.devSafetyCaps ?? true,
  ).map((preset) => preset.label);
}

/** SOL quick-bet preset labels (lamport amounts, clamped under dev caps). */
function solPresetLabels(model: MarketCardModel): string[] {
  const base = [10_000_000n, 20_000_000n, 30_000_000n];
  const maxCap =
    model.devSafetyCaps === false
      ? null
      : DEV_SAFETY_CAPS.MAX_WAGER_LAMPORTS_E9;
  return base
    .filter((amount) => amount >= SAFETY_LIMITS.MIN_WAGER_LAMPORTS)
    .filter((amount) => maxCap === null || amount <= maxCap)
    .map((amount) => `${(Number(amount) / 1_000_000_000).toFixed(2)} SOL`);
}

function presetLabels(model: MarketCardModel): string[] {
  return model.presetAsset === "SOL"
    ? solPresetLabels(model)
    : usdcPresetLabels(model);
}

function renderMarketBody(model: MarketCardModel): string {
  const nowSecs = model.nowSecs ?? BigInt(Math.floor(Date.now() / 1000));
  const creator = model.creatorName?.trim() || "Wagenn";
  const cohostCount = Math.max(0, Math.trunc(model.cohostCount ?? 0));
  const bps = clampBps(model.yesPriceBps);
  const yesPct = Math.round(bps / 100);
  const noPct = 100 - yesPct;
  // `🔥` promotes active markets only; terminal states stay clean. (The request
  // snippet had `isTerminal` here — treated as a typo, matching the Discord
  // spec: hot is suppressed on LOCKED/RESOLVED/REFUNDED on BOTH platforms.)
  const hot =
    isHotMarket(model) && !isTerminalStatus(model.status) ? " 🔥" : "";
  const terminal = isTerminalStatus(model.status);
  const proof = resolutionProof(model.resolutionProofUrl);

  const quoteLines = [`<b>${escapeHtml(model.question)}</b>`, ""];
  if (model.status === "RESOLVED" && model.winningSide) {
    quoteLines.push(`🏆 Winner: <b>${escapeHtml(model.winningSide)}</b>`);
  }
  quoteLines.push(`🟩 YES ${yesPct}% : ${noPct}% NO 🟥`);
  quoteLines.push(formatOddsBar(bps, 12));

  return [
    // Telegram card header carries the share code (Discord's embed title does).
    `🎟️ <code>${escapeHtml(model.shortCode)}</code> · ${compactStatus(model)}${hot}`,
    "",
    `├ Creator: <b>${escapeHtml(creator)}</b>`,
    `└ Co-hosts: <b>${cohostCount}</b>`,
    "",
    `<blockquote>${quoteLines.join("\n")}</blockquote>`,
    "",
    `├ Pool: <b>${formatCompactUsd(model.poolUsdcE6)}</b>`,
    `├ VOL: <b>${formatCompactUsd(model.volumeUsdcE6)}</b>`,
    `├ Mirrors: <b>${model.chatCount}</b>`,
    `└ Traders: <b>${model.uniqueTraders}</b>`,
    "",
    ...(model.status === "RESOLVED" && proof
      ? [
          `Proof: <a href="${escapeHtml(proof.url)}">${escapeHtml(proof.label)}</a>`,
        ]
      : []),
    ...(terminal
      ? []
      : [`Ends: ${formatEndsCountdown(model.expiryTs, nowSecs)}`]),
    `Wager with <a href="${WAGENN_BRAND_URL}">wagenn</a>`,
  ].join("\n");
}

/**
 * Render the Telegram-HTML market state block (status, odds, volume, presets,
 * resolver). Kept question-free so callers can compose the full card with the
 * platform-appropriate question formatting.
 */
export function renderMarketCard(model: MarketCardModel): string {
  return renderMarketBody(model);
}

/**
 * Render the full group market card for a platform. Telegram gets the
 * Telegram-HTML body (`<blockquote>`, `<b>`, `<code>`), Discord gets the
 * markdown-safe body; production Discord still renders its embed via
 * `renderDiscordMarketCard`. Accepts `(platform, model)` or the legacy
 * `(model, platform)` order.
 */
export function renderCardForPlatform(
  platform: CardPlatform,
  model: MarketCardModel,
): string;
export function renderCardForPlatform(
  model: MarketCardModel,
  platform: CardPlatform,
): string;
export function renderCardForPlatform(
  first: CardPlatform | MarketCardModel,
  second: CardPlatform | MarketCardModel,
): string {
  const platform = (
    typeof first === "string" ? first : second
  ) as CardPlatform;
  const model = (
    typeof first === "string" ? second : first
  ) as MarketCardModel;
  return platform === "DISCORD"
    ? renderDiscordMarketBody(model)
    : renderMarketBody(model);
}

// ---------------------------------------------------------------------------
// Callback data codec (<= 64 UTF-8 bytes)
// ---------------------------------------------------------------------------

/** Compact callback grammar prefixes:
 *  b=bet a=asset p=position c=claim r=refresh q=confirm k=cancel t=toggle w=wallet o=ticket-trigger
 */
export type CallbackPayload =
  | {
      readonly type: "bet";
      readonly shortCode: string;
      readonly side: "YES" | "NO";
      /** Raw micro-USDC amount (legacy grammar / USDC compact grammar). */
      readonly amountUsdcE6?: bigint;
      /** Raw lamport amount (SOL compact grammar). */
      readonly amountLamports?: bigint;
      /** Presence selects the compact `b:<code>:<y|n><u|s><base36>` grammar. */
      readonly asset?: "USDC" | "SOL";
    }
  | {
      readonly type: "asset";
      readonly shortCode: string;
      readonly asset: "USDC" | "SOL";
    }
  | {
      readonly type: "position";
      readonly shortCode: string;
      readonly action: "CASHOUT" | "CLAIM";
    }
  | { readonly type: "portfolio"; readonly shortCode: string }
  | { readonly type: "confirm"; readonly nonce: string }
  | { readonly type: "refresh"; readonly shortCode: string }
  | { readonly type: "cancel"; readonly nonce?: string }
  | {
      readonly type: "claim";
      readonly shortCode: string;
      /** `LP` selects the Phase 13 LP-withdraw fail-safe; quote assets stay USDC/SOL. */
      readonly asset: "USDC" | "SOL" | "LP";
    }
  | { readonly type: "toggle"; readonly shortCode: string }
  | { readonly type: "cohost"; readonly shortCode: string }
  | {
      readonly type: "ticket";
      readonly shortCode: string;
      readonly side: "YES" | "NO";
    }
  | {
      readonly type: "wallet";
      readonly action:
        | "GENERATE"
        | "DEPOSIT"
        | "WITHDRAW"
        | "EXPORT"
        | "IMPORT"
        | "CAP"
        | "PORTFOLIO";
    };

const WALLET_ACTIONS = new Set([
  "GENERATE",
  "DEPOSIT",
  "WITHDRAW",
  "EXPORT",
  "IMPORT",
  "CAP",
  "PORTFOLIO",
]);

const isAsset = (value: string): value is "USDC" | "SOL" =>
  value === "USDC" || value === "SOL";

/** Phase 13: claim callbacks accept the LP-withdraw sentinel in addition to quote assets. */
const isClaimAsset = (value: string): value is "USDC" | "SOL" | "LP" =>
  isAsset(value) || value === "LP";

const isShortCode = (value: string): boolean =>
  value.length > 0 && value.length <= 32 && !value.includes(":");

const BASE36_ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";

function parseBase36(value: string): bigint | null {
  if (value.length === 0) return null;
  let total = 0n;
  for (const char of value.toLowerCase()) {
    const digit = BASE36_ALPHABET.indexOf(char);
    if (digit < 0) return null;
    total = total * 36n + BigInt(digit);
  }
  return total;
}

function assertCallbackSize(encoded: string): void {
  if (Buffer.byteLength(encoded, "utf8") > MAX_CALLBACK_DATA_BYTES) {
    throw new Error(
      `callback_data exceeds ${MAX_CALLBACK_DATA_BYTES} UTF-8 bytes`,
    );
  }
}

/** Encode a structured callback into its compact `<= 64` byte wire form. */
export function encodeCallbackData(payload: CallbackPayload): string {
  let encoded = "";
  switch (payload.type) {
    case "bet": {
      if (!isShortCode(payload.shortCode)) {
        throw new Error("invalid shortCode");
      }
      const sideChar = payload.side === "YES" ? "y" : "n";
      if (payload.asset === "SOL" || payload.asset === "USDC") {
        // Compact H3 grammar: b:<CODE>:<y|n><u|s><amountBase36>.
        const amount = payload.asset === "SOL"
          ? (payload.amountLamports ?? payload.amountUsdcE6)
          : (payload.amountUsdcE6 ?? payload.amountLamports);
        if (amount === undefined || amount < 0n) {
          throw new Error("amount must be non-negative");
        }
        const assetChar = payload.asset === "SOL" ? "s" : "u";
        encoded = `b:${payload.shortCode}:${sideChar}${assetChar}${amount.toString(36)}`;
      } else {
        // Legacy grammar retained for round-trip compatibility.
        const amount = payload.amountUsdcE6 ?? payload.amountLamports;
        if (amount === undefined || amount < 0n) {
          throw new Error("amount must be non-negative");
        }
        encoded = `b:${payload.shortCode}:${payload.side}:${amount.toString()}`;
      }
      break;
    }
    case "asset":
      encoded = `a:${payload.shortCode}:${payload.asset}`;
      break;
    case "position":
      encoded = `p:${payload.shortCode}:${payload.action}`;
      break;
    case "portfolio":
      encoded = `p:${payload.shortCode}`;
      break;
    case "confirm":
      encoded = `q:${payload.nonce}`;
      break;
    case "refresh":
      encoded = `r:${payload.shortCode}`;
      break;
    case "cancel":
      encoded = payload.nonce ? `k:${payload.nonce}` : "k:";
      break;
    case "claim":
      encoded = `c:${payload.shortCode}:${payload.asset}`;
      break;
    case "toggle":
      encoded = `t:${payload.shortCode}`;
      break;
    case "cohost":
      encoded = `c:${payload.shortCode}`;
      break;
    case "ticket":
      if (!isShortCode(payload.shortCode)) {
        throw new Error("invalid shortCode");
      }
      // `o:<CODE>:<y|n>` opens the ephemeral stake ticket (no amount).
      encoded = `o:${payload.shortCode}:${payload.side === "YES" ? "y" : "n"}`;
      break;
    case "wallet":
      encoded = `w:${payload.action}`;
      break;
  }
  if (encoded.length === 0) {
    throw new Error("invalid callback payload");
  }
  assertCallbackSize(encoded);
  return encoded;
}

/** Decode a callback string, returning `null` on any malformed input. */
export function decodeCallbackData(value: unknown): CallbackPayload | null {
  if (typeof value !== "string" || value.length === 0) return null;
  if (Buffer.byteLength(value, "utf8") > MAX_CALLBACK_DATA_BYTES) return null;

  const parts = value.split(":");
  const prefix = parts[0];
  if (prefix === undefined) return null;

  switch (prefix) {
    case "b": {
      if (parts.length === 4) {
        // Legacy grammar: b:<CODE>:<YES|NO>:<decimalAmount>
        const shortCode = parts[1] ?? "";
        const side = parts[2] ?? "";
        const amount = parts[3] ?? "";
        if (!isShortCode(shortCode)) return null;
        if (side !== "YES" && side !== "NO") return null;
        if (!/^\d+$/.test(amount)) return null;
        return {
          type: "bet",
          shortCode,
          side,
          amountUsdcE6: BigInt(amount),
        };
      }
      if (parts.length === 3) {
        // Compact grammar: b:<CODE>:<y|n><u|s><amountBase36>
        const shortCode = parts[1] ?? "";
        const compact = parts[2] ?? "";
        if (!isShortCode(shortCode)) return null;
        const match = /^([yn])([us])([0-9a-z]+)$/i.exec(compact);
        if (!match) return null;
        const amount = parseBase36(match[3] ?? "");
        if (amount === null) return null;
        return {
          type: "bet",
          shortCode,
          side: (match[1] ?? "").toLowerCase() === "y" ? "YES" : "NO",
          asset: (match[2] ?? "").toLowerCase() === "s" ? "SOL" : "USDC",
          amountUsdcE6: amount,
        };
      }
      return null;
    }
    case "a": {
      if (parts.length !== 3) return null;
      const shortCode = parts[1] ?? "";
      const asset = parts[2] ?? "";
      if (!isShortCode(shortCode) || !isAsset(asset)) return null;
      return { type: "asset", shortCode, asset };
    }
    case "p": {
      if (parts.length === 2) {
        const shortCode = parts[1] ?? "";
        if (!isShortCode(shortCode)) return null;
        return { type: "portfolio", shortCode };
      }
      if (parts.length !== 3) return null;
      const shortCode = parts[1] ?? "";
      const action = parts[2] ?? "";
      if (!isShortCode(shortCode)) return null;
      if (action !== "CASHOUT" && action !== "CLAIM") return null;
      return { type: "position", shortCode, action };
    }
    case "q": {
      if (parts.length !== 2) return null;
      const nonce = parts[1] ?? "";
      if (nonce.length === 0) return null;
      return { type: "confirm", nonce };
    }
    case "r": {
      if (parts.length !== 2) return null;
      const shortCode = parts[1] ?? "";
      if (!isShortCode(shortCode)) return null;
      return { type: "refresh", shortCode };
    }
    case "k": {
      if (parts.length !== 2) return null;
      const nonce = parts[1] ?? "";
      if (nonce.length === 0) return { type: "cancel" };
      return { type: "cancel", nonce };
    }
    case "c": {
      if (parts.length === 3) {
        const shortCode = parts[1] ?? "";
        const asset = parts[2] ?? "";
        if (!isShortCode(shortCode) || !isClaimAsset(asset)) return null;
        return { type: "claim", shortCode, asset };
      }
      if (parts.length === 2) {
        // H1: `c:<shortCode>` is Co-Host / Share info (not a claim action).
        const shortCode = parts[1] ?? "";
        if (!isShortCode(shortCode)) return null;
        return { type: "cohost", shortCode };
      }
      return null;
    }
    case "t": {
      if (parts.length !== 2) return null;
      const shortCode = parts[1] ?? "";
      if (!isShortCode(shortCode)) return null;
      return { type: "toggle", shortCode };
    }
    case "o": {
      // `o:<CODE>:<y|n>` — public-card ticket trigger (no amount).
      if (parts.length !== 3) return null;
      const shortCode = parts[1] ?? "";
      const sideChar = (parts[2] ?? "").toLowerCase();
      if (!isShortCode(shortCode)) return null;
      if (sideChar !== "y" && sideChar !== "n") return null;
      return {
        type: "ticket",
        shortCode,
        side: sideChar === "y" ? "YES" : "NO",
      };
    }
    case "w": {
      if (parts.length !== 2) return null;
      const action = parts[1] ?? "";
      if (!WALLET_ACTIONS.has(action)) return null;
      return {
        type: "wallet",
        action: action as Extract<CallbackPayload, { type: "wallet" }>["action"],
      };
    }
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------
// Button builders (used by the broadcaster / bot handlers)
// ---------------------------------------------------------------------------

interface PresetSpec {
  readonly asset: "USDC" | "SOL";
  readonly amount: bigint;
  readonly label: string;
}

function quickBetSpecs(model: MarketCardModel): PresetSpec[] {
  const asset = model.asset ?? model.presetAsset ?? "USDC";
  if (asset === "SOL") {
    const maxCap =
      model.devSafetyCaps === false
        ? null
        : DEV_SAFETY_CAPS.MAX_WAGER_LAMPORTS_E9;
    return [10_000_000n, 20_000_000n, 30_000_000n]
      .filter((amount) => amount >= SAFETY_LIMITS.MIN_WAGER_LAMPORTS)
      .filter((amount) => maxCap === null || amount <= maxCap)
      .slice(0, 2)
      .map((amount) => ({
        asset: "SOL" as const,
        amount,
        label: `${(Number(amount) / 1_000_000_000).toFixed(2)} SOL`,
      }));
  }
  return getQuickBetPresets(model.poolUsdcE6, model.devSafetyCaps ?? true)
    .slice(0, 2)
    .map((preset) => ({
      asset: "USDC" as const,
      amount: preset.amountUsdcE6,
      label: preset.label,
    }));
}

function betCallback(
  model: MarketCardModel,
  spec: PresetSpec,
  side: "YES" | "NO",
): string {
  const base = {
    type: "bet" as const,
    shortCode: model.shortCode,
    side,
    asset: spec.asset,
    amountUsdcE6: spec.amount,
  };
  return encodeCallbackData(
    spec.asset === "SOL" ? { ...base, amountLamports: spec.amount } : base,
  );
}

/**
 * Build the inline keyboard grid for a market card.
 *
 * Mobile-safe layout: at most 2 buttons per row, every label <= 14 chars.
 */
export function buildCardButtons(model: MarketCardModel): CardButton[][] {
  // Uniform public card on BOTH platforms: amounts move into the ephemeral
  // ticket, so YES/NO are pure `o:` ticket triggers. Terminal markets hide the
  // YES/NO row; Portfolio/Refresh/Co-Host remain as applicable.
  const bettingOpen = !isTerminalStatus(model.status);
  const rows: CardButton[][] = [];

  if (bettingOpen) {
    rows.push([
      {
        text: "🟢 YES",
        style: "success",
        callbackData: encodeCallbackData({
          type: "ticket",
          shortCode: model.shortCode,
          side: "YES",
        }),
      },
      {
        text: "🔴 NO",
        style: "danger",
        callbackData: encodeCallbackData({
          type: "ticket",
          shortCode: model.shortCode,
          side: "NO",
        }),
      },
    ]);
  }

  rows.push([
    {
      text: "📊 Portfolio",
      callbackData: encodeCallbackData({
        type: "portfolio",
        shortCode: model.shortCode,
      }),
    },
    {
      text: "🔄 Refresh",
      callbackData: encodeCallbackData({
        type: "refresh",
        shortCode: model.shortCode,
      }),
    },
  ]);
  // Phase 14: Co-Host is a persistent, multi-user affordance — show it on
  // every non-terminal card (even once co-hosts exist). Terminal cards never
  // offer it (stale callbacks are also rejected server-side).
  if (!isTerminalStatus(model.status)) {
    rows.push([
      {
        text: "💧 Co-Host",
        style: "primary",
        callbackData: encodeCallbackData({
          type: "cohost",
          shortCode: model.shortCode,
        }),
      },
    ]);
  }
  return rows;
}

/** Convenience: render text + buttons for a platform in one call. */
export function renderCard(
  model: MarketCardModel,
  platform: CardPlatform = "TELEGRAM",
): RenderedCard {
  return {
    text: renderCardForPlatform(platform, model),
    buttons: buildCardButtons(model),
  };
}

/**
 * Discord-ONLY public card buttons with visually balanced labels.
 *
 * Telegram keeps the byte-identical `buildCardButtons` labels (`🟢 YES`/`🔴 NO`);
 * this variant is used only by `renderDiscordMarketCard`/Discord edits. It uses
 * minimal en-space (`\u2002`) padding so the shorter labels in each row render
 * at a visually uniform width. Terminal suppression, `o:` ticket-trigger
 * callbacks, Portfolio/Refresh, and the Co-Host rule mirror `buildCardButtons`.
 */
export function buildDiscordCardButtons(
  model: MarketCardModel,
): CardButton[][] {
  const EN = "\u2002";
  const bettingOpen = !isTerminalStatus(model.status);
  const rows: CardButton[][] = [];

  if (bettingOpen) {
    rows.push([
      {
        // "Buy YES" is one glyph longer than "Buy NO"; one trailing en-space on
        // YES and two on NO balance the pair.
        text: `🟢 Buy YES${EN}`,
        style: "success",
        callbackData: encodeCallbackData({
          type: "ticket",
          shortCode: model.shortCode,
          side: "YES",
        }),
      },
      {
        text: `🔴 Buy NO${EN}${EN}`,
        style: "danger",
        callbackData: encodeCallbackData({
          type: "ticket",
          shortCode: model.shortCode,
          side: "NO",
        }),
      },
    ]);
  }

  rows.push([
    {
      text: "📊 Portfolio",
      callbackData: encodeCallbackData({
        type: "portfolio",
        shortCode: model.shortCode,
      }),
    },
    {
      // "Refresh" is two glyphs shorter than "Portfolio"; pad to balance.
      text: `🔄 Refresh${EN}${EN}`,
      callbackData: encodeCallbackData({
        type: "refresh",
        shortCode: model.shortCode,
      }),
    },
  ]);
  // Phase 14: persistent multi-user Co-Host button on every non-terminal card.
  if (!isTerminalStatus(model.status)) {
    rows.push([
      {
        text: "💧 Co-Host",
        style: "primary",
        callbackData: encodeCallbackData({
          type: "cohost",
          shortCode: model.shortCode,
        }),
      },
    ]);
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Discord market card (embed + components)
// ---------------------------------------------------------------------------

/** A Discord embed payload the renderer owns (title/description/colour). */
export interface DiscordMarketEmbed {
  readonly title: string;
  readonly description: string;
  readonly color: number;
}

/** Discord market card: one embed plus markdown-safe component rows. */
export interface DiscordMarketCard {
  readonly embed: DiscordMarketEmbed;
  readonly rows: CardButton[][];
}

/** Discord blurple embed accent colour. */
export const DISCORD_CARD_COLOR = 0x5865f2;

/**
 * Markdown-safe version of the group card body. `Creator` defaults to
 * `"Wagenn"`, `Co-hosts` shows the distinct active contributor count, no
 * `&amp;` HTML entities. The share code + status live in the embed title.
 */
export function renderDiscordMarketBody(model: MarketCardModel): string {
  const nowSecs = model.nowSecs ?? BigInt(Math.floor(Date.now() / 1000));
  const creator = model.creatorName?.trim() || "Wagenn";
  const cohostCount = Math.max(0, Math.trunc(model.cohostCount ?? 0));
  const bps = clampBps(model.yesPriceBps);
  const yesPct = Math.round(bps / 100);
  const noPct = 100 - yesPct;
  const terminal = isTerminalStatus(model.status);
  const proof = resolutionProof(model.resolutionProofUrl);

  // Use a zero-width space after `>` so the blockquote stays one continuous bar
  // instead of terminating on a bare (empty) quote line.
  const quoteLines = [
    `> **${escapeMarkdown(model.question)}**`,
    `> \u200b`,
  ];
  if (model.status === "RESOLVED" && model.winningSide) {
    quoteLines.push(`> 🏆 Winner: **${escapeMarkdown(model.winningSide)}**`);
  }
  quoteLines.push(`> 🟩 YES ${yesPct}% : ${noPct}% NO 🟥`);
  quoteLines.push(`> ${formatOddsBar(bps, 12)}`);

  return [
    `├ Creator: **${escapeMarkdown(creator)}**`,
    `└ Co-hosts: **${cohostCount}**`,
    "",
    ...quoteLines,
    "",
    `├ Pool: **${formatCompactUsd(model.poolUsdcE6)}**`,
    `├ VOL: **${formatCompactUsd(model.volumeUsdcE6)}**`,
    `├ Mirrors: **${model.chatCount}**`,
    `└ Traders: **${model.uniqueTraders}**`,
    "",
    ...(model.status === "RESOLVED" && proof
      ? [
          `Proof: [${escapeMarkdown(proof.label)}](${escapeMarkdown(proof.url)})`,
        ]
      : []),
    ...(terminal
      ? []
      : [`Ends: ${formatEndsCountdown(model.expiryTs, nowSecs)}`]),
    `Wager with [wagenn](${WAGENN_BRAND_URL})`,
  ].join("\n");
}

/**
 * Render a Discord market card: a single embed (markdown-safe, no HTML entity
 * artifacts) plus Discord-only component rows from `buildDiscordCardButtons`
 * (balanced labels; persistent `[ 💧 Co-Host ]`; no Asset button).
 */
export function renderDiscordMarketCard(
  model: MarketCardModel,
): DiscordMarketCard {
  const hot =
    isHotMarket(model) && !isTerminalStatus(model.status) ? " 🔥" : "";
  return {
    embed: {
      title: `🎟️ ${escapeMarkdown(model.shortCode)} · ${compactStatus(model)}${hot}`,
      description: renderDiscordMarketBody(model),
      color: DISCORD_CARD_COLOR,
    },
    rows: buildDiscordCardButtons(model),
  };
}
