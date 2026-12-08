#!/usr/bin/env bun
/**
 * Offline catalog preview / validator for the Social pm-AMM & Pyth Telegram flows.
 *
 * This script intentionally IMPORTS the real exported renderers wherever they
 * exist so the preview text is byte-identical to production:
 *   - renderCard / buildCardButtons / formatPortfolioText  (src/bots/cardRenderer)
 *   - claimResultMessage / withdrawLpResultMessage         (src/core/autoClaim)
 *   - CREATE_USAGE_TEXT / SOCIAL_QUOTE_REQUIRED_HINT /
 *     durationTooShortMessage                              (src/core/pythCreateSpec)
 *   - getQuickBetPresets (src/core/canonical) / computeSolPresets (src/bots/assetConvert)
 *
 * Handlers whose strings live inside the non-exported `createTelegramBot`
 * closure are faithfully mirrored and tagged `inline-mirror`.
 *
 * SAFETY:
 *   - `--dry-run` performs ZERO network calls.
 *   - Live sends are for humans only and use inert `mock_ux` callback data.
 *   - Tokens are never printed.
 *
 * Usage:
 *   bun run scripts/preview-social-pyth-cards.ts --dry-run
 *   bun run scripts/preview-social-pyth-cards.ts --dry-run --only=B,E,F
 *   bun run scripts/preview-social-pyth-cards.ts --dry-run --only=B1,C7
 *   PREVIEW_CHAT_ID=<chat_id> bun run scripts/preview-social-pyth-cards.ts
 *   bun run scripts/preview-social-pyth-cards.ts <chat_id>
 *
 * Token env (live only): TELEGRAM_BOT_TOKEN, falling back to TG_BOT_TOKEN.
 */
import { Api } from "grammy";
import type { InlineKeyboardButton, InlineKeyboardMarkup } from "grammy/types";

import {
  encodeCallbackData,
  formatPortfolioText,
  renderCard,
  type CardButton,
  type MarketCardModel,
} from "../src/bots/cardRenderer";
import {
  claimResultMessage,
  withdrawLpResultMessage,
  type ClaimWinningsResult,
  type WithdrawLpResult,
} from "../src/core/autoClaim";
import {
  CREATE_USAGE_TEXT,
  SOCIAL_QUOTE_REQUIRED_HINT,
  durationTooShortMessage,
} from "../src/core/pythCreateSpec";
import { getQuickBetPresets } from "../src/core/canonical";
import { computeSolPresets } from "../src/bots/assetConvert";

// ---------------------------------------------------------------------------
// Registry contract
// ---------------------------------------------------------------------------

export type Category = "A" | "B" | "C" | "D" | "E" | "F" | "G";
export type Origin =
  | "exported"
  | "inline-mirror"
  | "unreachable"
  | "dead"
  | "absent";

export interface PreviewState {
  readonly id: string;
  readonly category: Category;
  readonly name: string;
  /** Human trigger + entry point; source refs are in `sourceRefs`. */
  readonly trigger: string;
  /** group / DM / ephemeral / callback-toast / card-edit / delivery-mechanic. */
  readonly surface: string;
  readonly parseMode: "HTML" | null;
  /** Exact production text (imported or mirrored). Empty only for metadata-only. */
  readonly text: string;
  readonly buttons: readonly (readonly CardButton[])[];
  readonly origin: Origin;
  readonly sourceRefs: readonly string[];
  readonly notes?: readonly string[];
  /** Exact sub-state literals rendered as fenced blocks in the catalog. */
  readonly literals?: readonly { readonly text: string; readonly ref: string }[];
}

export const CATEGORY_TITLES: Readonly<Record<Category, string>> = {
  A: "Market Creation (Social & Pyth)",
  B: "Active Group Market Cards",
  C: "Betting, Quotes & Confirmations",
  D: "Guardrails, Errors & Group→DM Handoffs",
  E: "Lifecycle, Lock & Pyth Resolution",
  F: "Claim & Payout",
  G: "Creator / LP Deposit & Withdrawal / Portfolio",
};

export const CATEGORY_INTROS: Readonly<Record<Category, string>> = {
  A: [
    "Market creation is a **single operator command** `/create <spec>`; there is",
    "no interactive wizard (no asset menu, no target-price prompt, no direction",
    "toggle, no expiry picker, no liquidity prompt message). Every state below is",
    "an operator `ctx.reply(...)` (plain text) or the resulting group card.",
  ].join(" "),
  B: [
    "All category-B cards are produced by the SAME exported renderer",
    "(`renderCard` / `buildCardButtons`). Social vs Pyth differs only in the",
    "question text and the (unrendered) resolver model field. Send/edit uses",
    "`parse_mode: \"HTML\"` with `link_preview_options: { is_disabled: true }`.",
  ].join(" "),
  C: [
    "The stake ladder lives in the ephemeral **ticket**, not on the card. A ticket",
    "shows at most two presets (`.slice(0, 2)`). Cards expose only `🟢 YES` / `🔴 NO`",
    "`o:<CODE>:y|n` triggers.",
  ].join(" "),
  D: [
    "Guardrail copy is emitted from many guard branches. All of it is plain text",
    "or callback alerts unless explicitly noted.",
  ].join(" "),
  E: [
    "`LOCKED`/`RESOLVED` cards are the shared card renderer (see B). Pyth resolution",
    "flips the DB row and the broadcaster re-renders; Social resolution is an",
    "operator `/resolve <code> YES|NO`. There is no dedicated settlement message.",
  ].join(" "),
  F: [
    "Claims are DM-only. The group card has no claim button; the winning claim",
    "affordance appears in the DM `/portfolio` keyboard. Receipt copy is fully",
    "exported via `claimResultMessage` / auto-claim notifications.",
  ].join(" "),
  G: [
    "Co-Host/LP and portfolio surfaces mix exported formatters (group portfolio,",
    "LP receipts) with inline-mirror ephemeral handlers (Co-Host panel, DM summary).",
  ].join(" "),
};

// ---------------------------------------------------------------------------
// Deterministic mock data
// ---------------------------------------------------------------------------

const SHORT = "mock_ux_ab12";
const SHORT2 = "mock_ux_cd34";
const SHORT3 = "mock_ux_ef56";
const NONCE = "mock_ux_nonce";
const DISMISS_NONCE = "mock_ux_dismiss";
const SIG =
  "5MASi45ub7Qe4ZE36UT5G6cU4ud8Fhhe4deS4F3cw9KTAb8dLcukC7edhDQ7cn5d4gEYkbUrMWeWQLGsCmrG6dLa";
const TX = `https://solscan.io/tx/${SIG}`;
const NOW = 1_767_225_600n; // fixed clock so the Ends countdown is reproducible
const EXPIRY = NOW + 560_520n; // 6d 11h 42m

const PYTH_QUESTION = "Will SOL/USD be above $200 by 2026-12-15 15:00 UTC?";
const SOCIAL_QUESTION = "Will Wagenn ship Phase 10?";

function cardModel(
  overrides: Partial<MarketCardModel> = {},
): MarketCardModel {
  return {
    shortCode: SHORT,
    question: PYTH_QUESTION,
    status: "LIVE",
    yesPriceBps: 6200,
    poolUsdcE6: 420_000_000n,
    volumeUsdcE6: 80_000_000n,
    uniqueTraders: 9,
    chatCount: 2,
    expiryTs: EXPIRY,
    nowSecs: NOW,
    resolver: { kind: "AUTO" },
    creatorName: "@alice",
    cohostCount: 0,
    devSafetyCaps: false,
    ...overrides,
  };
}

/** A card state rendered by the real exported renderer. */
function card(
  id: string,
  category: Category,
  name: string,
  trigger: string,
  surface: string,
  overrides: Partial<MarketCardModel>,
  sourceRefs: readonly string[],
  origin: Origin = "exported",
  notes?: readonly string[],
): PreviewState {
  const model = cardModel(overrides);
  const rendered = renderCard(model, "TELEGRAM");
  return {
    id,
    category,
    name,
    trigger,
    surface,
    parseMode: "HTML",
    text: rendered.text,
    buttons: rendered.buttons,
    origin,
    sourceRefs,
    notes,
  };
}

/** A metadata-only (non-previewable) catalog entry. */
function meta(
  id: string,
  category: Category,
  name: string,
  trigger: string,
  surface: string,
  parseMode: "HTML" | null,
  origin: Origin,
  sourceRefs: readonly string[],
  notes: readonly string[],
): PreviewState {
  return {
    id,
    category,
    name,
    trigger,
    surface,
    parseMode,
    text: "",
    buttons: [],
    origin,
    sourceRefs,
    notes,
  };
}

const USDC_PRESETS = getQuickBetPresets(420_000_000n, false).slice(0, 2);
const SOL_USD_E6 = 200_000_000n; // $200 / SOL mock
const SOL_PRESETS = computeSolPresets(SOL_USD_E6, false).slice(0, 2);

function ticketRows(
  side: "YES" | "NO",
  asset: "USDC" | "SOL",
): CardButton[][] {
  const sideChar = side === "YES" ? "y" : "n";
  const presetRow: CardButton[] =
    asset === "USDC"
      ? USDC_PRESETS.map((preset) => ({
          text: preset.label,
          callbackData: encodeCallbackData({
            type: "bet",
            shortCode: SHORT,
            side,
            asset: "USDC",
            amountUsdcE6: preset.amountUsdcE6,
          }),
        }))
      : SOL_PRESETS.map((preset) => ({
          text: preset.label,
          callbackData: encodeCallbackData({
            type: "bet",
            shortCode: SHORT,
            side,
            asset: "SOL",
            amountLamports: preset.lamports,
          }),
        }));
  const rows: CardButton[][] = [];
  if (presetRow.length > 0) rows.push(presetRow);
  rows.push([
    {
      text: asset === "SOL" ? "⇄ Switch to USDC" : "⇄ Switch to SOL",
      style: "primary",
      callbackData: `x:tktasset:${SHORT}:${sideChar}`,
    },
  ]);
  rows.push([
    {
      text: "✏️ Custom",
      style: "primary",
      callbackData: `x:tkt:${SHORT}:${sideChar}`,
    },
    {
      text: "❌ Cancel",
      style: "danger",
      callbackData: `x:tktcancel:${SHORT}:${sideChar}`,
    },
  ]);
  return rows;
}

function ticketText(asset: "USDC" | "SOL"): string {
  return (
    `🎟 <b>Stake ticket</b>\n${PYTH_QUESTION}\n` +
    `Side: <b>YES</b> · Asset: ${asset}\n` +
    `Balance: 12.34 USDC · 0.5 SOL\nPick an amount:`
  );
}

const confirmButtons: CardButton[][] = [
  [
    {
      text: "✅ Confirm",
      style: "success",
      callbackData: encodeCallbackData({ type: "confirm", nonce: NONCE }),
    },
    {
      text: "❌ Cancel",
      style: "danger",
      callbackData: encodeCallbackData({ type: "cancel", nonce: NONCE }),
    },
  ],
  [
    {
      text: "🔁 Switch to SOL",
      style: "primary",
      callbackData: encodeCallbackData({ type: "toggle", shortCode: NONCE }),
    },
  ],
];

const CONFIRM_TEXT = `Confirm wager?\nYES 10.00 USDC on ${SHORT}`;

/** Exact DM `/portfolio` summary text (mirrored from formatTelegramPortfolioText). */
const DM_PORTFOLIO_TEXT = [
  "Assets",
  "SOL: 0.5SOL",
  "USDC: 12.34USDC",
  "",
  "Positions",
  "Open: 2",
  `• ${SHORT} YES 25 · LIVE`,
  `• ${SHORT2} NO 10 · LOCKED`,
  "Closed: 1",
  `• ${SHORT3} YES 5 · RESOLVED`,
  "Prediction: 0",
].join("\n");

const CLAIMED: ClaimWinningsResult = {
  status: "CLAIMED",
  amountUsdcE6: 25_000_000n,
  signature: SIG,
  solscanUrl: TX,
};

const WITHDRAWN: WithdrawLpResult = {
  status: "WITHDRAWN",
  amountUsdcE6: 8_400_000n,
  signature: SIG,
  solscanUrl: TX,
};

// ---------------------------------------------------------------------------
// The complete state registry (must match the catalog State Index exactly)
// ---------------------------------------------------------------------------

export const STATES: readonly PreviewState[] = [
  // ======================= CATEGORY A =======================
  {
    id: "A1",
    category: "A",
    name: "/create rejected: non-operator",
    trigger: "Any non-allowlisted user runs /create",
    surface: "any chat (plain reply)",
    parseMode: null,
    text: "Market creation is unavailable: only a configured operator may use /create.",
    buttons: [],
    origin: "inline-mirror",
    sourceRefs: ["src/bots/telegram.ts:4532-4536"],
  },
  {
    id: "A2",
    category: "A",
    name: "/create disabled (no authority dep / OperatorDisabledError)",
    trigger: "deps.authorityOps absent or OperatorDisabledError thrown",
    surface: "any chat (plain reply)",
    parseMode: null,
    text: "Market creation is currently disabled (operator-gated).",
    buttons: [],
    origin: "inline-mirror",
    sourceRefs: ["src/bots/telegram.ts:4538-4541", "src/bots/telegram.ts:4562-4565"],
  },
  {
    id: "A3",
    category: "A",
    name: "/create generic failure",
    trigger: "Unexpected throw in handleCreateCommand",
    surface: "any chat (plain reply)",
    parseMode: null,
    text: "Market creation is unavailable right now.",
    buttons: [],
    origin: "inline-mirror",
    sourceRefs: ["src/bots/telegram.ts:4561-4570"],
  },
  {
    id: "A4",
    category: "A",
    name: "Invalid spec / usage",
    trigger: "classifyCreateSpec → INVALID; createMarketFromSpec returns INVALID_SPEC",
    surface: "any chat (plain reply)",
    parseMode: null,
    text: CREATE_USAGE_TEXT,
    buttons: [],
    origin: "exported",
    sourceRefs: [
      "src/core/pythCreateSpec.ts:88-96",
      "src/bots/authorityOps.ts:1087-1088",
      "src/bots/telegram.ts:4555-4558",
    ],
  },
  {
    id: "A5",
    category: "A",
    name: "Social-like without quotes",
    trigger: "classifyCreateSpec → INVALID_SOCIAL_LIKE",
    surface: "any chat (plain reply)",
    parseMode: null,
    text: SOCIAL_QUOTE_REQUIRED_HINT,
    buttons: [],
    origin: "exported",
    sourceRefs: [
      "src/core/pythCreateSpec.ts:99-100",
      "src/bots/authorityOps.ts:1081-1086",
    ],
  },
  {
    id: "A6",
    category: "A",
    name: "Spec validation errors",
    trigger: "parsePythCreateSpec / parseSocialCreateSpec throw typed errors",
    surface: "any chat (plain reply)",
    parseMode: null,
    text: durationTooShortMessage("5m"),
    buttons: [],
    origin: "inline-mirror",
    sourceRefs: [
      "src/core/pythCreateSpec.ts:103-105",
      "src/core/pythCreateSpec.ts:121-171",
      "src/core/pythCreateSpec.ts:254-409",
      "src/core/pythCreateSpec.ts:453-458",
      "src/core/pythCreateSpec.ts:590-631",
      "src/core/pythFeeds.ts:92-106",
      "src/bots/authorityOps.ts:795-799",
    ],
    literals: [
      { text: 'Invalid strike price "<text>": use a positive USD amount with at most 6 decimals.', ref: "src/core/pythCreateSpec.ts:121-124" },
      { text: 'Strike price "<text>" is below the minimum of $0.000001.', ref: "src/core/pythCreateSpec.ts:131-136" },
      { text: 'Invalid pool seed "<text>": use a positive USDC amount with at most 6 decimals.', ref: "src/core/pythCreateSpec.ts:158-163" },
      { text: 'Pool seed "<text>" must be a positive USDC amount.', ref: "src/core/pythCreateSpec.ts:167-172" },
      { text: 'Invalid operator "<tok>": expected ABOVE or BELOW.', ref: "src/core/pythCreateSpec.ts:453-458" },
      { text: 'Invalid expiry date "<date>": expected YYYY-MM-DD.', ref: "src/core/pythCreateSpec.ts:254-257, 265-268, 277-280" },
      { text: 'Invalid expiry time "<tail>": use a valid HH:MM UTC time.', ref: "src/core/pythCreateSpec.ts:322-325" },
      { text: 'Invalid expiry date "<tail>": expected YYYY-MM-DD HH:MM UTC.', ref: "src/core/pythCreateSpec.ts:333-336, 344-347" },
      { text: 'Expiry "<tail>" is in the past.', ref: "src/core/pythCreateSpec.ts:350-355" },
      { text: 'Invalid expiry "<tail>": expected "<Day> HH:MM UTC", e.g. Mon 15:00 UTC.', ref: "src/core/pythCreateSpec.ts:366-369" },
      { text: 'Invalid expiry "<tail>": expected "HH:MM UTC", "<Day> HH:MM UTC", or "YYYY-MM-DD HH:MM UTC".', ref: "src/core/pythCreateSpec.ts:406-409" },
      { text: 'Duration "<label>" is too short: minimum is 6m (expiry must be more than 5 minutes in the future).', ref: "src/core/pythCreateSpec.ts:103-105, 500-505, 626-631" },
      { text: "Social question is missing its closing quote.", ref: "src/core/pythCreateSpec.ts:590-596" },
      { text: "Social question must be between 1 and 200 characters.", ref: "src/core/pythCreateSpec.ts:601-607" },
      { text: "Social question cannot contain line breaks or control characters.", ref: "src/core/pythCreateSpec.ts:608-614" },
      { text: 'Invalid duration "<rest>": use a duration like 15m, 2h, or 30d.', ref: "src/core/pythCreateSpec.ts:616-622" },
      { text: "expiryTs must be at least 5 minutes in the future", ref: "src/core/canonical.ts:80" },
      { text: "expiryTs exceeds the 30-day maximum horizon", ref: "src/core/canonical.ts:83" },
      { text: 'Invalid ticker "<raw>"', ref: "src/core/pythFeeds.ts:100-106" },
      { text: "No active Pyth USD price feed found for <TICKER>", ref: "src/core/pythFeeds.ts:92-98" },
      { text: "No active Pyth USD price feed found for <TICKER>", ref: "src/core/pythFeeds.ts:354-359 (AMBIGUOUS_FEED; same text as NO_ACTIVE_FEED)" },
      { text: "Pyth feed lookup is temporarily unavailable; try again.", ref: "src/bots/authorityOps.ts:813-817" },
      { text: "Invalid market specification.", ref: "src/bots/authorityOps.ts:795-799, 1114-1118" },
    ],
    notes: [
      "Preview shows the exported `durationTooShortMessage` variant; the complete exact literal set (with source refs) is enumerated in this state's catalog section.",
      "`AMBIGUOUS_FEED` reuses the `NO_ACTIVE_FEED` text — a copy quirk, not a UI distinction.",
    ],
  },
  {
    id: "A7",
    category: "A",
    name: "Seed / pool pre-flight errors",
    trigger: "Leading $N seed token present; runPoolSeedPreflight rejects",
    surface: "any chat (plain reply)",
    parseMode: null,
    text: "Pool seed must be at least $2.00 USDC.",
    buttons: [],
    origin: "inline-mirror",
    sourceRefs: [
      "src/bots/authorityOps.ts:617-689",
      "src/bots/authorityOps.ts:875-887",
      "src/bots/authorityOps.ts:1130-1144",
    ],
    notes: [
      "`formatPoolUsdc` always renders two decimals, so these seed errors are `$2.00` / `$10.00` (unlike `formatUsdc`).",
    ],
    literals: [
      { text: "Open /wallet in DM to create or import a wallet before seeding a pool.", ref: "src/bots/authorityOps.ts:636-641" },
      { text: "Pool seed must be at least $2.00 USDC.", ref: "src/bots/authorityOps.ts:644-651" },
      { text: "Pool seed exceeds the $10.00 USDC maximum.", ref: "src/bots/authorityOps.ts:653-660" },
      { text: "Pool seed exceeds your per-transaction cap ($X.XX).", ref: "src/bots/authorityOps.ts:662-669" },
      { text: "Insufficient USDC — need $X.XX, balance is $Y.YY.", ref: "src/bots/authorityOps.ts:678-685" },
    ],
  },
  {
    id: "A8",
    category: "A",
    name: "Simulated only (live trading off / dry-run)",
    trigger: "Create returned sent !== true or no signature",
    surface: "any chat (plain reply)",
    parseMode: null,
    text: "Market creation simulated; no market was persisted.",
    buttons: [],
    origin: "inline-mirror",
    sourceRefs: ["src/bots/authorityOps.ts:918-923", "src/bots/authorityOps.ts:1178-1184"],
  },
  {
    id: "A9",
    category: "A",
    name: "Created on-chain but not recorded",
    trigger: "Post-create DB insert failed",
    surface: "any chat (plain reply)",
    parseMode: null,
    text: "Market was created on-chain but could not be recorded; contact an operator.",
    buttons: [],
    origin: "inline-mirror",
    sourceRefs: [
      "src/bots/authorityOps.ts:978-983",
      "src/bots/authorityOps.ts:1216-1235",
    ],
    notes: ["Generic create failures are sliced to 220 chars (`authorityOps.ts:913-914, 1173-1174`)."],
  },
  {
    id: "A10",
    category: "A",
    name: "SUCCESS: dedup / existing market",
    trigger: "Create returned existing:true",
    surface: "group (card confirmation) / DM (plain reply)",
    parseMode: null,
    text: "Market mock_ux_ab12 already exists; this chat joined it. Use the card above to trade.",
    buttons: [],
    origin: "inline-mirror",
    sourceRefs: [
      "src/bots/telegram.ts:4424-4428",
      "src/bots/telegram.ts:4494-4496",
    ],
    notes: ["No-card variant omits the `Use the card above to trade.` sentence."],
  },
  {
    id: "A11",
    category: "A",
    name: "SUCCESS: SOCIAL market created",
    trigger: "Create returned ok:true, marketType:SOCIAL",
    surface: "group (card confirmation) / DM (plain reply)",
    parseMode: null,
    text: '✅ SOCIAL market created: mock_ux_ab12 — "Will Wagenn ship Phase 10?" · resolves 2026-12-15 15:00 UTC · admin @alice.',
    buttons: [],
    origin: "inline-mirror",
    sourceRefs: [
      "src/bots/telegram.ts:4429-4443",
      "src/bots/telegram.ts:4497-4507",
    ],
    notes: ["Card-path variant: `✅ SOCIAL market <CODE> is live: \"<question>\" · resolves <YYYY-MM-DD HH:MM> UTC · admin @<handle>.`"],
  },
  {
    id: "A12",
    category: "A",
    name: "SUCCESS: PRICE_PYTH market created",
    trigger: "Create returned ok:true, PRICE_PYTH",
    surface: "group (card confirmation) / DM (plain reply)",
    parseMode: null,
    text: "✅ Market mock_ux_ab12 created.",
    buttons: [],
    origin: "inline-mirror",
    sourceRefs: [
      "src/bots/telegram.ts:4444-4446",
      "src/bots/telegram.ts:4508-4510",
    ],
    notes: ["Card-path: `✅ Market <CODE> is live. Use the card above to trade.`"],
  },
  {
    id: "A13",
    category: "A",
    name: "Seed-outcome hint suffix",
    trigger: "Appended to A10–A12 when a seed was requested",
    surface: "suffix of a plain reply",
    parseMode: null,
    text: "\n💧 Pool seeded with $5.00 USDC.",
    buttons: [],
    origin: "inline-mirror",
    sourceRefs: ["src/bots/telegram.ts:4371-4405"],
    notes: [
      "Executed: `\\n💧 Pool seeded with $X.XX USDC.` (or `\\n💧 Pool seeded.`), optional `\\n⚠️ <warning>`.",
      "Not executed (reason≠EXISTING_MARKET): `\\n⚠️ Pool seed was not deposited (<reason>). Market is live but unfunded — retry with /join <CODE> cohost <amount>.`",
      "Warnings: `LP position was not recorded in the ledger; the pool may show unfunded.` / `Could not verify the LP ledger row; pool depth may be stale.`",
    ],
  },
  card(
    "A14",
    "A",
    "Newly broadcast group card (creation result)",
    "Successful /create in a group posts the normal card, then the A10–A12 confirmation",
    "group chat (HTML card, silently pinned)",
    { yesPriceBps: 6200 },
    ["src/bots/telegram.ts:4601-4670", "src/bots/telegram.ts:898-923"],
    "exported",
    ["Private /create replies text only (no card)."],
  ),
  meta(
    "A15",
    "A",
    "Create confirmation delivery surface (ladder)",
    "After the card, confirmation is delivered private→ephemeral→DM→plain",
    "delivery mechanic (text = A10–A12 + A13)",
    null,
    "inline-mirror",
    ["src/bots/telegram.ts:4573-4593"],
    ["No distinct copy; the text is A10/A11/A12 plus the A13 hint."],
  ),
  {
    id: "A16",
    category: "A",
    name: "/start setup_<code> deep-link helper",
    trigger: "Private /start setup_<code>",
    surface: "DM (plain reply)",
    parseMode: null,
    text: "Market mock_ux_ab12: place a wager with /wager mock_ux_ab12 yes <amount>, or /join mock_ux_ab12 to post the card.",
    buttons: [],
    origin: "inline-mirror",
    sourceRefs: ["src/bots/telegram.ts:4328-4340"],
    notes: ["Unknown code variant: `Unknown market code: <code>.`"],
  },

  // ======================= CATEGORY B =======================
  card("B1", "B", "Pyth market card, LIVE (non-hot)", "/join, /create or broadcaster edit", "group chat (HTML card; edit)", {}, [
    "src/bots/cardRenderer.ts:471-526",
    "src/bots/cardRenderer.ts:920-982",
    "src/bots/telegram.ts:898-923",
    "src/workers/cardBroadcaster.ts:687-704",
  ], "exported", [
    "Inventory B1 sample used hot-triggering values (VOL≥$100, traders≥10, mirrors≥3) yet omitted `🔥`; source adds it. This B1 uses a non-hot mock (VOL $80, 9 traders, 2 mirrors). B5 demonstrates the 🔥 marker.",
  ]),
  card(
    "B2",
    "B",
    "Social/custom market card, LIVE",
    "/join or /create for a quoted SOCIAL market",
    "group chat (HTML card)",
    {
      question: SOCIAL_QUESTION,
      resolver: { kind: "ADMIN", handle: "alice" },
      yesPriceBps: 4500,
      poolUsdcE6: 250_000_000n,
      volumeUsdcE6: 40_000_000n,
      uniqueTraders: 6,
      chatCount: 1,
    },
    ["src/bots/cardRenderer.ts:471-517", "src/bots/cardRenderer.ts:357-362"],
    "exported",
    ["The resolver model field is NOT rendered as a line; Social vs Pyth is visible only via the question text."],
  ),
  card("B3", "B", "FUNDING card (new, pool $0)", "Create persists status FUNDING before funding", "group chat (HTML card)", {
    status: "FUNDING",
    yesPriceBps: 5000,
    poolUsdcE6: 0n,
    volumeUsdcE6: 0n,
    uniqueTraders: 0,
    chatCount: 1,
  }, ["src/bots/authorityOps.ts:944", "src/bots/authorityOps.ts:1206"], "exported"),
  card("B4", "B", "THIN card (pool < target)", "Pool below target depth", "group chat (HTML card)", {
    status: "THIN",
    yesPriceBps: 5500,
    poolUsdcE6: 150_000_000n,
    volumeUsdcE6: 25_000_000n,
    uniqueTraders: 3,
    chatCount: 1,
  }, ["src/bots/cardRenderer.ts:368-383"], "exported"),
  card("B5", "B", "HOT marker variant", "isHotMarket && non-terminal", "group chat (HTML card)", {
    volumeUsdcE6: 1_200_000_000n,
    uniqueTraders: 12,
    chatCount: 3,
  }, ["src/bots/cardRenderer.ts:481-482", "src/bots/cardRenderer.ts:194-208"], "exported", [
    "Header gains ` 🔥` after the status badge; nothing else changes.",
  ]),
  card("B6", "B", "LOCKED card (betting closed)", "Pyth/social expiry reached, awaiting resolver", "group chat (HTML card)", {
    status: "LOCKED",
    expiryTs: NOW - 60n,
  }, ["src/bots/cardRenderer.ts:376-377", "src/bots/cardRenderer.ts:920-982"], "exported", [
    "Terminal: YES/NO row and Co-Host row are suppressed; no `Ends:` line; no 🔥.",
  ]),
  card("B7", "B", "RESOLVED YES card", "Resolver settled YES", "group chat (HTML card)", {
    status: "RESOLVED",
    winningSide: "YES",
    yesPriceBps: 10_000,
    resolutionProofUrl: TX,
  }, ["src/bots/cardRenderer.ts:378-379", "src/bots/cardRenderer.ts:487-511"], "exported", [
    "Adds `🏆 Winner: <b>YES</b>` and a Solscan `Proof:` link. Odds % is data-driven, not forced to 100/0.",
  ]),
  card("B8", "B", "RESOLVED NO card", "Resolver settled NO", "group chat (HTML card)", {
    status: "RESOLVED",
    winningSide: "NO",
    yesPriceBps: 0,
    resolutionProofUrl: TX,
  }, ["src/bots/cardRenderer.ts:378-379", "src/bots/cardRenderer.ts:487-511"], "exported"),
  card("B9", "B", "REFUNDED card (renderer-only)", "Status REFUNDED — renderer supports it, no producer writes it", "group chat (HTML card, hypothetical)", {
    status: "REFUNDED",
    poolUsdcE6: 420_000_000n,
    volumeUsdcE6: 80_000_000n,
  }, ["src/bots/cardRenderer.ts:380-381", "src/bots/cardRenderer.ts:389-391"], "unreachable", [
    "No code writes `markets.status = \"REFUNDED\"`; there is no void/cancel/refund command. Rendered for fidelity only; never live-sent by this script.",
  ]),
  card("B10", "B", "Creator fallback variant", "creatorName absent/blank or base58/canary username", "group chat (HTML card)", {
    creatorName: null,
  }, ["src/bots/cardRenderer.ts:473", "src/bots/cardRenderer.ts:64-75"], "exported", [
    "`├ Creator: <b>Wagenn</b>` fallback.",
  ]),
  card("B11", "B", "Co-host count variant", "Active LP contributors N>0", "group chat (HTML card)", {
    cohostCount: 3,
  }, ["src/bots/cardRenderer.ts:474", "src/bots/cardRenderer.ts:498"], "exported", [
    "`└ Co-hosts: <b>N</b>` is always present; names are never rendered.",
  ]),
  {
    id: "B12",
    category: "B",
    name: "Refresh interaction on a card",
    trigger: "Tap 🔄 Refresh → r:<CODE> → handleRefreshCallback",
    surface: "callback toast (+ broadcaster edit)",
    parseMode: null,
    text: "Refreshing…",
    buttons: [],
    origin: "inline-mirror",
    sourceRefs: ["src/bots/telegram.ts:2774-2833"],
    notes: [
      "Cooldown (<3s): `Refresh is cooling down — try again in a moment.`",
      "Normal: `Refreshing…`",
      "Market missing: `Market not found.`",
      "Edit failure (non-`message is not modified`): `Refresh failed. Please try again.`",
      "The refreshed card is the shared renderer (B1–B9).",
    ],
  },
  meta(
    "B13",
    "B",
    "t:<CODE> fallback → refresh",
    "decodeCallbackData toggle whose shortCode is not an active nonce",
    "callback (defensive route)",
    null,
    "dead",
    ["src/bots/telegram.ts:3828-3835"],
    ["No card emits `t:<CODE>`; the `t:` callback carries a quote nonce (C10). Defensive fallback only."],
  ),

  // ======================= CATEGORY C =======================
  {
    id: "C1",
    category: "C",
    name: "Stake ticket ephemeral (USDC)",
    trigger: "Tap 🟢 YES / 🔴 NO → o:<CODE>:y|n → handleTicketCallback",
    surface: "group ephemeral (HTML) — previewed as a normal message",
    parseMode: "HTML",
    text: ticketText("USDC"),
    buttons: ticketRows("YES", "USDC"),
    origin: "inline-mirror",
    sourceRefs: ["src/bots/telegram.ts:4801-4897", "src/bots/telegram.ts:4900-4926"],
    notes: [
      "Header emoji is `🎟` (U+1F39F, no VS16), unlike the card header `🎟️` (with VS16).",
      "`Balance:` line appears only when a wallet + loadWalletBalances exist; `formatMinorUnits` drops trailing zeros (`0.5 SOL`).",
      "At most two presets are shown (`.slice(0, 2)`); production ladder $10/$25 filtered by ≤25% pool.",
    ],
  },
  {
    id: "C2",
    category: "C",
    name: "Stake ticket ephemeral (SOL)",
    trigger: "⇄ Switch to SOL (C4), or a SOL-default user",
    surface: "group ephemeral (HTML) — previewed as a normal message",
    parseMode: "HTML",
    text: ticketText("SOL"),
    buttons: ticketRows("YES", "SOL"),
    origin: "inline-mirror",
    sourceRefs: ["src/bots/telegram.ts:4822-4896"],
    notes: ["SOL presets are USD-equivalents at the live SOL rate; bet callbacks use the `s<base36>` compact form."],
  },
  {
    id: "C3",
    category: "C",
    name: "Custom wager screen",
    trigger: "✏️ Custom → x:tkt:<CODE>:y|n",
    surface: "group ephemeral (HTML, edited in place) — previewed as a normal message",
    parseMode: "HTML",
    text: `✏️ <b>Custom wager</b>\nTap to copy, then edit the amount and send:\n<code>/wager ${SHORT} yes 10</code>`,
    buttons: [
      [
        {
          text: "📋 Copy command",
          style: "primary",
          copyText: { text: `/wager ${SHORT} yes 10` },
        },
      ],
      [
        { text: "← Back", callbackData: `x:tktback:${SHORT}:y` },
        { text: "❌ Cancel", style: "danger", callbackData: `x:tktcancel:${SHORT}:y` },
      ],
    ],
    origin: "inline-mirror",
    sourceRefs: ["src/bots/telegram.ts:4929-4976"],
    notes: ["Example amount is `1` under dev caps, `10` in production."],
  },
  {
    id: "C4",
    category: "C",
    name: "Ticket asset toggle (in place)",
    trigger: "⇄ Switch to … → x:tktasset:<CODE>:y|n",
    surface: "callback alert + edited ticket",
    parseMode: null,
    text: "This ticket expired. Tap the card again.",
    buttons: [],
    origin: "inline-mirror",
    sourceRefs: ["src/bots/telegram.ts:5027-5077"],
    notes: [
      "Foreign: `This ticket belongs to another user.`",
      "Market closed: `This market is no longer accepting wagers.`",
      "On success it edits C1↔C2 in place, preserving the entry.",
    ],
  },
  {
    id: "C5",
    category: "C",
    name: "Ticket Back",
    trigger: "← Back → x:tktback:<CODE>:y|n",
    surface: "callback alert + re-rendered ticket",
    parseMode: null,
    text: "This market is no longer accepting wagers.",
    buttons: [],
    origin: "inline-mirror",
    sourceRefs: ["src/bots/telegram.ts:4979-5024"],
    notes: ["On success it re-renders C1/C2 preserving the active asset."],
  },
  {
    id: "C6",
    category: "C",
    name: "Ticket Cancel",
    trigger: "❌ Cancel → x:tktcancel[:<CODE>:y|n]",
    surface: "callback toast (ephemeral deleted)",
    parseMode: null,
    text: "Cancelled",
    buttons: [],
    origin: "inline-mirror",
    sourceRefs: ["src/bots/telegram.ts:5083-5136"],
    notes: ["Foreign tap: `This ticket belongs to another user.` (no period difference: it has one)."],
  },
  {
    id: "C7",
    category: "C",
    name: "Confirm-wager quote (tap path)",
    trigger: "Preset tap inside the ticket → b: → handleBetCallback / issueConfirmQuote",
    surface: "group ephemeral (HTML) — previewed as a normal message",
    parseMode: "HTML",
    text: CONFIRM_TEXT,
    buttons: confirmButtons,
    origin: "inline-mirror",
    sourceRefs: ["src/bots/telegram.ts:2064-2086", "src/bots/telegram.ts:2088-2146", "src/bots/telegram.ts:925-998"],
    notes: [
      "Text = `Confirm wager?` + `\\n<side> <amount> <ASSET> on <CODE>`.",
      "Optional lines: stale `\\n⚠️ Live price is stale; it will refresh before execution.`; fill `\\nEst. fill <X.XX>¢ · impact <N> bps`; ATA rent `\\nNew market setup: +$<rent> USDC (<n> ATA(s)) · Total: $<total> USDC`.",
      "The in-place edit path escapes the preview with `escapeTelegramHtml`; the fresh path does not (no `<` occurs today).",
    ],
  },
  {
    id: "C8",
    category: "C",
    name: "Confirm-wager quote (/wager)",
    trigger: "/wager <code> <yes|no> <amount> [usdc|sol]",
    surface: "DM normal message / group ephemeral (HTML)",
    parseMode: "HTML",
    text: CONFIRM_TEXT,
    buttons: confirmButtons,
    origin: "inline-mirror",
    sourceRefs: ["src/bots/telegram.ts:4679-4722", "src/bots/telegram.ts:4725-4798"],
    notes: ["If the group ephemeral send fails it falls back to a plain DM with HTML tags stripped."],
  },
  {
    id: "C9",
    category: "C",
    name: "Confirm-wager quote after preset tap (in-place)",
    trigger: "Same as C7 second paragraph (editEphemeralInPlace path)",
    surface: "group ephemeral edit",
    parseMode: "HTML",
    text: "",
    buttons: confirmButtons,
    origin: "inline-mirror",
    sourceRefs: ["src/bots/telegram.ts:2127-2141"],
    notes: ["Identical copy to C7 and reuses C7's confirm keyboard (Confirm/Cancel + Switch to SOL)."],
  },
  meta(
    "C10",
    "C",
    "Quote asset toggle",
    "Tap 🔁 Switch to … → t:<nonce> with an active nonce",
    "callback alert + reissued C7",
    null,
    "inline-mirror",
    ["src/bots/telegram.ts:2148-2196"],
    ["Expired/foreign: `This quote expired. Tap the card again.` On success it deletes the old ephemeral and reissues C7 with a converted amount."],
  ),
  {
    id: "C11",
    category: "C",
    name: "Confirm tap → execution receipt (DM)",
    trigger: "Tap ✅ Confirm → q:<nonce>",
    surface: "DM (plain text receipt)",
    parseMode: null,
    text: `Wager submitted: ${SIG.slice(0, 8)}…`,
    buttons: [],
    origin: "inline-mirror",
    sourceRefs: [
      "src/bots/telegram.ts:2566-2696",
      "src/index.ts:282-451",
    ],
    notes: [
      "Toast before execution: `Submitting wager...`",
      "Executor literals: `Live trading is disabled.`, `Market is unavailable.`, `Wallet lookup failed.`, `Open /wallet in DM first.`, `Market not found.`, `Relayer is unavailable.`",
      "Success: `Wager submitted: <8-char-sig>…` or `Wager simulated.`",
      "Other failure: `Swap output landed just below the $1.00 USDC minimum floor — your USDC is safe in your wallet. Try a slightly larger SOL amount.`, `Wager failed. Please try again.`",
      "Defaults only if no message: `Wager submitted.` / `Wager not submitted.`",
    ],
    literals: [
      { text: "Insufficient USDC — need $<req> ($<wager> wager + $<rent> <N>-ATA setup), balance is $<bal>.", ref: "src/index.ts:389-393" },
      { text: "Insufficient USDC — need $<req>, balance is $<bal>.", ref: "src/index.ts:392" },
      { text: "Insufficient SOL — need <req> SOL, balance is <bal> SOL.", ref: "src/index.ts:403-408" },
    ],
  },
  card("C12", "C", "Post-bet card update", "Broadcaster re-renders the group card after trades", "group card edit (HTML)", {
    yesPriceBps: 6400,
    poolUsdcE6: 450_000_000n,
  }, ["src/workers/cardBroadcaster.ts:687-704", "src/index.ts:169-204"], "exported", [
    "No immediate per-user 'bet executed' card in the group; receipt is the C11 DM.",
  ]),
  meta(
    "C13",
    "C",
    "Cancel tap on quote",
    "Tap ❌ Cancel → k[:<nonce>]",
    "callback toast",
    null,
    "inline-mirror",
    ["src/bots/telegram.ts:2698-2711"],
    ["Releases the nonce, deletes the ephemeral, toast `Cancelled.` (with period)."],
  ),
  meta(
    "C14",
    "C",
    "Asset-preference callback a:<CODE>:<USDC|SOL>",
    "Direct callback only (no UI producer)",
    "callback toast",
    null,
    "dead",
    ["src/bots/telegram.ts:2713-2729"],
    ["No card/ticket emits `a:` callbacks. Handler would toast `Asset set to <USDC|SOL>.` Defensive route only."],
  ),

  // ======================= CATEGORY D =======================
  {
    id: "D1",
    category: "D",
    name: "No wallet / unregistered tap → onboarding",
    trigger: "Confirm or /wager without a registered wallet",
    surface: "callback alert / plain reply",
    parseMode: null,
    text: "Open /wallet in DM to create a wallet first.",
    buttons: [],
    origin: "inline-mirror",
    sourceRefs: [
      "src/bots/telegram.ts:2631",
      "src/bots/telegram.ts:4747",
      "src/bots/telegram.ts:1443-1461",
      "src/bots/telegram.ts:4305-4317",
    ],
    notes: [
      "Wallet gate (confirm/wager/portfolio): `Open /wallet in DM to create a wallet first.`",
      "Onboarding tray is DM-only, HTML parse mode, with a persistent reply keyboard.",
      "Group wallet commands: `Open a private chat with me to manage your wallet.`",
    ],
    literals: [
      { text: "Welcome to wagenn, home for social prediction markets.\n\nTo continue, create a wallet, or import an existing wallet.\n\n<blockquote>Wagenn is in beta. Micro stakes ($10 - $100) are recommended</blockquote>", ref: "src/bots/telegram.ts:1455-1460 (HTML)" },
      { text: "Reply keyboard row: [ ⚡ Generate New ] [ 🔑 Import Key ]", ref: "src/bots/telegram.ts:1449-1454" },
      { text: "Open a private chat with me to manage your wallet.", ref: "src/bots/telegram.ts:4308, 4321" },
    ],
  },
  {
    id: "D2",
    category: "D",
    name: "Market closed/locked/expired rejection",
    trigger: "Ticket/back/toggle/confirm on a terminal market",
    surface: "callback alert",
    parseMode: null,
    text: "This market is no longer accepting wagers.",
    buttons: [],
    origin: "inline-mirror",
    sourceRefs: ["src/bots/telegram.ts:4908", "src/bots/telegram.ts:4996", "src/bots/telegram.ts:5047", "src/bots/telegram.ts:2643"],
    notes: ["Co-Host on terminal: `This market is closed; Co-Host is unavailable.`"],
  },
  {
    id: "D3",
    category: "D",
    name: "/cap per-transaction cap exceeded",
    trigger: "Amount > user maxTxUsdcE6",
    surface: "callback alert / plain reply",
    parseMode: null,
    text: "Wager exceeds your per-transaction cap.",
    buttons: [],
    origin: "inline-mirror",
    sourceRefs: ["src/bots/telegram.ts:2660", "src/bots/telegram.ts:4783-4785", "src/bots/telegram.ts:2449-2451"],
    notes: ["`/wager` and Co-Host include the cap: `That exceeds your per-transaction cap ($X.XX).`"],
  },
  {
    id: "D4",
    category: "D",
    name: "Insufficient USDC / SOL",
    trigger: "Balance below amount",
    surface: "callback alert / plain reply",
    parseMode: null,
    text: "Insufficient USDC: you have $5, need $10.",
    buttons: [],
    origin: "inline-mirror",
    sourceRefs: ["src/bots/telegram.ts:2456-2458", "src/index.ts:389-407"],
    notes: ["Betting variants come from the executor (C11); seed variant from authorityOps (A7)."],
  },
  {
    id: "D5",
    category: "D",
    name: "Below minimum / invalid amount",
    trigger: "Amount below floor or unparsable",
    surface: "callback alert / plain reply",
    parseMode: null,
    text: "Wager amount is below the minimum.",
    buttons: [],
    origin: "inline-mirror",
    sourceRefs: ["src/bots/telegram.ts:2653", "src/bots/assetConvert.ts:143-171", "src/bots/telegram.ts:4762-4766", "src/bots/telegram.ts:4736"],
    notes: [
      "`/wager` floor copy: `USDC wagers must be at least $10.` / `USDC wagers are capped at $2.00 in dev mode.` / `SOL wagers must be at least 0.01 SOL.` / `SOL wagers are capped at 0.03 SOL in dev mode.` / `SOL wagers must be worth at least $10.`",
      "Invalid amount: `Enter a positive USDC amount (max 6 decimals).` / `Enter a positive SOL amount (max 9 decimals).`",
      "Usage: `Usage: /wager <code> <yes|no> <amount> [usdc|sol]`",
      "Co-Host bounds: `Co-Host amount must be at least $2.` / `Co-Host amount must be at most $10.` / `That Co-Host amount is invalid. Tap the card again.` / `Enter a USDC amount between $2 and $10 (for example 5).`",
    ],
  },
  {
    id: "D6",
    category: "D",
    name: "Expired / used / foreign callbacks",
    trigger: "Stale or foreign nonce/ticket/portfolio",
    surface: "callback alert",
    parseMode: null,
    text: "This confirmation expired. Tap the card again.",
    buttons: [],
    origin: "inline-mirror",
    sourceRefs: ["src/bots/telegram.ts:2580", "src/bots/telegram.ts:2603", "src/bots/telegram.ts:5037", "src/bots/telegram.ts:5041", "src/bots/telegram.ts:3804", "src/bots/telegram.ts:1720-1729"],
    notes: [
      "`This quote expired. Tap the card again.` / `This confirmation was already used.`",
      "`This ticket expired. Tap the card again.` / `This ticket belongs to another user.`",
      "`This action is no longer available.` (generic decode failure)",
      "`This portfolio message expired.` / `This portfolio message belongs to another user.`",
    ],
  },
  meta(
    "D7",
    "D",
    "Slippage / min-liquidity / RPC failure",
    "No dedicated user-facing copy exists",
    "absent",
    null,
    "absent",
    ["src/bots/telegram.ts:441-445", "src/bots/telegram.ts:986-988"],
    [
      "No dedicated slippage/min-liquidity/RPC message on Telegram. The only slippage copy is the executor floor message (C11); quote-preview failures silently omit the `Est. fill` line; other failures collapse to `Wager failed. Please try again.` / `Market unavailable right now.` / `Market not found.`",
    ],
  ),
  {
    id: "D8",
    category: "D",
    name: "Live-trading disabled",
    trigger: "LIVE_TRADING_ENABLED=false",
    surface: "callback alert / plain reply",
    parseMode: null,
    text: "Live trading is disabled.",
    buttons: [],
    origin: "inline-mirror",
    sourceRefs: ["src/bots/telegram.ts:2590-2610", "src/bots/telegram.ts:2411", "src/core/autoClaim.ts:121-122"],
    notes: [
      "Build-without-executor variant: `Trading is not enabled in this build.`",
      "Claims: `Claims are disabled while live trading is off.`",
      "LP: `LP withdrawal is disabled while live trading is off.`",
      "`/resolve`: `Resolution was simulated only (live trading disabled); nothing was broadcast or written.`",
    ],
  },
  {
    id: "D9",
    category: "D",
    name: "Create/ops unavailable",
    trigger: "Missing ops wiring / disabled operator",
    surface: "plain reply",
    parseMode: null,
    text: "Market resolution is disabled (AUTHORITY_OPS_ENABLED=false).",
    buttons: [],
    origin: "inline-mirror",
    sourceRefs: ["src/bots/telegram.ts:5578", "src/bots/telegram.ts:5595-5597", "src/bots/authorityOps.ts:333-338"],
    notes: [
      "`Resolution is unavailable right now.` / `Resolution requires a live connection.`",
      "Co-Host: `Co-Host deposits are unavailable in this build.` / `Co-Host deposit was not executed (<reason>).` / `Deposit confirmed on-chain; ledger reconciliation pending — contact support.`",
    ],
  },
  meta(
    "D10",
    "D",
    "Refresh failures",
    "Refresh cooldown / missing market / edit failure",
    "callback toast",
    null,
    "inline-mirror",
    ["src/bots/telegram.ts:2785", "src/bots/telegram.ts:2793", "src/bots/telegram.ts:2825", "src/bots/telegram.ts:2798"],
    ["Identical toasts to B12; catalogued together."],
  ),
  meta(
    "D11",
    "D",
    "Group→DM zero-leak ladder",
    "Ephemeral unsupported / foreign context",
    "delivery mechanic",
    null,
    "inline-mirror",
    ["src/bots/telegram.ts:559-623", "src/bots/telegram.ts:3568-3574"],
    ["Never posts private content to the public chat; falls back to a show_alert + private DM. `✕ Dismiss` (`x:ped`) is the shared dismiss button."],
  ),

  // ======================= CATEGORY E =======================
  meta(
    "E1",
    "E",
    "LOCKED (awaiting settlement)",
    "Expiry reached; awaiting Pyth Hermes or operator /resolve",
    "card-only (= B6)",
    "HTML",
    "exported",
    ["src/bots/cardRenderer.ts:376-377", "src/workers/pythResolver.ts:358-372"],
    ["No separate 'awaiting settlement' message. PythResolver flips the DB row; the broadcaster re-renders."],
  ),
  card("E2", "E", "RESOLVED YES card", "Pyth auto-resolve or social /resolve YES", "group chat (HTML card)", {
    status: "RESOLVED",
    winningSide: "YES",
    yesPriceBps: 10_000,
    resolutionProofUrl: TX,
  }, ["src/bots/cardRenderer.ts:487-511", "src/bots/authorityOps.ts:408"], "exported", [
    "Pyth proof label is `Pyth Hermes`; social proof is `Solscan`.",
  ]),
  card("E3", "E", "RESOLVED NO card", "Pyth auto-resolve or social /resolve NO", "group chat (HTML card)", {
    status: "RESOLVED",
    winningSide: "NO",
    yesPriceBps: 0,
    resolutionProofUrl: TX,
  }, ["src/bots/cardRenderer.ts:487-511"], "exported"),
  {
    id: "E4",
    category: "E",
    name: "/resolve usage error",
    trigger: "Malformed /resolve arguments",
    surface: "any chat (plain reply)",
    parseMode: null,
    text: "Usage: /resolve <code> YES|NO",
    buttons: [],
    origin: "inline-mirror",
    sourceRefs: ["src/bots/telegram.ts:5559"],
  },
  {
    id: "E5",
    category: "E",
    name: "/resolve unknown market",
    trigger: "No market with the given code",
    surface: "any chat (plain reply)",
    parseMode: null,
    text: "Unknown market mock_ux_ab12.",
    buttons: [],
    origin: "inline-mirror",
    sourceRefs: ["src/bots/authorityOps.ts:282-287", "src/bots/telegram.ts:5616"],
  },
  {
    id: "E6",
    category: "E",
    name: "/resolve on a PRICE_PYTH market",
    trigger: "Market type is PRICE_PYTH",
    surface: "any chat (plain reply)",
    parseMode: null,
    text: "mock_ux_ab12 is a PRICE_PYTH market and resolves automatically via Pyth.",
    buttons: [],
    origin: "inline-mirror",
    sourceRefs: ["src/bots/authorityOps.ts:289-294"],
  },
  {
    id: "E7",
    category: "E",
    name: "/resolve already resolved",
    trigger: "winningSide set or status RESOLVED",
    surface: "any chat (plain reply)",
    parseMode: null,
    text: "mock_ux_ab12 is already resolved (YES).",
    buttons: [],
    origin: "inline-mirror",
    sourceRefs: ["src/bots/authorityOps.ts:296-303", "src/bots/authorityOps.ts:358-362"],
    notes: ["No-side variant: `<CODE> is already resolved.` On-chain variant: `<CODE> is already resolved on-chain (<SIDE>).`"],
  },
  {
    id: "E8",
    category: "E",
    name: "/resolve unauthorized",
    trigger: "Caller is not operator or resolver wallet",
    surface: "any chat (plain reply)",
    parseMode: null,
    text: "You are not authorized to resolve this market.",
    buttons: [],
    origin: "inline-mirror",
    sourceRefs: ["src/bots/authorityOps.ts:325-330"],
  },
  {
    id: "E9",
    category: "E",
    name: "/resolve disabled",
    trigger: "AUTHORITY_OPS_ENABLED=false",
    surface: "any chat (plain reply)",
    parseMode: null,
    text: "Market resolution is disabled (AUTHORITY_OPS_ENABLED=false).",
    buttons: [],
    origin: "inline-mirror",
    sourceRefs: ["src/bots/telegram.ts:5595-5597", "src/bots/authorityOps.ts:333-338"],
  },
  {
    id: "E10",
    category: "E",
    name: "/resolve simulated",
    trigger: "No real on-chain resolve (sent !== true)",
    surface: "any chat (plain reply)",
    parseMode: null,
    text: "Resolution was simulated only (live trading disabled); nothing was broadcast or written.",
    buttons: [],
    origin: "inline-mirror",
    sourceRefs: ["src/bots/authorityOps.ts:399-405"],
  },
  {
    id: "E11",
    category: "E",
    name: "/resolve failure",
    trigger: "Unexpected resolve error",
    surface: "any chat (plain reply)",
    parseMode: null,
    text: "Resolution failed. Please try again.",
    buttons: [],
    origin: "inline-mirror",
    sourceRefs: ["src/bots/telegram.ts:5603", "src/bots/authorityOps.ts:369-374"],
    notes: ["Service failure message is sliced to 220 chars; no-live-connection: `Resolution requires a live connection.`"],
  },
  {
    id: "E12",
    category: "E",
    name: "/resolve success",
    trigger: "Resolve executed with a signature",
    surface: "any chat (plain reply)",
    parseMode: null,
    text: `✅ Resolved mock_ux_ab12 as YES.\nTx: ${TX}`,
    buttons: [],
    origin: "inline-mirror",
    sourceRefs: ["src/bots/telegram.ts:5607-5613"],
    notes: ["`Tx:` line only when a signature exists; triggers auto-claim (F)."],
  },
  meta(
    "E13",
    "E",
    "Voided / Cancelled / Refundable market",
    "No command or flow voids/refunds a market",
    "unreachable renderer branch (= B9)",
    "HTML",
    "unreachable",
    ["src/bots/cardRenderer.ts:380-381", "src/db/schema.ts:44"],
    ["Only REFUNDED (B9) is renderable; there is no void/refund command and no refund-claim path."],
  ),
  meta(
    "E14",
    "E",
    "Disputed / manual resolution",
    "Not implemented",
    "absent",
    null,
    "absent",
    ["src/bots/authorityOps.ts:273-438"],
    ["Resolution is binary operator /resolve <code> YES|NO (SOCIAL only); PRICE_PYTH auto-resolves. No dispute/evidence/arbitration UI exists."],
  ),

  // ======================= CATEGORY F =======================
  {
    id: "F1",
    category: "F",
    name: "DM /portfolio claim button (resolved)",
    trigger: "Resolved market with a winning side",
    surface: "DM (HTML) — summary + claim row",
    parseMode: "HTML",
    text: DM_PORTFOLIO_TEXT,
    buttons: [[{ text: `🏆 Claim ${SHORT}`, callbackData: `c:${SHORT}:USDC` }]],
    origin: "inline-mirror",
    sourceRefs: ["src/bots/telegram.ts:4089-4100", "src/bots/telegram.ts:4200-4230"],
    notes: [
      "Composite preview: the real DM message is the `loadPortfolioSummary` text plus an appended `[ 🏆 Claim <CODE> ]` row (`c:<CODE>:USDC`).",
      "The summary text is shared by G14/F1/F10/G16.",
    ],
  },
  {
    id: "F2",
    category: "F",
    name: "Claim success receipt",
    trigger: "c:<CODE>:USDC → CLAIMED",
    surface: "DM plain text",
    parseMode: null,
    text: claimResultMessage(SHORT, CLAIMED),
    buttons: [],
    origin: "exported",
    sourceRefs: ["src/core/autoClaim.ts:108-129", "src/bots/telegram.ts:3890-3893"],
  },
  {
    id: "F3",
    category: "F",
    name: "Nothing to claim",
    trigger: "CLAIM status NOTHING_TO_CLAIM",
    surface: "DM plain text",
    parseMode: null,
    text: claimResultMessage(SHORT, { status: "NOTHING_TO_CLAIM", reason: "NO_WINNING_BALANCE" }),
    buttons: [],
    origin: "exported",
    sourceRefs: ["src/core/autoClaim.ts:117-118"],
  },
  {
    id: "F4",
    category: "F",
    name: "Claim on unresolved market",
    trigger: "CLAIM status NOT_RESOLVED",
    surface: "DM plain text",
    parseMode: null,
    text: claimResultMessage(SHORT, { status: "NOT_RESOLVED" }),
    buttons: [],
    origin: "exported",
    sourceRefs: ["src/core/autoClaim.ts:119-120"],
  },
  {
    id: "F5",
    category: "F",
    name: "Claim, live trading off",
    trigger: "CLAIM status LIVE_TRADING_DISABLED",
    surface: "DM plain text",
    parseMode: null,
    text: claimResultMessage(SHORT, { status: "LIVE_TRADING_DISABLED" }),
    buttons: [],
    origin: "exported",
    sourceRefs: ["src/core/autoClaim.ts:121-122"],
  },
  {
    id: "F6",
    category: "F",
    name: "Claim, no user",
    trigger: "CLAIM status USER_NOT_FOUND",
    surface: "DM plain text",
    parseMode: null,
    text: claimResultMessage(SHORT, { status: "USER_NOT_FOUND" }),
    buttons: [],
    origin: "exported",
    sourceRefs: ["src/core/autoClaim.ts:123-124"],
  },
  {
    id: "F7",
    category: "F",
    name: "Claim RPC/network failure",
    trigger: "CLAIM status RPC_ERROR",
    surface: "DM plain text",
    parseMode: null,
    text: claimResultMessage(SHORT, { status: "RPC_ERROR" }),
    buttons: [],
    origin: "exported",
    sourceRefs: ["src/core/autoClaim.ts:125-127"],
  },
  {
    id: "F8",
    category: "F",
    name: "Group claim tap rejected",
    trigger: "Group/forged claim callback",
    surface: "callback alert",
    parseMode: null,
    text: "Open /portfolio in a private chat to claim winnings.",
    buttons: [],
    origin: "inline-mirror",
    sourceRefs: ["src/bots/telegram.ts:3866-3872", "src/bots/telegram.ts:3875-3877"],
    notes: ["No executor: `Claims are unavailable in this build.` No user: `Open /wallet in DM to create or import a wallet first.`"],
  },
  {
    id: "F9",
    category: "F",
    name: "Auto-paid DM notification",
    trigger: "Post-resolution auto-claim success",
    surface: "DM plain text",
    parseMode: null,
    text: `🏆 Auto-paid $25.00 USDC from ${SHORT} — already in your wallet\n${TX}`,
    buttons: [],
    origin: "inline-mirror",
    sourceRefs: ["src/core/autoClaim.ts:1045-1050"],
  },
  {
    id: "F10",
    category: "F",
    name: "Unresolved-position buttons",
    trigger: "Portfolio row for an unresolved market",
    surface: "DM (HTML) — summary + unresolved-position rows",
    parseMode: "HTML",
    text: DM_PORTFOLIO_TEXT,
    buttons: [
      [
        { text: `💸 Cash Out ${SHORT}`, callbackData: `p:${SHORT}:CASHOUT` },
        { text: `🏆 Claim USDC ${SHORT}`, callbackData: `c:${SHORT}:USDC` },
        { text: `🏆 Claim SOL ${SHORT}`, callbackData: `c:${SHORT}:SOL` },
      ],
    ],
    origin: "inline-mirror",
    sourceRefs: ["src/bots/telegram.ts:4104-4129", "src/bots/telegram.ts:3845-3847", "src/bots/telegram.ts:4200-4230"],
    notes: [
      "Composite preview: the real DM message is the `loadPortfolioSummary` text plus the unresolved-position row.",
      "Rows: `[ 💸 Cash Out <CODE> ]` (`p:<CODE>:CASHOUT`), `[ 🏆 Claim USDC <CODE> ]` (`c:<CODE>:USDC`), `[ 🏆 Claim SOL <CODE> ]` (`c:<CODE>:SOL`).",
      "Cash Out is a 'coming soon' toast: `Automated exits & claims are coming soon.` Claim USDC/SOL on an unresolved market returns the NOT_RESOLVED copy (F4).",
    ],
  },
  meta(
    "F11",
    "F",
    "Refund claim (void market)",
    "No refund flow exists",
    "absent",
    null,
    "absent",
    ["src/core/autoClaim.ts:117-118"],
    ["`NOTHING_TO_CLAIM` (F3) is the closest copy; there is no REFUNDED claim path."],
  ),
  meta(
    "F12",
    "F",
    "Group card on RESOLVED has no claim affordance",
    "Terminal card keyboard",
    "card-only (= B7/B8)",
    "HTML",
    "exported",
    ["src/bots/cardRenderer.ts:950-982"],
    ["Terminal row is `[ 📊 Portfolio ][ 🔄 Refresh ]` only; claims are discovered via DM Portfolio (F1)."],
  ),

  // ======================= CATEGORY G =======================
  {
    id: "G1",
    category: "G",
    name: "Co-Host panel (ephemeral)",
    trigger: "Tap 💧 Co-Host → c:<CODE>",
    surface: "group ephemeral (HTML) — previewed as a normal message",
    parseMode: "HTML",
    text: [
      `💧 Co-Host ${SHORT}`,
      "Pool: $420",
      "Co-hosts: 0",
      "Your balance: 12.34 USDC",
      "",
      "Seed a private tranche ($2–$10):",
    ].join("\n"),
    buttons: [
      [
        { text: "$2", style: "primary", callbackData: `x:chp:${SHORT}:${(2_000_000n).toString(36)}` },
        { text: "$5", style: "primary", callbackData: `x:chp:${SHORT}:${(5_000_000n).toString(36)}` },
        { text: "$10", style: "primary", callbackData: `x:chp:${SHORT}:${(10_000_000n).toString(36)}` },
      ],
      [{ text: "✏️ Custom Amount", style: "primary", callbackData: `x:chc:${SHORT}` }],
      [{ text: "✕ Dismiss", callbackData: `x:ped:${DISMISS_NONCE}` }],
    ],
    origin: "inline-mirror",
    sourceRefs: ["src/bots/telegram.ts:2255-2338"],
    notes: [
      "`formatUsdc` drops `.00`, so the pool/balance lines are `$420` / `$12.34`.",
      "Presets are filtered by the $2–$10 seed range, user cap, and live USDC; zero-leak fallback DM: `Use /join <CODE> cohost <amount> to Co-Host this market.`",
    ],
  },
  {
    id: "G2",
    category: "G",
    name: "Co-Host panel, unregistered variant",
    trigger: "💧 Co-Host without a wallet",
    surface: "group ephemeral (HTML)",
    parseMode: "HTML",
    text: [
      `💧 Co-Host ${SHORT}`,
      "Pool: $420",
      "Co-hosts: 0",
      "Open /wallet in DM to create or import a wallet before Co-Hosting.",
      "",
      "Then tap Co-Host again.",
    ].join("\n"),
    buttons: [[{ text: "✕ Dismiss", callbackData: `x:ped:${DISMISS_NONCE}` }]],
    origin: "inline-mirror",
    sourceRefs: ["src/bots/telegram.ts:2291-2320"],
    notes: ["Presets and the custom-amount row are omitted without a wallet."],
  },
  {
    id: "G3",
    category: "G",
    name: "Co-Host terminal rejection",
    trigger: "Co-Host on a LOCKED/RESOLVED/REFUNDED market",
    surface: "callback alert / DM",
    parseMode: null,
    text: "This market is closed; Co-Host is unavailable.",
    buttons: [],
    origin: "inline-mirror",
    sourceRefs: ["src/bots/telegram.ts:2260-2266", "src/bots/telegram.ts:2367-2370", "src/bots/telegram.ts:2419-2421"],
  },
  {
    id: "G4",
    category: "G",
    name: "Co-Host custom amount DM prompt",
    trigger: "✏️ Custom Amount → x:chc:<CODE>",
    surface: "DM (HTML)",
    parseMode: "HTML",
    text: `✏️ Co-Host ${SHORT}\nReply with a USDC amount between $2 and $10 (for example <code>5</code>).`,
    buttons: [],
    origin: "inline-mirror",
    sourceRefs: ["src/bots/telegram.ts:2363-2397"],
    notes: ["DM-open failure alert: `Couldn't open a DM. Use /join <CODE> cohost <amount>.`"],
  },
  {
    id: "G5",
    category: "G",
    name: "Co-Host custom amount invalid retry",
    trigger: "Non-numeric reply to the armed Co-Host prompt",
    surface: "DM plain text",
    parseMode: null,
    text: "Enter a USDC amount between $2 and $10 (for example 5).",
    buttons: [],
    origin: "inline-mirror",
    sourceRefs: ["src/bots/telegram.ts:2548-2551"],
  },
  {
    id: "G6",
    category: "G",
    name: "Co-Host deposit success receipt",
    trigger: "Co-Host deposit executed",
    surface: "DM plain text / reply",
    parseMode: null,
    text: `💧 Co-Hosted $5 into ${SHORT}\nPool now $425\n${TX}`,
    buttons: [],
    origin: "inline-mirror",
    sourceRefs: ["src/bots/telegram.ts:2236-2247"],
  },
  {
    id: "G7",
    category: "G",
    name: "Co-Host deposit rejections",
    trigger: "Pre-flight rejection in executeCohostDeposit",
    surface: "DM plain text / reply",
    parseMode: null,
    text: "Insufficient USDC: you have $5, need $10.",
    buttons: [],
    origin: "inline-mirror",
    sourceRefs: ["src/bots/telegram.ts:2403-2527"],
    notes: [
      "Full set: `Live trading is disabled.` / `Unknown market code.` / `This market is closed; Co-Host is unavailable.` / `Open /wallet in DM to create or import a wallet before Co-Hosting.` / `Co-Host amount must be at least $2.` / `Co-Host amount must be at most $10.` / `That exceeds your per-transaction cap ($X.XX).` / `Co-Host deposits are unavailable in this build.` / `Co-Host deposit was not executed (<reason>).` / `Deposit confirmed on-chain; ledger reconciliation pending — contact support.`",
    ],
  },
  {
    id: "G8",
    category: "G",
    name: "/join usage error",
    trigger: "Missing /join code",
    surface: "any chat (plain reply)",
    parseMode: null,
    text: "Usage: /join WGN-XXXX [cohost] [amountUsd]",
    buttons: [],
    origin: "inline-mirror",
    sourceRefs: ["src/bots/telegram.ts:5392"],
  },
  {
    id: "G9",
    category: "G",
    name: "/join unknown market",
    trigger: "Unknown /join code",
    surface: "any chat (plain reply)",
    parseMode: null,
    text: "Unknown market code.",
    buttons: [],
    origin: "inline-mirror",
    sourceRefs: ["src/bots/telegram.ts:5401"],
  },
  {
    id: "G10",
    category: "G",
    name: "/join cohost validation",
    trigger: "Invalid /join cohost amount",
    surface: "any chat (plain reply)",
    parseMode: null,
    text: "Co-Host liquidity must be at least $1.00 USDC.",
    buttons: [],
    origin: "inline-mirror",
    sourceRefs: ["src/bots/telegram.ts:5424-5460"],
    notes: [
      "Also: `Co-Host amount must be a positive USDC value with at most 6 decimals.` / `Co-Host liquidity exceeds the $10 dev cap.` / `Open /wallet in DM to create or import a wallet before Co-Hosting.` / `Co-Host amount exceeds your per-transaction cap ($X.XX).`",
    ],
  },
  {
    id: "G11",
    category: "G",
    name: "/join cohost deposit not executed → mirror",
    trigger: "Co-Host deposit fails during /join",
    surface: "any chat (plain reply)",
    parseMode: null,
    text: `Co-Host liquidity deposit was not executed (deposit failed). Joined as a mirror instead; use /join ${SHORT} for a mirror card.`,
    buttons: [],
    origin: "inline-mirror",
    sourceRefs: ["src/bots/telegram.ts:5486-5492"],
  },
  {
    id: "G12",
    category: "G",
    name: "/join cohost success",
    trigger: "Co-Host deposit executed during /join",
    surface: "any chat (plain reply)",
    parseMode: null,
    text: `Joined ${SHORT} as a Co-Host.`,
    buttons: [],
    origin: "inline-mirror",
    sourceRefs: ["src/bots/telegram.ts:5540-5542"],
  },
  meta(
    "G13",
    "G",
    "/join posts the group card",
    "Any successful /join",
    "group card (= B)",
    "HTML",
    "exported",
    ["src/bots/telegram.ts:5524-5535"],
    ["No separate mirror chatter; the card is the shared renderer (B1–B11)."],
  ),
  {
    id: "G14",
    category: "G",
    name: "DM /portfolio summary",
    trigger: "/portfolio in a private chat",
    surface: "DM (HTML)",
    parseMode: "HTML",
    text: DM_PORTFOLIO_TEXT,
    buttons: [],
    origin: "inline-mirror",
    sourceRefs: ["src/bots/telegram.ts:4200-4230", "src/bots/telegram.ts:5619-5638"],
    notes: [
      "`formatMinorUnits` has NO space before the unit (`0.5SOL`). Zero balances: `SOL: unavailable` / `USDC: unavailable`.",
      "The live DM message appends one or more of the F1/F10/G16 button rows; those states preview the full composite (summary + row).",
      "An optional prediction block may be appended (HTML) when prediction lines exist.",
    ],
  },
  {
    id: "G15",
    category: "G",
    name: "Group ephemeral 📊 Portfolio",
    trigger: "Tap 📊 Portfolio → p:<CODE>",
    surface: "group ephemeral (HTML) — previewed as a normal message",
    parseMode: "HTML",
    text: formatPortfolioText({
      balances: { usdcE6: 12_340_000n, lamports: 500_000_000n },
      solUsdE6: 150_000_000n,
      openPositions: [
        { shortCode: SHORT, side: "YES", shares: 25_000_000n, status: "LIVE" },
        { shortCode: SHORT2, side: "NO", shares: 10_000_000n, status: "LOCKED" },
      ],
      closedPositions: [
        { shortCode: SHORT3, side: "YES", shares: 5_000_000n, status: "RESOLVED" },
      ],
    }),
    buttons: [[{ text: "❌ Cancel", style: "danger", callbackData: `x:ed:mock_ux_portfolio` }]],
    origin: "exported",
    sourceRefs: ["src/bots/telegram.ts:2731-2768", "src/bots/cardRenderer.ts:292-355"],
    notes: [
      "Uses the exported `formatPortfolioText` verbatim; `solUsdE6>0` appends ` (~$X total)`.",
      "Empty group: `<b>Open (0):</b> None` / `<b>Closed (0):</b> None`; no balances: `💼 Assets: Balance unavailable`.",
    ],
  },
  {
    id: "G16",
    category: "G",
    name: "DM /portfolio LP withdraw button",
    trigger: "Resolved market with a non-withdrawn LP row",
    surface: "DM (HTML) — summary + LP-withdraw row",
    parseMode: "HTML",
    text: DM_PORTFOLIO_TEXT,
    buttons: [[{ text: `💧 Withdraw LP ${SHORT}`, callbackData: `c:${SHORT}:LP` }]],
    origin: "inline-mirror",
    sourceRefs: ["src/bots/telegram.ts:4178-4187", "src/bots/telegram.ts:4200-4230"],
    notes: [
      "Composite preview: the real DM message is the `loadPortfolioSummary` text plus an appended `[ 💧 Withdraw LP <CODE> ]` row (`c:<CODE>:LP`).",
      "The summary text is shared by G14/F1/F10/G16.",
    ],
  },
  {
    id: "G17",
    category: "G",
    name: "LP withdraw success",
    trigger: "c:<CODE>:LP → WITHDRAWN",
    surface: "DM plain text",
    parseMode: null,
    text: withdrawLpResultMessage(SHORT, WITHDRAWN),
    buttons: [],
    origin: "exported",
    sourceRefs: ["src/core/autoClaim.ts:135-158", "src/bots/telegram.ts:3935-3938"],
  },
  {
    id: "G18",
    category: "G",
    name: "LP withdraw non-success",
    trigger: "LP withdraw NOTHING_TO_WITHDRAW / NOT_RESOLVED / disabled / error",
    surface: "DM plain text",
    parseMode: null,
    text: withdrawLpResultMessage(SHORT, { status: "NOTHING_TO_WITHDRAW", reason: "NO_LP_POSITION" }),
    buttons: [],
    origin: "exported",
    sourceRefs: ["src/core/autoClaim.ts:146-156"],
    notes: ["Also NOT_RESOLVED, LIVE_TRADING_DISABLED, USER_NOT_FOUND, RPC_ERROR."],
  },
  {
    id: "G19",
    category: "G",
    name: "LP withdraw group/forged rejection",
    trigger: "Group or forged LP withdraw callback",
    surface: "callback alert",
    parseMode: null,
    text: "Open /portfolio in a private chat to withdraw LP.",
    buttons: [],
    origin: "inline-mirror",
    sourceRefs: ["src/bots/telegram.ts:3908-3922"],
    notes: ["No executor: `LP withdrawal is unavailable in this build.` No user: `Open /wallet in DM to create or import a wallet first.`"],
  },
  {
    id: "G20",
    category: "G",
    name: "Auto-withdraw DM notification",
    trigger: "Post-resolution auto LP settlement success",
    surface: "DM plain text",
    parseMode: null,
    text: `💧 Auto-withdrew $8.40 LP USDC from ${SHORT} — already in your wallet\n${TX}`,
    buttons: [],
    origin: "inline-mirror",
    sourceRefs: ["src/core/autoClaim.ts:1085-1101"],
  },
  {
    id: "G21",
    category: "G",
    name: "Portfolio empty states",
    trigger: "No positions",
    surface: "group ephemeral (HTML)",
    parseMode: "HTML",
    text: formatPortfolioText({
      balances: { usdcE6: 12_340_000n, lamports: 500_000_000n },
      openPositions: [],
      closedPositions: [],
    }),
    buttons: [],
    origin: "exported",
    sourceRefs: ["src/bots/cardRenderer.ts:321-355", "src/bots/telegram.ts:4221-4228"],
    notes: ["DM formatter uses `Open: 0` / `Closed: 0`; group uses `<b>Open (0):</b> None`."],
  },
  {
    id: "G22",
    category: "G",
    name: "Portfolio dismiss",
    trigger: "Tap ❌ Cancel → x:ed:<nonce>",
    surface: "callback alert (ephemeral deleted)",
    parseMode: null,
    text: "This portfolio message expired.",
    buttons: [],
    origin: "inline-mirror",
    sourceRefs: ["src/bots/telegram.ts:1716-1742"],
    notes: ["Foreign: `This portfolio message belongs to another user.`"],
  },
];

// ---------------------------------------------------------------------------
// Catalog index constant (ID + origin). MUST match the catalog State Index.
// ---------------------------------------------------------------------------

export const CATALOG_STATE_INDEX: readonly (readonly [string, Origin])[] = [
  ["A1", "inline-mirror"], ["A2", "inline-mirror"], ["A3", "inline-mirror"],
  ["A4", "exported"], ["A5", "exported"], ["A6", "inline-mirror"],
  ["A7", "inline-mirror"], ["A8", "inline-mirror"], ["A9", "inline-mirror"],
  ["A10", "inline-mirror"], ["A11", "inline-mirror"], ["A12", "inline-mirror"],
  ["A13", "inline-mirror"], ["A14", "exported"], ["A15", "inline-mirror"],
  ["A16", "inline-mirror"],
  ["B1", "exported"], ["B2", "exported"], ["B3", "exported"], ["B4", "exported"],
  ["B5", "exported"], ["B6", "exported"], ["B7", "exported"], ["B8", "exported"],
  ["B9", "unreachable"], ["B10", "exported"], ["B11", "exported"],
  ["B12", "inline-mirror"], ["B13", "dead"],
  ["C1", "inline-mirror"], ["C2", "inline-mirror"], ["C3", "inline-mirror"],
  ["C4", "inline-mirror"], ["C5", "inline-mirror"], ["C6", "inline-mirror"],
  ["C7", "inline-mirror"], ["C8", "inline-mirror"], ["C9", "inline-mirror"],
  ["C10", "inline-mirror"], ["C11", "inline-mirror"], ["C12", "exported"],
  ["C13", "inline-mirror"], ["C14", "dead"],
  ["D1", "inline-mirror"], ["D2", "inline-mirror"], ["D3", "inline-mirror"],
  ["D4", "inline-mirror"], ["D5", "inline-mirror"], ["D6", "inline-mirror"],
  ["D7", "absent"], ["D8", "inline-mirror"], ["D9", "inline-mirror"],
  ["D10", "inline-mirror"], ["D11", "inline-mirror"],
  ["E1", "exported"], ["E2", "exported"], ["E3", "exported"], ["E4", "inline-mirror"],
  ["E5", "inline-mirror"], ["E6", "inline-mirror"], ["E7", "inline-mirror"],
  ["E8", "inline-mirror"], ["E9", "inline-mirror"], ["E10", "inline-mirror"],
  ["E11", "inline-mirror"], ["E12", "inline-mirror"], ["E13", "unreachable"],
  ["E14", "absent"],
  ["F1", "inline-mirror"], ["F2", "exported"], ["F3", "exported"], ["F4", "exported"],
  ["F5", "exported"], ["F6", "exported"], ["F7", "exported"], ["F8", "inline-mirror"],
  ["F9", "inline-mirror"], ["F10", "inline-mirror"], ["F11", "absent"],
  ["F12", "exported"],
  ["G1", "inline-mirror"], ["G2", "inline-mirror"], ["G3", "inline-mirror"],
  ["G4", "inline-mirror"], ["G5", "inline-mirror"], ["G6", "inline-mirror"],
  ["G7", "inline-mirror"], ["G8", "inline-mirror"], ["G9", "inline-mirror"],
  ["G10", "inline-mirror"], ["G11", "inline-mirror"], ["G12", "inline-mirror"],
  ["G13", "exported"], ["G14", "inline-mirror"], ["G15", "exported"],
  ["G16", "inline-mirror"], ["G17", "exported"], ["G18", "exported"],
  ["G19", "inline-mirror"], ["G20", "inline-mirror"], ["G21", "exported"],
  ["G22", "inline-mirror"],
];

// ---------------------------------------------------------------------------
// Validation + CLI
// ---------------------------------------------------------------------------

const KNOWN_TAGS = new Set(["b", "i", "code", "blockquote", "a", "tg-spoiler"]);

/** Balance-check the HTML subset used by the renderers (no network). */
export function validateHtml(text: string): string[] {
  const errors: string[] = [];
  const tagRe = /<\/?([a-zA-Z-]+)(?:\s+[^>]*)?>/g;
  const stack: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(text)) !== null) {
    const raw = match[0];
    const name = (match[1] ?? "").toLowerCase();
    if (!KNOWN_TAGS.has(name)) {
      errors.push(`unknown HTML tag <${name}>`);
      continue;
    }
    const closing = raw.startsWith("</");
    if (closing) {
      const top = stack.pop();
      if (top !== name) errors.push(`mismatched </${name}> (open: ${top ?? "none"})`);
    } else {
      stack.push(name);
    }
  }
  if (stack.length > 0) errors.push(`unclosed ${stack.map((t) => `<${t}>`).join(", ")}`);
  // Raw angle brackets outside tags would be parsed by Telegram as tags.
  const stripped = text.replace(tagRe, "");
  if (stripped.includes("<") || stripped.includes(">")) {
    errors.push("raw '<' or '>' outside a tag (must be escaped)");
  }
  return errors;
}

function callbackBytes(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

function validateState(state: PreviewState): string[] {
  const errors: string[] = [];
  if (state.text.length > 0) {
    if (state.text.length > 4096) {
      errors.push(`text length ${state.text.length} > 4096`);
    }
    if (state.parseMode !== null && state.parseMode !== "HTML") {
      errors.push(`unknown parse mode: ${String(state.parseMode)}`);
    }
    if (state.parseMode === "HTML") {
      errors.push(...validateHtml(state.text));
    }
  }
  for (const [rowIndex, row] of state.buttons.entries()) {
    if (row.length === 0) errors.push(`button row ${rowIndex + 1} is empty`);
    for (const button of row) {
      if (!button.text || button.text.length === 0) errors.push(`empty button label in row ${rowIndex + 1}`);
      if (button.callbackData != null) {
        const bytes = callbackBytes(button.callbackData);
        if (bytes < 1 || bytes > 64) errors.push(`callback_data '${button.callbackData}' is ${bytes} bytes (must be 1..64)`);
        if (!button.callbackData.includes("mock_ux")) {
          errors.push(`callback_data '${button.callbackData}' is not an inert mock_ux payload`);
        }
      } else if (!button.copyText) {
        errors.push(`button '${button.text}' has neither callback_data nor copy_text`);
      }
    }
  }
  return errors;
}

/** Coverage: registry must match the embedded catalog index exactly. */
export function coverageErrors(states: readonly PreviewState[]): string[] {
  const errors: string[] = [];
  const seen = new Map<string, PreviewState>();
  for (const state of states) {
    if (seen.has(state.id)) errors.push(`duplicate state id: ${state.id}`);
    seen.set(state.id, state);
  }
  const expected = new Map<string, Origin>();
  for (const [id, origin] of CATALOG_STATE_INDEX) {
    if (expected.has(id)) errors.push(`duplicate catalog id: ${id}`);
    expected.set(id, origin);
  }
  for (const [id, origin] of expected) {
    const state = seen.get(id);
    if (!state) {
      errors.push(`catalog state missing from registry: ${id}`);
      continue;
    }
    if (state.origin !== origin) {
      errors.push(`origin mismatch for ${id}: catalog=${origin} registry=${state.origin}`);
    }
  }
  for (const id of seen.keys()) {
    if (!expected.has(id)) errors.push(`registry state not in catalog index: ${id}`);
  }
  if (states.length !== CATALOG_STATE_INDEX.length) {
    errors.push(`registry=${states.length} catalog=${CATALOG_STATE_INDEX.length}`);
  }
  return errors;
}

function originLabel(origin: Origin): string {
  switch (origin) {
    case "exported":
      return "[exported renderer]";
    case "inline-mirror":
      return "[inline-mirror]";
    case "unreachable":
      return "[unreachable]";
    case "dead":
      return "[dead]";
    case "absent":
      return "[absent]";
  }
}

function formatButtonGrid(buttons: readonly (readonly CardButton[])[]): string {
  if (buttons.length === 0) return "(no inline keyboard)";
  return buttons
    .map((row, index) => {
      const labels = row
        .map((button) => {
          if (button.callbackData != null) {
            return `[ ${button.text} ] → ${button.callbackData}`;
          }
          if (button.copyText) {
            return `[ ${button.text} ] → copy_text: ${button.copyText.text}`;
          }
          return `[ ${button.text} ]`;
        })
        .join(" ");
      return `Row ${index + 1}: ${labels}`;
    })
    .join("\n");
}

function isSendable(state: PreviewState): boolean {
  return state.text.length > 0 && (state.origin === "exported" || state.origin === "inline-mirror");
}

function isCardState(state: PreviewState): boolean {
  return (
    state.category === "B" ||
    state.id === "A14" ||
    state.id === "C12" ||
    state.id === "E2" ||
    state.id === "E3"
  );
}

interface CliArgs {
  readonly dryRun: boolean;
  readonly help: boolean;
  readonly chatId: string | null;
  readonly only: readonly string[];
  readonly errors: readonly string[];
}

function parseArgs(argv: readonly string[]): CliArgs {
  let dryRun = false;
  let help = false;
  let chatId: string | null = null;
  let only: string[] = [];
  const errors: string[] = [];
  for (const arg of argv) {
    if (arg === "--dry-run") dryRun = true;
    else if (arg === "--help" || arg === "-h") help = true;
    else if (arg.startsWith("--only=")) {
      only = arg.slice("--only=".length).split(",").map((v) => v.trim()).filter(Boolean);
    } else if (arg.startsWith("--")) {
      errors.push(`unknown flag: ${arg}`);
    } else if (chatId == null) {
      chatId = arg;
    } else {
      errors.push(`unexpected argument: ${arg}`);
    }
  }
  return { dryRun, help, chatId, only, errors };
}

function selectStates(only: readonly string[]): PreviewState[] {
  if (only.length === 0) return [...STATES];
  const chosen = new Set<string>();
  const categories = new Set<Category>();
  const ids = new Set(STATES.map((s) => s.id));
  for (const token of only) {
    if (/^[A-Ga-g]$/.test(token)) {
      categories.add(token.toUpperCase() as Category);
    } else if (ids.has(token.toUpperCase())) {
      chosen.add(token.toUpperCase());
    } else {
      throw new Error(`unknown --only selector: ${token} (expected A–G or a state id like B1)`);
    }
  }
  return STATES.filter((s) => categories.has(s.category) || chosen.has(s.id));
}

function printHelp(): void {
  console.log(`preview-social-pyth-cards.ts — offline catalog preview/validator

Usage:
  bun run scripts/preview-social-pyth-cards.ts --dry-run
  bun run scripts/preview-social-pyth-cards.ts --dry-run --only=B,E,F
  bun run scripts/preview-social-pyth-cards.ts --dry-run --only=B1,C7
  bun run scripts/preview-social-pyth-cards.ts <chat_id>
  PREVIEW_CHAT_ID=<chat_id> bun run scripts/preview-social-pyth-cards.ts

Flags:
  --dry-run        Validate + print every state. Zero network calls.
  --only=<sel>     Comma-separated categories (A–G) and/or state ids (B1,C7).
  --help, -h       Show this help.

Env:
  PREVIEW_CHAT_ID      Target chat for live preview (or pass <chat_id>).
  TELEGRAM_BOT_TOKEN   Live token (fallback: TG_BOT_TOKEN). Never printed.
`);
}

function reportState(state: PreviewState): string[] {
  const errors = validateState(state);
  const lines: string[] = [];
  lines.push(
    `${state.id}  ${originLabel(state.origin)}  [${state.category}] ${state.name}`,
  );
  lines.push(`    surface: ${state.surface}`);
  lines.push(`    parse_mode: ${state.parseMode ?? "none (plain text)"}`);
  if (state.text.length === 0) {
    lines.push("    text: (metadata-only; no message render)");
  } else {
    lines.push(
      `    chars: ${state.text.length}  utf8-bytes: ${Buffer.byteLength(state.text, "utf8")}`,
    );
  }
  if (state.buttons.length > 0 || state.text.length > 0) {
    lines.push(`    buttons: ${state.buttons.length} row(s)`);
    lines.push(
      formatButtonGrid(state.buttons)
        .split("\n")
        .map((line) => `      ${line}`)
        .join("\n"),
    );
    if (state.parseMode === "HTML" && state.text.length > 0) {
      const tagCount = (state.text.match(/<\/?[a-zA-Z-]+(?:\s+[^>]*)?>/g) ?? []).length;
      const htmlErrors = validateHtml(state.text);
      lines.push(
        `      html-tags: ${htmlErrors.length === 0 ? "balanced" : "IMBALANCED"} (${tagCount} tag(s))`,
      );
    }
    for (const row of state.buttons) {
      for (const button of row) {
        if (button.callbackData != null) {
          lines.push(
            `      callback_data: ${button.callbackData} = ${callbackBytes(button.callbackData)}B`,
          );
        } else if (button.copyText) {
          lines.push(
            `      copy_text: ${button.copyText.text} = ${Buffer.byteLength(button.copyText.text, "utf8")}B`,
          );
        }
      }
    }
  }
  lines.push(`    validation: ${errors.length === 0 ? "PASS" : "FAIL"}`);
  errors.forEach((error) => lines.push(`      ✗ ${error}`));
  return lines;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function toInlineKeyboard(
  buttons: readonly (readonly CardButton[])[],
): InlineKeyboardMarkup | undefined {
  if (buttons.length === 0) return undefined;
  const inline_keyboard: InlineKeyboardButton[][] = buttons.map((row) =>
    row.map((button): InlineKeyboardButton => {
      if (button.copyText) {
        return { text: button.text, copy_text: { text: button.copyText.text } };
      }
      return { text: button.text, callback_data: button.callbackData ?? "" };
    }),
  );
  return { inline_keyboard };
}

async function runLive(states: readonly PreviewState[], chatId: string): Promise<number> {
  const token = process.env.TELEGRAM_BOT_TOKEN ?? process.env.TG_BOT_TOKEN;
  if (!token) {
    console.error(
      "Live preview requires TELEGRAM_BOT_TOKEN (or TG_BOT_TOKEN). Refusing to send.",
    );
    return 2;
  }
  // Validate everything BEFORE any send; assertions never mutate payloads.
  const failures = states.flatMap((state) =>
    validateState(state).map((error) => `${state.id}: ${error}`),
  );
  if (failures.length > 0) {
    console.error("Refusing to send: validation failed.");
    failures.forEach((failure) => console.error(`  ✗ ${failure}`));
    return 1;
  }
  const sendable = states.filter(isSendable);
  if (sendable.length === 0) {
    console.log("No sendable states selected.");
    return 0;
  }
  const api = new Api(token);
  let first = true;
  let sentCount = 0;
  let lastCategory: Category | null = null;
  for (const state of sendable) {
    if (lastCategory !== state.category) {
      lastCategory = state.category;
      const header = `━━━ [${state.category}] ${CATEGORY_TITLES[state.category].toUpperCase()} ━━━`;
      if (!first) await sleep(450);
      first = false;
      await api.sendMessage(chatId, header);
      sentCount += 1;
    }
    if (state.id === "B9") {
      console.log("Skip live send for B9 (renderer-only; no producer).");
      continue;
    }
    await sleep(450);
    await api.sendMessage(chatId, `[${state.id} — ${state.name}]`);
    sentCount += 1;
    await sleep(450);
    const keyboard = toInlineKeyboard(state.buttons);
    const payload: Parameters<Api["sendMessage"]>[2] = {
      ...(state.parseMode ? { parse_mode: state.parseMode } : {}),
      ...(keyboard ? { reply_markup: keyboard } : {}),
      ...(isCardState(state) ? { link_preview_options: { is_disabled: true } } : {}),
    };
    await api.sendMessage(chatId, state.text, payload);
    sentCount += 1;
  }
  console.log(`Sent ${sentCount} messages to the preview chat.`);
  return 0;
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return 0;
  }
  if (args.errors.length > 0) {
    args.errors.forEach((error) => console.error(`error: ${error}`));
    console.error("Run with --help for usage.");
    return 2;
  }

  let selected: PreviewState[];
  try {
    selected = selectStates(args.only);
  } catch (error) {
    console.error(`error: ${(error as Error).message}`);
    return 2;
  }

  // Coverage is global (not affected by --only): the registry must equal the catalog.
  const coverage = coverageErrors([...STATES]);
  const previewable = STATES.filter((s) => s.text.length > 0);
  const metadataOnly = STATES.filter((s) => s.text.length === 0);

  const dry = args.dryRun || (args.chatId == null && !process.env.PREVIEW_CHAT_ID);

  if (dry) {
    console.log("=== Social pm-AMM & Pyth UX catalog — dry run (zero network) ===");
    console.log(`catalog states: ${STATES.length}, previewable: ${previewable.length}, metadata-only: ${metadataOnly.length}`);
    for (const category of ["A", "B", "C", "D", "E", "F", "G"] as Category[]) {
      const inCat = STATES.filter((s) => s.category === category);
      const previewInCat = inCat.filter((s) => s.text.length > 0).length;
      console.log(
        `  [${category}] ${CATEGORY_TITLES[category]} — ${inCat.length} state(s), ${previewInCat} previewable`,
      );
    }
    if (coverage.length > 0) {
      console.log("COVERAGE: FAIL");
      coverage.forEach((error) => console.log(`  ✗ ${error}`));
    } else {
      console.log(`COVERAGE: PASS (registry == catalog index, ${CATALOG_STATE_INDEX.length} ids)`);
    }

    let failures = 0;
    console.log(`\n--- ${selected.length} selected state(s) ---`);
    for (const state of selected) {
      const errors = validateState(state);
      failures += errors.length;
      reportState(state).forEach((line) => console.log(line));
    }

    const totalFailures = failures + coverage.length;
    console.log("\n=== summary ===");
    console.log(
      `states checked: ${selected.length}, validation failures: ${failures}, coverage failures: ${coverage.length}`,
    );
    if (totalFailures !== 0) {
      console.log("RESULT: FAIL");
      return 1;
    }
    console.log("RESULT: PASS");
    return 0;
  }

  // Live path (human-only).
  if (!args.dryRun) {
    const chatId = args.chatId ?? process.env.PREVIEW_CHAT_ID ?? null;
    if (!chatId) {
      console.error("Live preview requires a chat id (argument or PREVIEW_CHAT_ID).");
      return 2;
    }
    if (coverage.length > 0) {
      console.error("Refusing to send: coverage check failed.");
      coverage.forEach((error) => console.error(`  ✗ ${error}`));
      return 1;
    }
    return runLive(selected, chatId);
  }

  return 0;
}

if (import.meta.main) {
  const code = await main();
  process.exit(code);
}
