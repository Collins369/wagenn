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
}

/** One inline keyboard button. */
export interface CardButton {
  readonly text: string;
  readonly callbackData: string;
}

/** Rendered card: Telegram-HTML (or Discord-markdown) text + button grid. */
export interface RenderedCard {
  readonly text: string;
  readonly buttons: CardButton[][];
}

/** Telegram's hard callback_data ceiling, in UTF-8 bytes. */
export const MAX_CALLBACK_DATA_BYTES = 64;

const clampBps = (value: number): number => {
  if (!Number.isFinite(value)) return 0;
  return Math.min(10_000, Math.max(0, Math.round(value)));
};

const escapeHtml = (value: string): string =>
  value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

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

function formatPercent(bps: number): string {
  return `${Math.min(100, Math.max(0, Math.round(clampBps(bps) / 100)))}%`;
}

function formatCountdown(expiryTs: bigint, nowSecs: bigint): string {
  const diff = expiryTs - nowSecs;
  if (diff <= 0n) return "Locked";
  const totalMinutes = Number(diff / 60n);
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

/** Resolver identity string (`Auto: Pyth` / `Admin: @handle`). */
export function formatResolverIdentity(model: MarketCardModel): string {
  if (model.resolver.kind === "AUTO") return "Auto: Pyth";
  const handle = model.resolver.handle.trim().replace(/^@+/, "");
  return handle.length > 0 ? `Admin: @${handle}` : "Admin: (unclaimed)";
}

function statusBadge(model: MarketCardModel): string {
  switch (model.status) {
    case "FUNDING":
      return `FUNDING (${formatUsdc(model.poolUsdcE6)})`;
    case "THIN":
      return `THIN (${formatUsdc(model.poolUsdcE6)})`;
    case "LIVE":
      return `LIVE (${formatUsdc(model.poolUsdcE6)} Pool)`;
    case "LOCKED":
      return "LOCKED";
    case "RESOLVED":
      return model.winningSide
        ? `RESOLVED (${model.winningSide} wins)`
        : "RESOLVED";
    case "REFUNDED":
      return "REFUNDED";
  }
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
  const yesPct = formatPercent(model.yesPriceBps);
  const noPct = formatPercent(10_000 - clampBps(model.yesPriceBps));
  const bar = formatOddsBar(model.yesPriceBps, 20);
  const presets = presetLabels(model)
    .map((label) => `[ ${label} ]`)
    .join(" ");
  const lines = [
    `⚡ WAGENN · ${statusBadge(model)} · ${model.shortCode}`,
    `${formatResolverIdentity(model)}`,
    `YES ${yesPct} [${bar}] ${noPct} NO`,
    `Vol: ${formatUsdc(model.volumeUsdcE6)} | Chats: ${model.chatCount} | Traders: ${model.uniqueTraders} | Ends: ${formatCountdown(model.expiryTs, nowSecs)}`,
  ];
  if (presets.length > 0) {
    lines.push(`Quick bet: ${presets}`);
  }
  return lines.join("\n");
}

/**
 * Render the Telegram-HTML market state block (status, odds, volume, presets,
 * resolver). Kept question-free so callers can compose the full card with the
 * platform-appropriate question formatting.
 */
export function renderMarketCard(model: MarketCardModel): string {
  return renderMarketBody(model);
}

function renderCardText(
  platform: CardPlatform,
  model: MarketCardModel,
): string {
  const disclosure =
    "Beta · PREDICT pm-AMM is currently unaudited · Micro-stakes ($1–$25) recommended";
  const body = renderMarketBody(model);
  if (platform === "TELEGRAM") {
    return [
      `"<b>${escapeHtml(model.question)}</b>"`,
      body,
      `<i>${escapeHtml(disclosure)}</i>`,
    ].join("\n\n");
  }
  return [`"**${model.question}**"`, body, `_${disclosure}_`].join("\n\n");
}

/** Render the full card for a platform. Accepts `(platform, model)` or the
 * legacy `(model, platform)` argument order. */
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
  const platform = typeof first === "string" ? first : (second as CardPlatform);
  const model = typeof first === "string" ? (second as MarketCardModel) : first;
  return renderCardText(platform, model);
}

// ---------------------------------------------------------------------------
// Callback data codec (<= 64 UTF-8 bytes)
// ---------------------------------------------------------------------------

/** Compact callback grammar prefixes:
 *  b=bet a=asset p=position c=claim r=refresh q=confirm k=cancel t=toggle w=wallet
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
  | { readonly type: "confirm"; readonly nonce: string }
  | { readonly type: "refresh"; readonly shortCode: string }
  | { readonly type: "cancel"; readonly nonce?: string }
  | {
      readonly type: "claim";
      readonly shortCode: string;
      readonly asset: "USDC" | "SOL";
    }
  | { readonly type: "toggle"; readonly shortCode: string }
  | { readonly type: "cohost"; readonly shortCode: string }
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
        if (!isShortCode(shortCode) || !isAsset(asset)) return null;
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

/** Build the inline keyboard grid for a market card. */
export function buildCardButtons(model: MarketCardModel): CardButton[][] {
  const specs = quickBetSpecs(model);

  const yesButtons = specs.map((spec) => ({
    text: `🟢 YES ${spec.label}`,
    callbackData: betCallback(model, spec, "YES"),
  }));
  const noButtons = specs.map((spec) => ({
    text: `🔴 NO ${spec.label}`,
    callbackData: betCallback(model, spec, "NO"),
  }));

  const asset = model.asset ?? model.presetAsset ?? "USDC";
  const rows: CardButton[][] = [];
  if (yesButtons.length > 0 || noButtons.length > 0) {
    rows.push([...yesButtons, ...noButtons]);
  }
  rows.push([
    {
      text: `🪙 Asset: ${asset}`,
      callbackData: encodeCallbackData({
        type: "asset",
        shortCode: model.shortCode,
        asset: asset === "USDC" ? "SOL" : "USDC",
      }),
    },
    {
      text: "📊 Position / Cash Out",
      callbackData: encodeCallbackData({
        type: "position",
        shortCode: model.shortCode,
        action: "CASHOUT",
      }),
    },
  ]);
  rows.push([
    {
      text: `🔗 Co-Host / Share (${model.shortCode})`,
      callbackData: encodeCallbackData({
        type: "cohost",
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
