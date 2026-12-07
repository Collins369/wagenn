/**
 * Pure Jupiter Prediction renderers (Phase 8).
 *
 * Nothing here performs I/O. Callers pass already-generated `j:<token>`
 * callbacks (see `predictTokens.ts`), so no raw market/position IDs or amounts
 * ever appear in callback data. Money stays integer micro-USD; formatting only.
 */
import {
  formatCompactUsd,
  formatEndsCountdown,
  formatUsdc,
  type CardButton,
  type CardPlatform,
} from "./cardRenderer";

export type PredictUiPlatform = CardPlatform;

// ---------------------------------------------------------------------------
// Escaping / formatting helpers
// ---------------------------------------------------------------------------

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeMarkdown(value: string): string {
  return value.replace(/([\\*_~`|\[\]<>])/g, "\\$1");
}

function esc(value: string, platform: PredictUiPlatform): string {
  return platform === "DISCORD" ? escapeMarkdown(value) : escapeHtml(value);
}

function bold(value: string, platform: PredictUiPlatform): string {
  return platform === "DISCORD" ? `**${value}**` : `<b>${value}</b>`;
}

function code(value: string, platform: PredictUiPlatform): string {
  return platform === "DISCORD" ? `\`${value}\`` : `<code>${value}</code>`;
}

function short(value: string, max: number): string {
  const trimmed = value.trim();
  if (trimmed.length <= max) return trimmed;
  return `${trimmed.slice(0, Math.max(0, max - 1))}…`;
}

/** Format a micro-USD price as cents, e.g. `41.1¢`. */
export function formatPredictCents(priceUsdE6: bigint | null | undefined): string {
  if (priceUsdE6 === null || priceUsdE6 === undefined) return "—";
  const tenths = priceUsdE6 / 1_000n;
  const whole = tenths / 10n;
  const fraction = tenths % 10n;
  return `${whole}.${fraction}¢`;
}

/** Format a micro-USD price as a whole percentage, e.g. `41%`. */
export function formatPredictPercent(
  priceUsdE6: bigint | null | undefined,
): string {
  if (priceUsdE6 === null || priceUsdE6 === undefined) return "—";
  return `${priceUsdE6 / 10_000n}%`;
}

/** `12` / `12.17` contract display from raw 6-decimal base units. */
export function formatContracts(contractsMicro: bigint): string {
  const whole = contractsMicro / 1_000_000n;
  const fraction = (contractsMicro % 1_000_000n)
    .toString()
    .padStart(6, "0")
    .slice(0, 2)
    .replace(/0+$/, "");
  return fraction.length > 0 ? `${whole}.${fraction}` : `${whole}`;
}

/** Provider tag used on market and portfolio surfaces. */
export function providerLabel(provider: string): string {
  if (provider === "kalshi") return "Kalshi · Jupiter";
  return "Global · Jupiter";
}

// ---------------------------------------------------------------------------
// Event / market lists
// ---------------------------------------------------------------------------

export interface PredictEventListItem {
  readonly eventId: string;
  readonly title: string;
  readonly category?: string;
  readonly volumeUsdE6?: bigint | null;
  readonly marketCount: number;
  /** Already-encoded `j:<token>` callback. */
  readonly callback: string;
}

export interface PredictRendered {
  readonly text: string;
  readonly buttons: CardButton[][];
}

export function renderEventList(
  events: readonly PredictEventListItem[],
  options: { platform: PredictUiPlatform; heading?: string },
): PredictRendered {
  const platform = options.platform;
  const heading = options.heading ?? "🎯 Jupiter Prediction — trending";
  if (events.length === 0) {
    return {
      text: `${bold(heading, platform)}\n\nNo open prediction markets right now.`,
      buttons: [],
    };
  }

  const lines: string[] = [bold(heading, platform), ""];
  const buttons: CardButton[][] = [];
  events.forEach((event, index) => {
    const meta: string[] = [];
    if (event.category) meta.push(event.category);
    if (event.volumeUsdE6 != null) {
      meta.push(`${formatCompactUsd(event.volumeUsdE6)} vol`);
    }
    meta.push(`${event.marketCount} market${event.marketCount === 1 ? "" : "s"}`);
    lines.push(`${index + 1}. ${esc(event.title, platform)}`);
    lines.push(`   ${esc(meta.join(" · "), platform)}`);
    buttons.push([
      {
        text: short(`${index + 1}. ${event.title}`, 48),
        callbackData: event.callback,
      },
    ]);
  });

  return { text: lines.join("\n"), buttons };
}

export interface PredictMarketListItem {
  readonly marketId: string;
  readonly title: string;
  readonly provider: string;
  readonly status: string;
  readonly buyYesPriceUsdE6?: bigint | null;
  readonly callback: string;
}

export function renderMarketList(
  markets: readonly PredictMarketListItem[],
  options: { platform: PredictUiPlatform; heading?: string },
): PredictRendered {
  const platform = options.platform;
  const heading = options.heading ?? "Choose a market";
  if (markets.length === 0) {
    return {
      text: `${bold(heading, platform)}\n\nNo markets in this event.`,
      buttons: [],
    };
  }
  const lines: string[] = [bold(heading, platform), ""];
  const buttons: CardButton[][] = [];
  markets.forEach((market, index) => {
    const odds =
      market.buyYesPriceUsdE6 != null
        ? ` · YES ${formatPredictCents(market.buyYesPriceUsdE6)}`
        : "";
    lines.push(
      `${index + 1}. ${esc(market.title, platform)}${esc(odds, platform)}`,
    );
    lines.push(
      `   ${esc(`${providerLabel(market.provider)} · ${market.status}`, platform)}`,
    );
    buttons.push([
      {
        text: short(`${index + 1}. ${market.title}`, 48),
        callbackData: market.callback,
      },
    ]);
  });
  return { text: lines.join("\n"), buttons };
}

// ---------------------------------------------------------------------------
// Market card
// ---------------------------------------------------------------------------

export interface PredictMarketView {
  readonly marketId: string;
  readonly eventTitle?: string;
  readonly title: string;
  readonly provider: string;
  readonly status: string;
  readonly buyYesPriceUsdE6: bigint | null;
  readonly buyNoPriceUsdE6: bigint | null;
  readonly closeTimeSecs?: bigint;
}

export interface PredictMarketCallbacks {
  readonly buyYes5?: string;
  readonly buyYes10?: string;
  readonly buyNo5?: string;
  readonly buyNo10?: string;
  readonly back?: string;
}

export function renderMarketCard(
  view: PredictMarketView,
  callbacks: PredictMarketCallbacks,
  options: { platform: PredictUiPlatform; nowSecs?: bigint },
): PredictRendered {
  const platform = options.platform;
  const isKalshi = view.provider === "kalshi";
  const isOpen = view.status === "open";

  const yesCents = formatPredictCents(view.buyYesPriceUsdE6);
  const noCents = formatPredictCents(view.buyNoPriceUsdE6);
  const yesPct = formatPredictPercent(view.buyYesPriceUsdE6);
  const noPct = formatPredictPercent(view.buyNoPriceUsdE6);

  const lines: string[] = [
    `🎯 ${bold(providerLabel(view.provider), platform)}`,
    ...(view.eventTitle ? [esc(view.eventTitle, platform)] : []),
    bold(view.title, platform),
    "",
    `🟢 YES ${esc(`${yesCents} (${yesPct})`, platform)} · 🔴 NO ${esc(
      `${noCents} (${noPct})`,
      platform,
    )}`,
    `Status: ${esc(view.status, platform)}`,
  ];
  if (view.closeTimeSecs != null) {
    lines.push(`Ends: ${formatEndsCountdown(view.closeTimeSecs)}`);
  }
  if (isKalshi) {
    lines.push("");
    lines.push(
      "⚠️ Buys unavailable via Jupiter (kalshi_buys_disabled).",
    );
  } else if (!isOpen) {
    lines.push("");
    lines.push("⚠️ This market is not open for trading.");
  }

  const buttons: CardButton[][] = [];
  if (!isKalshi && isOpen) {
    const yesRow: CardButton[] = [];
    if (callbacks.buyYes5) {
      yesRow.push({
        text: "🟢 YES $5",
        style: "success",
        callbackData: callbacks.buyYes5,
      });
    }
    if (callbacks.buyYes10) {
      yesRow.push({
        text: "🟢 YES $10",
        style: "success",
        callbackData: callbacks.buyYes10,
      });
    }
    if (yesRow.length > 0) buttons.push(yesRow);
    const noRow: CardButton[] = [];
    if (callbacks.buyNo5) {
      noRow.push({
        text: "🔴 NO $5",
        style: "danger",
        callbackData: callbacks.buyNo5,
      });
    }
    if (callbacks.buyNo10) {
      noRow.push({
        text: "🔴 NO $10",
        style: "danger",
        callbackData: callbacks.buyNo10,
      });
    }
    if (noRow.length > 0) buttons.push(noRow);
  }
  if (callbacks.back) {
    buttons.push([{ text: "← Back", callbackData: callbacks.back }]);
  }

  return { text: lines.join("\n"), buttons };
}

// ---------------------------------------------------------------------------
// Ticket / confirmation
// ---------------------------------------------------------------------------

export interface PredictTicketView {
  readonly eventTitle?: string;
  readonly marketTitle: string;
  readonly provider: string;
  readonly side: "YES" | "NO";
  readonly amountUsdcE6: bigint;
  readonly priceUsdE6?: bigint | null;
  readonly estimatedContractsMicro?: bigint | null;
  readonly feeUsdcE6?: bigint | null;
}

export interface PredictTicketCallbacks {
  readonly confirm: string;
  readonly cancel: string;
}

export function renderTicket(
  view: PredictTicketView,
  callbacks: PredictTicketCallbacks,
  options: { platform: PredictUiPlatform },
): PredictRendered {
  const platform = options.platform;
  const sideIcon = view.side === "YES" ? "🟢" : "🔴";
  const lines: string[] = [
    bold("🎟️ Confirm prediction buy", platform),
    ...(view.eventTitle ? [esc(view.eventTitle, platform)] : []),
    esc(view.marketTitle, platform),
    "",
    `${sideIcon} ${esc(view.side, platform)} · Stake ${formatUsdc(view.amountUsdcE6)}`,
  ];
  if (view.priceUsdE6 != null) {
    lines.push(
      `Price: ${esc(
        `${formatPredictCents(view.priceUsdE6)} (${formatPredictPercent(
          view.priceUsdE6,
        )})`,
        platform,
      )}`,
    );
  }
  if (view.estimatedContractsMicro != null) {
    lines.push(`Est. contracts: ${formatContracts(view.estimatedContractsMicro)}`);
  }
  lines.push(`Cost: ${formatUsdc(view.amountUsdcE6)}`);
  if (view.feeUsdcE6 != null) {
    lines.push(`Fees: ${formatUsdc(view.feeUsdcE6)}`);
  }
  lines.push(
    "",
    "Your DM wallet signs and pays its own SOL network fee.",
  );

  return {
    text: lines.join("\n"),
    buttons: [
      [
        {
          text: "✅ Confirm",
          style: "primary",
          callbackData: callbacks.confirm,
        },
        {
          text: "❌ Cancel",
          style: "danger",
          callbackData: callbacks.cancel,
        },
      ],
    ],
  };
}

// ---------------------------------------------------------------------------
// Portfolio
// ---------------------------------------------------------------------------

export interface PredictPortfolioLineView {
  readonly provider: string;
  readonly side: "YES" | "NO";
  readonly marketTitle?: string;
  readonly contractsMicro: bigint;
  readonly valueUsdE6?: bigint | null;
  readonly status?: string;
  readonly claimable: boolean;
  readonly claimed: boolean;
  /** Only meaningful for open, non-Kalshi positions. */
  readonly sellCallback?: string;
  /** Only meaningful for claimable, unclaimed, non-Kalshi positions. */
  readonly claimCallback?: string;
}

export function renderPortfolioBlock(
  lines: readonly PredictPortfolioLineView[],
  options: { platform: PredictUiPlatform },
): PredictRendered {
  const platform = options.platform;
  const heading = `📈 Prediction (${lines.length}):`;
  if (lines.length === 0) {
    return { text: `${bold(heading, platform)} None`, buttons: [] };
  }

  const text: string[] = [bold(heading, platform)];
  const buttons: CardButton[][] = [];

  for (const line of lines) {
    const isKalshi = line.provider === "kalshi";
    const parts: string[] = [
      providerLabel(line.provider),
      line.side,
      formatContracts(line.contractsMicro),
    ];
    if (line.valueUsdE6 != null) parts.push(formatUsdc(line.valueUsdE6));
    if (line.status) parts.push(line.status);
    const title = line.marketTitle ? ` ${short(line.marketTitle, 40)}` : "";
    text.push(`• ${esc(parts.join(" · "), platform)}${esc(title, platform)}`);

    if (isKalshi) continue; // Kalshi sell/claim stays conservative/disabled.
    const row: CardButton[] = [];
    if (
      line.sellCallback &&
      !line.claimed &&
      line.status !== "closed" &&
      line.status !== "resolved"
    ) {
      row.push({
        text: `💸 Sell ${line.side}`,
        callbackData: line.sellCallback,
      });
    }
    if (line.claimCallback && line.claimable && !line.claimed) {
      row.push({
        text: `🏆 Claim ${line.side}`,
        style: "success",
        callbackData: line.claimCallback,
      });
    }
    if (row.length > 0) buttons.push(row);
  }

  return { text: text.join("\n"), buttons };
}

export { code as predictCode };
