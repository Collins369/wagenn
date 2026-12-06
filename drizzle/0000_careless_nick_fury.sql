CREATE TYPE "public"."default_asset" AS ENUM('USDC', 'SOL');--> statement-breakpoint
CREATE TYPE "public"."fee_bucket" AS ENUM('LP_PRO_RATA', 'CREATOR', 'GROUP_ADMIN', 'WAGENN');--> statement-breakpoint
CREATE TYPE "public"."join_tier" AS ENUM('ORIGIN', 'CO_HOST', 'MIRROR');--> statement-breakpoint
CREATE TYPE "public"."market_status" AS ENUM('FUNDING', 'THIN', 'LIVE', 'LOCKED', 'RESOLVED', 'REFUNDED');--> statement-breakpoint
CREATE TYPE "public"."market_type" AS ENUM('PRICE_PYTH', 'SOCIAL');--> statement-breakpoint
CREATE TYPE "public"."platform" AS ENUM('TELEGRAM', 'DISCORD');--> statement-breakpoint
CREATE TYPE "public"."price_operator" AS ENUM('ABOVE', 'BELOW');--> statement-breakpoint
CREATE TYPE "public"."trade_action" AS ENUM('COMMIT_YES', 'COMMIT_NO', 'BUY_YES', 'BUY_NO', 'SELL_YES', 'SELL_NO');--> statement-breakpoint
CREATE TYPE "public"."winning_side" AS ENUM('YES', 'NO');--> statement-breakpoint
CREATE TABLE "fee_ledger" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"trade_id" uuid NOT NULL,
	"market_pda" text NOT NULL,
	"bucket" "fee_bucket" NOT NULL,
	"beneficiary_wallet" text NOT NULL,
	"amount_usdc_e6" bigint NOT NULL,
	"settled" boolean DEFAULT false NOT NULL,
	"payout_tx_sig" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "group_syndications" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"market_pda" text NOT NULL,
	"platform" "platform" NOT NULL,
	"chat_id" text NOT NULL,
	"chat_title" text,
	"admin_user_id" uuid,
	"admin_wallet" text,
	"join_tier" "join_tier" DEFAULT 'MIRROR' NOT NULL,
	"admin_fee_unlocked" boolean DEFAULT false NOT NULL,
	"lp_deposited_usdc_e6" bigint DEFAULT 0 NOT NULL,
	"volume_usdc_e6" bigint DEFAULT 0 NOT NULL,
	"card_message_id" text,
	"card_created_at" timestamp with time zone,
	"last_rendered_bps" integer,
	"last_edited_at" timestamp with time zone,
	"last_activity_at" timestamp with time zone DEFAULT now() NOT NULL,
	"is_dirty" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "lp_positions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"market_pda" text NOT NULL,
	"user_id" uuid NOT NULL,
	"source_chat_id" text,
	"lp_shares_raw" bigint DEFAULT 0 NOT NULL,
	"usdc_contributed_e6" bigint DEFAULT 0 NOT NULL,
	"fee_rebate_accrued_e6" bigint DEFAULT 0 NOT NULL,
	"withdrawn" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "markets" (
	"market_pda" text PRIMARY KEY NOT NULL,
	"short_code" text NOT NULL,
	"canonical_hash" text,
	"market_type" "market_type" NOT NULL,
	"question" text NOT NULL,
	"pyth_feed_id" text,
	"price_operator" "price_operator",
	"strike_price_e6" bigint,
	"expiry_ts" bigint NOT NULL,
	"resolver_wallet" text,
	"resolver_handle" text,
	"resolution_proof_url" text,
	"winning_side" "winning_side",
	"creator_user_id" uuid,
	"status" "market_status" DEFAULT 'FUNDING' NOT NULL,
	"target_usdc_e6" bigint DEFAULT 0 NOT NULL,
	"pool_usdc_e6" bigint DEFAULT 0 NOT NULL,
	"yes_price_bps" integer DEFAULT 5000 NOT NULL,
	"volume_usdc_e6" bigint DEFAULT 0 NOT NULL,
	"unique_traders" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "markets_short_code_unique" UNIQUE("short_code"),
	CONSTRAINT "markets_canonical_hash_unique" UNIQUE("canonical_hash")
);
--> statement-breakpoint
CREATE TABLE "trades" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"pm_amm_tx_sig" text NOT NULL,
	"jupiter_tx_sig" text,
	"market_pda" text NOT NULL,
	"user_id" uuid NOT NULL,
	"source_platform" "platform" NOT NULL,
	"source_chat_id" text,
	"action" "trade_action" NOT NULL,
	"input_asset" "default_asset" NOT NULL,
	"input_amount_raw" bigint NOT NULL,
	"usdc_amount_e6" bigint NOT NULL,
	"shares_delta_raw" bigint NOT NULL,
	"exec_price_bps" integer NOT NULL,
	"creator_fee_usdc_e6" bigint DEFAULT 0 NOT NULL,
	"ata_rent_reimb_usdc_e6" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "trades_pm_amm_tx_sig_unique" UNIQUE("pm_amm_tx_sig")
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tg_id" bigint,
	"discord_id" bigint,
	"wallet_pubkey" text,
	"username" text,
	"enc_secret_key_b64" text,
	"enc_iv_b64" text,
	"enc_auth_tag_b64" text,
	"max_tx_usdc_e6" bigint DEFAULT 25000000 NOT NULL,
	"default_asset" "default_asset" DEFAULT 'USDC' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_tg_id_unique" UNIQUE("tg_id"),
	CONSTRAINT "users_discord_id_unique" UNIQUE("discord_id"),
	CONSTRAINT "users_wallet_pubkey_unique" UNIQUE("wallet_pubkey")
);
--> statement-breakpoint
ALTER TABLE "fee_ledger" ADD CONSTRAINT "fee_ledger_trade_id_trades_id_fk" FOREIGN KEY ("trade_id") REFERENCES "public"."trades"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fee_ledger" ADD CONSTRAINT "fee_ledger_market_pda_markets_market_pda_fk" FOREIGN KEY ("market_pda") REFERENCES "public"."markets"("market_pda") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "group_syndications" ADD CONSTRAINT "group_syndications_market_pda_markets_market_pda_fk" FOREIGN KEY ("market_pda") REFERENCES "public"."markets"("market_pda") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "group_syndications" ADD CONSTRAINT "group_syndications_admin_user_id_users_id_fk" FOREIGN KEY ("admin_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lp_positions" ADD CONSTRAINT "lp_positions_market_pda_markets_market_pda_fk" FOREIGN KEY ("market_pda") REFERENCES "public"."markets"("market_pda") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lp_positions" ADD CONSTRAINT "lp_positions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "markets" ADD CONSTRAINT "markets_creator_user_id_users_id_fk" FOREIGN KEY ("creator_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trades" ADD CONSTRAINT "trades_market_pda_markets_market_pda_fk" FOREIGN KEY ("market_pda") REFERENCES "public"."markets"("market_pda") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trades" ADD CONSTRAINT "trades_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "fee_ledger_settled_beneficiary_idx" ON "fee_ledger" USING btree ("settled","beneficiary_wallet");--> statement-breakpoint
CREATE INDEX "fee_ledger_trade_idx" ON "fee_ledger" USING btree ("trade_id");--> statement-breakpoint
CREATE INDEX "fee_ledger_market_idx" ON "fee_ledger" USING btree ("market_pda");--> statement-breakpoint
CREATE UNIQUE INDEX "group_syndications_market_platform_chat_unique" ON "group_syndications" USING btree ("market_pda","platform","chat_id");--> statement-breakpoint
CREATE INDEX "group_syndications_dirty_activity_idx" ON "group_syndications" USING btree ("is_dirty","last_activity_at");--> statement-breakpoint
CREATE INDEX "group_syndications_platform_chat_idx" ON "group_syndications" USING btree ("platform","chat_id");--> statement-breakpoint
CREATE INDEX "lp_positions_market_user_idx" ON "lp_positions" USING btree ("market_pda","user_id");--> statement-breakpoint
CREATE INDEX "markets_status_expiry_idx" ON "markets" USING btree ("status","expiry_ts");--> statement-breakpoint
CREATE INDEX "markets_creator_user_idx" ON "markets" USING btree ("creator_user_id");--> statement-breakpoint
CREATE INDEX "trades_market_created_idx" ON "trades" USING btree ("market_pda","created_at");--> statement-breakpoint
CREATE INDEX "trades_user_created_idx" ON "trades" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "trades_source_chat_idx" ON "trades" USING btree ("source_chat_id");