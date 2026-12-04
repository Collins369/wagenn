/**
 * Wagenn Postgres schema — 6 tables (Blueprint Section 6.2).
 *
 * Money is ALWAYS integer minor units:
 *   - `*_e6`  micro-USDC (6 decimals)
 *   - `*_e9`  lamports (9 decimals)
 *   - raw share units / basis points (`bps`, 0..10000)
 *
 * ZERO floating-point columns are permitted (`real`, `doublePrecision`,
 * `numeric` are deliberately absent).
 */
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  index,
  integer,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

// ---------------------------------------------------------------------------
// Enums
// ---------------------------------------------------------------------------

export const defaultAssetEnum = pgEnum("default_asset", ["USDC", "SOL"]);

export const marketTypeEnum = pgEnum("market_type", ["PRICE_PYTH", "SOCIAL"]);

export const priceOperatorEnum = pgEnum("price_operator", ["ABOVE", "BELOW"]);

export const winningSideEnum = pgEnum("winning_side", ["YES", "NO"]);

export const marketStatusEnum = pgEnum("market_status", [
  "FUNDING",
  "THIN",
  "LIVE",
  "LOCKED",
  "RESOLVED",
  "REFUNDED",
]);

export const platformEnum = pgEnum("platform", ["TELEGRAM", "DISCORD"]);

export const joinTierEnum = pgEnum("join_tier", ["ORIGIN", "CO_HOST", "MIRROR"]);

export const tradeActionEnum = pgEnum("trade_action", [
  "COMMIT_YES",
  "COMMIT_NO",
  "BUY_YES",
  "BUY_NO",
  "SELL_YES",
  "SELL_NO",
]);

export const feeBucketEnum = pgEnum("fee_bucket", [
  "LP_PRO_RATA",
  "CREATOR",
  "GROUP_ADMIN",
  "WAGENN",
]);

// ---------------------------------------------------------------------------
// 1. users — unified TG + Discord identity and encrypted DM wallet custody.
// ---------------------------------------------------------------------------

export const users = pgTable("users", {
  id: uuid("id").primaryKey().defaultRandom(),
  tgId: bigint("tg_id", { mode: "bigint" }).unique(),
  discordId: bigint("discord_id", { mode: "bigint" }).unique(),
  walletPubkey: text("wallet_pubkey").unique(),
  username: text("username"),
  encSecretKeyB64: text("enc_secret_key_b64"),
  encIvB64: text("enc_iv_b64"),
  encAuthTagB64: text("enc_auth_tag_b64"),
  maxTxUsdcE6: bigint("max_tx_usdc_e6", { mode: "bigint" })
    .notNull()
    .default(sql`25000000`),
  defaultAsset: defaultAssetEnum("default_asset").notNull().default("USDC"),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

// ---------------------------------------------------------------------------
// 2. markets — canonical registry + live cached state per on-chain pool.
// ---------------------------------------------------------------------------

export const markets = pgTable(
  "markets",
  {
    marketPda: text("market_pda").primaryKey(),
    shortCode: text("short_code").notNull().unique(),
    canonicalHash: text("canonical_hash").unique(),
    marketType: marketTypeEnum("market_type").notNull(),
    question: text("question").notNull(),
    pythFeedId: text("pyth_feed_id"),
    priceOperator: priceOperatorEnum("price_operator"),
    strikePriceE6: bigint("strike_price_e6", { mode: "bigint" }),
    expiryTs: bigint("expiry_ts", { mode: "bigint" }).notNull(),
    resolverWallet: text("resolver_wallet"),
    resolverHandle: text("resolver_handle"),
    resolutionProofUrl: text("resolution_proof_url"),
    winningSide: winningSideEnum("winning_side"),
    creatorUserId: uuid("creator_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    status: marketStatusEnum("status").notNull().default("FUNDING"),
    targetUsdcE6: bigint("target_usdc_e6", { mode: "bigint" })
      .notNull()
      .default(sql`0`),
    poolUsdcE6: bigint("pool_usdc_e6", { mode: "bigint" })
      .notNull()
      .default(sql`0`),
    yesPriceBps: integer("yes_price_bps").notNull().default(5_000),
    volumeUsdcE6: bigint("volume_usdc_e6", { mode: "bigint" })
      .notNull()
      .default(sql`0`),
    uniqueTraders: integer("unique_traders").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("markets_status_expiry_idx").on(table.status, table.expiryTs),
    index("markets_creator_user_idx").on(table.creatorUserId),
  ],
);

// ---------------------------------------------------------------------------
// 3. group_syndications — every TG group / Discord server hosting a market.
// ---------------------------------------------------------------------------

export const groupSyndications = pgTable(
  "group_syndications",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    marketPda: text("market_pda")
      .notNull()
      .references(() => markets.marketPda, { onDelete: "cascade" }),
    platform: platformEnum("platform").notNull(),
    chatId: text("chat_id").notNull(),
    chatTitle: text("chat_title"),
    adminUserId: uuid("admin_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    adminWallet: text("admin_wallet"),
    joinTier: joinTierEnum("join_tier").notNull().default("MIRROR"),
    adminFeeUnlocked: boolean("admin_fee_unlocked").notNull().default(false),
    lpDepositedUsdcE6: bigint("lp_deposited_usdc_e6", { mode: "bigint" })
      .notNull()
      .default(sql`0`),
    volumeUsdcE6: bigint("volume_usdc_e6", { mode: "bigint" })
      .notNull()
      .default(sql`0`),
    cardMessageId: text("card_message_id"),
    cardCreatedAt: timestamp("card_created_at", { withTimezone: true }),
    lastRenderedBps: integer("last_rendered_bps"),
    lastEditedAt: timestamp("last_edited_at", { withTimezone: true }),
    lastActivityAt: timestamp("last_activity_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    isDirty: boolean("is_dirty").notNull().default(false),
  },
  (table) => [
    uniqueIndex("group_syndications_market_platform_chat_unique").on(
      table.marketPda,
      table.platform,
      table.chatId,
    ),
    index("group_syndications_dirty_activity_idx").on(
      table.isDirty,
      table.lastActivityAt,
    ),
    index("group_syndications_platform_chat_idx").on(
      table.platform,
      table.chatId,
    ),
  ],
);

// ---------------------------------------------------------------------------
// 4. lp_positions — Commitment Vault seeders / Co-Host LP contributors.
// ---------------------------------------------------------------------------

export const lpPositions = pgTable(
  "lp_positions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    marketPda: text("market_pda")
      .notNull()
      .references(() => markets.marketPda, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    sourceChatId: text("source_chat_id"),
    lpSharesRaw: bigint("lp_shares_raw", { mode: "bigint" })
      .notNull()
      .default(sql`0`),
    usdcContributedE6: bigint("usdc_contributed_e6", { mode: "bigint" })
      .notNull()
      .default(sql`0`),
    feeRebateAccruedE6: bigint("fee_rebate_accrued_e6", { mode: "bigint" })
      .notNull()
      .default(sql`0`),
    withdrawn: boolean("withdrawn").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("lp_positions_market_user_idx").on(table.marketPda, table.userId),
  ],
);

// ---------------------------------------------------------------------------
// 5. trades — immutable audit log (P&L, receipts, attribution, metrics).
// ---------------------------------------------------------------------------

export const trades = pgTable(
  "trades",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    pmAmmTxSig: text("pm_amm_tx_sig").notNull().unique(),
    jupiterTxSig: text("jupiter_tx_sig"),
    marketPda: text("market_pda")
      .notNull()
      .references(() => markets.marketPda, { onDelete: "restrict" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    sourcePlatform: platformEnum("source_platform").notNull(),
    sourceChatId: text("source_chat_id"),
    action: tradeActionEnum("action").notNull(),
    inputAsset: defaultAssetEnum("input_asset").notNull(),
    inputAmountRaw: bigint("input_amount_raw", { mode: "bigint" }).notNull(),
    usdcAmountE6: bigint("usdc_amount_e6", { mode: "bigint" }).notNull(),
    sharesDeltaRaw: bigint("shares_delta_raw", { mode: "bigint" }).notNull(),
    execPriceBps: integer("exec_price_bps").notNull(),
    creatorFeeUsdcE6: bigint("creator_fee_usdc_e6", { mode: "bigint" })
      .notNull()
      .default(sql`0`),
    ataRentReimbUsdcE6: bigint("ata_rent_reimb_usdc_e6", { mode: "bigint" })
      .notNull()
      .default(sql`0`),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("trades_market_created_idx").on(table.marketPda, table.createdAt),
    index("trades_user_created_idx").on(table.userId, table.createdAt),
    index("trades_source_chat_idx").on(table.sourceChatId),
  ],
);

// ---------------------------------------------------------------------------
// 6. fee_ledger — exact integer accounting of the 1% creator-fee waterfall.
// ---------------------------------------------------------------------------

export const feeLedger = pgTable(
  "fee_ledger",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tradeId: uuid("trade_id")
      .notNull()
      .references(() => trades.id, { onDelete: "restrict" }),
    marketPda: text("market_pda")
      .notNull()
      .references(() => markets.marketPda, { onDelete: "restrict" }),
    bucket: feeBucketEnum("bucket").notNull(),
    beneficiaryWallet: text("beneficiary_wallet").notNull(),
    amountUsdcE6: bigint("amount_usdc_e6", { mode: "bigint" }).notNull(),
    settled: boolean("settled").notNull().default(false),
    payoutTxSig: text("payout_tx_sig"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("fee_ledger_settled_beneficiary_idx").on(
      table.settled,
      table.beneficiaryWallet,
    ),
    index("fee_ledger_trade_idx").on(table.tradeId),
    index("fee_ledger_market_idx").on(table.marketPda),
  ],
);

// ---------------------------------------------------------------------------
// Inferred TypeScript types
// ---------------------------------------------------------------------------

export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;

export type Market = typeof markets.$inferSelect;
export type NewMarket = typeof markets.$inferInsert;

export type GroupSyndication = typeof groupSyndications.$inferSelect;
export type NewGroupSyndication = typeof groupSyndications.$inferInsert;

export type LpPosition = typeof lpPositions.$inferSelect;
export type NewLpPosition = typeof lpPositions.$inferInsert;

export type Trade = typeof trades.$inferSelect;
export type NewTrade = typeof trades.$inferInsert;

export type FeeLedgerEntry = typeof feeLedger.$inferSelect;
export type NewFeeLedgerEntry = typeof feeLedger.$inferInsert;
