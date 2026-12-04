# WAGENN — Master Task Tracker & Exit Gates (v2.2 — Mainnet-First)

**Canonical Spec:** `docs/wagenn_blueprint.md` (v2.2 — Mainnet-First, Locked)  
**Single Source of Truth:** `docs/wagenn_blueprint.md` + `docs/TASK.md` (no separate `AGENTS.md`)  
**Orchestrator:** Neon (plans, delegates, reviews against spec, enforces exit gates, maintains `docs/TASK.md`)  
**Sub-Agents:** `arch-worker` (read-only research/architecture) · `build-worker` (implementation/scaffolding) · `test-worker` (independent verification/QA)  
**Sprint Window:** **4 Days — Fri Dec 4 to Tue Dec 8, 2026 (4:00 PM ET)** (Mainnet-First; zero devnet work)  
**Mainnet Program:** PREDICT Dynamic pm-AMM (`GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y`) · **Mainnet USDC:** `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`

---

## 1. Non-Negotiable Engineering Guardrails (Mandatory for All Sub-Agents)

Distilled from **Section 7** of `docs/wagenn_blueprint.md` (Core + Mainnet-First Safety Guardrails). Any violation blocks gate passage.

### Core Architecture, Custody & Economics Guardrails
1. **Verify `@pm-amm/sdk` First — Never Guess Instructions:** Inspect `https://predict-pm-amm.dev/llms.txt`, `https://predict-pm-amm.dev/hackathon.md` (strictly for instruction signatures and account PDAs—never devnet faucets), and installed `node_modules/@pm-amm/sdk` `.d.ts` definitions before writing any Solana instruction builder.
2. **Never Execute Blindly on Stale Card Prices:** Every wager MUST quote live `poolCache` / on-chain reserves and enforce explicit `minOut` slippage bounds. Require private ephemeral user confirmation whenever drift `> 2¢` (`200 bps`), impact `> 10%`, or first-time ATA setup is required.
3. **Zero Chat Clutter (Ephemeral First):**
   - **Telegram:** Bot API 10.3 `ephemeral_message_parameters` (`{ receiver_user_id, callback_query_id }`) within the 15s callback window + ALWAYS call `deleteEphemeralMessage` on confirm/cancel; register `/wallet`, `/portfolio`, `/claim` with `is_ephemeral: true`.
   - **Discord:** ALWAYS `deferReply({ flags: MessageFlags.Ephemeral })` within 3s + call `deleteReply()` on confirm/cancel.
   - Never post wallet setup prompts, private balance checks, or individual confirm dialogs publicly into group chats.
4. **Rate-Limit Discipline:** Never edit TG/Discord market cards directly inside a trade handler. Mark `group_syndications.is_dirty = true` and let `cardBroadcaster.ts` flush on `5s Hot / 20s Warm / 60s Idle` (+ Discord Error `30046` guard; never auto-edit published Announcement channels / Error `20022`).
5. **Strict Integer Money Math:** Use `bigint` minor units (`usdc_e6`, `lamports_e9`, raw share units) and integer `bps` (`0..10000`) everywhere—**never floating-point columns or float money math**. Enforce `lp + creator + admin + wagenn === creatorFeeUsdcE6` on every trade.
6. **Relayer Anti-Drain & Dynamic Rent Rules:**
   - NEVER hardcode Solana account rent—ALWAYS call `connection.getMinimumBalanceForRentExemption(165)` dynamically (SIMD-0437).
   - Enforce **`$1.00 USDC`** (`1_000_000n`) or **`0.01 SOL`** (`10_000_000n` lamports) minimum wager floor.
   - Charge atomic dynamic USDC rent reimbursement (`max($0.15, live_rent_usd * 1.25)`) ONLY when a USDC-only user creates a new outcome ATA; append atomic SPL `CloseAccount` rent reclaim back to the relayer on full exit/claim.
   - NEVER sponsor gas on `0%`-fee `YES ↔ NO` swaps and exclude them from admin volume attribution.
   - Enforce program whitelist (`GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y`, SPL Token / ATA, ComputeBudget, Jupiter V2), per-user velocity caps (`5 tx/min`, `40 tx/day`), and `0.25 SOL` relayer low-balance alert.
7. **Custody & Security Hygiene:**
   - Never log or commit decrypted keypairs, `WAGENN_MASTER_KEK_HEX`, `RELAYER_PRIVATE_KEY`, RPC API keys, or bot tokens. Zero-fill decrypted buffers immediately after signing (`buf.fill(0)`).
   - Enforce `user.maxTxUsdcE6` (default `$25.00 USDC` / `25_000_000n`) server-side before signing.
   - Set Wagenn's Fee-Router pubkey as on-chain `creator` on every `createMarket` call.
   - Always display resolver identity (`Auto: Pyth` vs `Admin: @handle`) and `Beta · Unaudited pm-AMM` on mainnet interfaces.

### Mainnet-First Safety Guardrails
8. **Startup Genesis Assertion:** On boot, verify `connection.getGenesisHash() === "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d"` (Solana Mainnet-Beta) and crash immediately on mismatch.
9. **Mandatory Dry-Run First:** Every new instruction path (`@pm-amm/sdk`, Jupiter, ATA creation, `CloseAccount`) MUST pass `connection.simulateTransaction()` against live mainnet state (`$0` cost) before live broadcast is enabled.
10. **Timestamp Sanity Guard:** Hard-reject any `createMarket` call where `expiryTs` looks like milliseconds or exceeds `Math.floor(Date.now() / 1000) + 30 * 86400` so pools can never be permanently locked.
11. **Dev Safety Caps (`DEV_SAFETY_CAPS=true`):** While developing on mainnet, enforce hard code caps of **`$2.00 USDC` / `0.03 SOL`** per wager and **`$10.00 USDC`** max vault/seed until explicitly disabled for public launch.
12. **Zero Blind Retry Loops:** Never auto-retry a signed mainnet transaction without an explicit idempotency/signature check.
13. **Single Private Test Market Reuse:** Reuse **ONE `$5` private test market** (self-resolved) for 90% of bot, Helius WS, Jupiter, and card-sync debugging instead of spawning throwaway markets.
14. **Dynamic Priority Fees & Rent From Day 1:** Wire Helius `getPriorityFeeEstimate` (`ComputeBudgetProgram`) and dynamic `connection.getMinimumBalanceForRentExemption(165)` (SIMD-0437) directly into Phase 1 transaction building.
15. **Sub-Agent Discipline:** Stay strictly inside `/home/xion/wagenn`. Respect write-ownership boundaries (zero overlapping writes). Never send any live Solana transaction in Phase 0 (**strictly `$0` mainnet spend**). Never edit `docs/wagenn_blueprint.md`, `docs/TASK.md`, or `docs/wagenn_build_memory.md` unless directed by Neon.

---

## 2. Compressed 4-Day Phase Queue (Fri Dec 4 – Tue Dec 8, 4:00 PM ET)

| Phase | Window | Scope (1-Line Summary) | Status |
|---|---|---|---|
| **Phase 0** | Day 1 AM (Fri Dec 4) | Mainnet-first infra, RPC/WS read-only grounding, `@pm-amm/sdk` + Jupiter/Pyth interface verification, Bun + Zod/`DEV_SAFETY_CAPS` + 6-table Drizzle Postgres push (`$0` spend) | `PASS` |
| **Phase 1** | Day 1 PM (Fri Dec 4) | Core mainnet Solana engine (`pmamm`, direct live Jupiter 0-bps, `poolCache`), DM wallet crypto, relayer/priority-fee/rent guardrails, `simulateTransaction()` gate & `bun run e2e:canary` (`$1–$2` micro-stake) | `PASS` |
| **Phase 2** | Day 2 (Sat Dec 5) | Telegram Bot API 10.3 ephemerals, DM wallet UX, Helius WS + 3-tier `cardBroadcaster`, Hono `/webhook/tg` & `/metrics` verified on the single `$5` private mainnet test market | `NEXT (QUEUED)` |
| **Phase 3** | Day 2 Night – Day 3 AM (Sat–Sun) | Pyth Hermes v2 auto-resolver + `discord.js` v14 cross-platform sync repricing TG & Discord cards in ≤5s on shared mainnet `market_pda` | `QUEUED` |
| **Phase 4** | Day 3 PM – Day 4 AM (Sun–Mon) | Lift `DEV_SAFETY_CAPS=false`, deploy to Railway Hobby (App Sleeping OFF), and run live mainnet traction push (5–6 syndicated markets + Solscan proofs on `/metrics`) | `QUEUED` |
| **Phase 5** | Day 4 (Mon Dec 7 – Tue Dec 8, 4 PM ET) | 90s launch video, public repo + technical write-up, and hackathon submission ≥3h before deadline | `QUEUED` |

---

## 3. Phase 0 — Mainnet Infra, RPCs & SDK Grounding (`PASS` · `$0` Mainnet Spend)

### 3.1 Phase 0 Scope Boundaries
- **In Scope:** Mainnet `@pm-amm/sdk`, live Jupiter 0-bps Swap API, Pyth Hermes v2, and Helius `getPriorityFeeEstimate` contract grounding; Bun + TypeScript project initialization; root infra (`package.json`, `tsconfig.json`, `drizzle.config.ts`, `Dockerfile`, `.env.example`, `.gitignore`); Zod mainnet config (`src/config.ts`) with `DEV_SAFETY_CAPS=true` default + `MAINNET_GENESIS_HASH` guard; complete 6-table Drizzle Postgres schema (`src/db/schema.ts`) & DB client (`src/db/index.ts`); minimal bootable `src/index.ts` & Section 6.1 folder skeleton; Railway Postgres `db:push`; strictly **read-only (`$0` spend)** mainnet connectivity, genesis-hash, program-account, and Helius WS verification harness.
- **Explicitly Out of Scope (Do NOT Build or Execute in Phase 0):** Zero live Solana transactions (`$0` spend), no funded wallets/keys required, no `src/wallet/*`, `src/core/*`, `src/bots/*`, `src/workers/*`, `src/web/*`, or `scripts/e2e-mainnet-canary.ts` business logic.

### 3.2 6-Table Postgres Schema Contract (`src/db/schema.ts`, Blueprint Section 6.2)
All monetary columns strictly use `bigint(..., { mode: "bigint" })` minor units (`usdc_e6`, `lamports_e9`, raw shares) and `integer` basis points (`bps` `0..10000`) — **ZERO floating-point columns**:
1. **`users`** — PK `id` (UUID); unique `tg_id`, `discord_id`, `wallet_pubkey`; `username`, `enc_secret_key_b64`, `enc_iv_b64`, `enc_auth_tag_b64`, `max_tx_usdc_e6` (default `25_000_000n`), `default_asset` (`USDC`|`SOL`), timestamps.
2. **`markets`** — PK `market_pda`; unique `short_code`, `canonical_hash` (nullable); `market_type` (`PRICE_PYTH`|`SOCIAL`), `question`, `pyth_feed_id`, `price_operator`, `strike_price_e6`, `expiry_ts`, `resolver_wallet`, `resolver_handle`, `resolution_proof_url`, `winning_side`, `creator_user_id` (FK → `users.id`), `status` (`FUNDING`|`THIN`|`LIVE`|`LOCKED`|`RESOLVED`|`REFUNDED`), `target_usdc_e6`, `pool_usdc_e6`, `yes_price_bps`, `volume_usdc_e6`, `unique_traders`, timestamps.
3. **`group_syndications`** — PK `id` (UUID); unique `(market_pda, platform, chat_id)`; `market_pda` (FK), `platform` (`TELEGRAM`|`DISCORD`), `chat_id`, `chat_title`, `admin_user_id` (FK nullable), `admin_wallet`, `join_tier` (`ORIGIN`|`CO_HOST`|`MIRROR`), `admin_fee_unlocked`, `lp_deposited_usdc_e6`, `volume_usdc_e6`, `card_message_id`, `card_created_at`, `last_rendered_bps`, `last_edited_at`, `last_activity_at`, `is_dirty`.
4. **`lp_positions`** — PK `id` (UUID); index `(market_pda, user_id)`; `market_pda` (FK), `user_id` (FK), `source_chat_id`, `lp_shares_raw`, `usdc_contributed_e6`, `fee_rebate_accrued_e6`, `withdrawn`, timestamps.
5. **`trades`** — PK `id` (UUID); unique `pm_amm_tx_sig`; `jupiter_tx_sig`, `market_pda` (FK), `user_id` (FK), `source_platform`, `source_chat_id`, `action` (`COMMIT_YES`|`COMMIT_NO`|`BUY_YES`|`BUY_NO`|`SELL_YES`|`SELL_NO`), `input_asset` (`USDC`|`SOL`), `input_amount_raw`, `usdc_amount_e6`, `shares_delta_raw`, `exec_price_bps`, `creator_fee_usdc_e6`, `ata_rent_reimb_usdc_e6`, `created_at`.
6. **`fee_ledger`** — PK `id` (UUID); index `(settled, beneficiary_wallet)`; `trade_id` (FK → `trades.id`), `market_pda` (FK), `bucket` (`LP_PRO_RATA`|`CREATOR`|`GROUP_ADMIN`|`WAGENN`), `beneficiary_wallet`, `amount_usdc_e6`, `settled`, `payout_tx_sig`, `created_at`.

---

### 3.3 3-Sub-Agent Delegation Plan & Parallel Workstreams

#### Sub-Agent 1 — `arch-worker` (Mainnet SDK, Jupiter, Pyth & Schema Contract Grounding)
- **Write Ownership:** Read-only (zero file edits; returns grounded technical handoff to Neon).
- **Can Run Immediately (Zero Secrets):** YES (`P0-A1`–`P0-A4`).

- [x] **`P0-A1`** `[NO SECRETS]` Fetch `https://predict-pm-amm.dev/llms.txt` and `https://predict-pm-amm.dev/hackathon.md` (strictly for instruction/PDA grounding—ignore devnet faucet steps). Confirm exact `@pm-amm/sdk` package name, version, install source, peer deps (`@solana/web3.js` v1 vs v2, Anchor, Bun compatibility), and mainnet constants (`GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y`, USDC `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`). *(PASS: `@pm-amm/sdk@0.2.0`; peers `@solana/web3.js@1.98.4`, `@anchor-lang/core@1.2.2`, `@solana/spl-token@0.4.15`; mainnet program & USDC mint verified live.)*
- [x] **`P0-A2`** `[NO SECRETS — final .d.ts cross-check after P0-B1]` Document exact `@pm-amm/sdk` method names, argument types, PDA derivations, and return shapes for Commitment Vault (create/commit/launch/refund + upfront seed Type 01/02), `depositLiquidity`, `swap`, `resolve`, `claimWinnings`, and `withdrawLiquidity`. Cross-check against installed `node_modules/@pm-amm/sdk` `.d.ts` files after `P0-B1` and flag any doc-vs-type discrepancies. *(PASS: `sha256` of installed `index.d.ts` byte-identical to published `0.2.0`; all required `send.*`/`ix.*` methods verified at runtime under Bun `1.4.5`.)*
- [x] **`P0-A3`** `[NO SECRETS]` Verify live mainnet interface contracts & dependency compatibility on host Bun version: *(PASS: Bun `1.4.5` verified; single copies of web3/anchor/spl-token; Jupiter V2 `/build`, Helius `getPriorityFeeEstimate`, OrbitFlare `?api_key=`/`x-api-key`, `grammy@1.48.0` Bot API 10.3 ephemerals, `discord.js@14.28.1`; Pyth Hermes v2 requires `PYTH_API_KEY` in Phase 3.)*
  - **Jupiter 0-bps Swap API:** exact current mainnet base URL (`/swap/v1/quote` + `/swap/v1/swap-instructions` or Swap V2 `/build`), whether an API key header is required, and SOL ↔ USDC mint wiring.
  - **Pyth Hermes v2:** `@pythnetwork/hermes-client` mainnet endpoint, SOL/USD & BTC/USD feed IDs, and historical expiry-second price fetch method.
  - **Helius Priority Fee API:** `getPriorityFeeEstimate` JSON-RPC request/response contract for `ComputeBudgetProgram`.
  - **Core Stack:** `drizzle-orm`, `postgres`, `zod`, `hono`, `grammy` (Bot API 10.3 `ephemeral_message_parameters` / `deleteEphemeralMessage`), and `discord.js` v14 (`MessageFlags.Ephemeral`).
- [x] **`P0-A4`** `[NO SECRETS]` Finalize exact 6-table Drizzle schema spec (`bigint` minor units, integer `bps`, FKs, unique keys, indexes) and `.env.example` + `src/config.ts` contract (including `DEV_SAFETY_CAPS=true` defaults and `MAINNET_GENESIS_HASH`). *(PASS: Full pinned `package.json`, `tsconfig.json`, `drizzle.config.ts`, 6-table `schema.ts`, `.env.example`, and `config.ts` contract delivered.)*

#### Sub-Agent 2 — `build-worker` (Bun Project, Zod Config + `DEV_SAFETY_CAPS`, Genesis Guard, `Dockerfile` & 6-Table Drizzle Schema)
- **Write Ownership:** `package.json`, `tsconfig.json`, `drizzle.config.ts`, `Dockerfile`, `.env.example`, `.gitignore`, `src/config.ts`, `src/solana/genesis.ts` (or genesis check helper in `src/config.ts`/`src/index.ts`), `src/db/schema.ts`, `src/db/index.ts`, `src/index.ts`, and empty Section 6.1 folder placeholders. Must NOT edit `docs/*`, `tests/*`, or `scripts/verify-phase0.ts`.
- **Execution Split:** `P0-B1`–`P0-B4` run immediately with zero secrets; `P0-B5` waits for `DATABASE_URL`.

- [x] **`P0-B1`** `[NO SECRETS — depends on P0-A1, P0-A3]` Initialize Bun workspace (`package.json`, `tsconfig.json`, `.gitignore`), wire scripts (`typecheck`, `db:push`, `db:generate`, `verify:phase0`, `dev`, `start`), and install pinned dependencies including `@pm-amm/sdk`. *(PASS: `.gitignore` created before `git init`; `.env` ignored; `bun install` 159 pkgs; Bun ESM `PmAmmClient: function` verified.)*
- [x] **`P0-B2`** `[NO SECRETS — depends on P0-A4, P0-B1]` Create `.env.example`, `Dockerfile` (`oven/bun:1-alpine`), `drizzle.config.ts`, and `src/config.ts` with: *(PASS: 27-key `.env.example` exact parity with `EnvSchema`; frozen caps; `assertMainnetGenesis()`.)*
  - Strict Zod validation for mainnet RPC/WS, failover RPC, Postgres `DATABASE_URL`, optional Phase 1+ vars.
  - Locked mainnet constants: `MAINNET_GENESIS_HASH = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d"`, `PREDICT_PROGRAM_ID = "GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y"`, `MAINNET_USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"`.
  - `DEV_SAFETY_CAPS` defaulting to **`true`** (`MAX_WAGER_USDC_E6 = 2_000_000n`, `MAX_WAGER_LAMPORTS_E9 = 30_000_000n`, `MAX_SEED_USDC_E6 = 10_000_000n`).
  - Startup helper `assertMainnetGenesis(connection)` that calls `connection.getGenesisHash()` and throws immediately on any mismatch.
- [x] **`P0-B3`** `[NO SECRETS — depends on P0-A4, P0-B1]` Implement all 6 tables in `src/db/schema.ts` (strict integer/bigint math, zero float columns, PKs, FKs, unique constraints, indexes), `src/db/index.ts` (Drizzle + `postgres.js`), minimal bootable `src/index.ts`, and Section 6.1 folder placeholders (`src/wallet/`, `src/core/`, `src/bots/`, `src/workers/`, `src/web/`, `scripts/`). *(PASS: 6 tables, 9 enums, 12 indexes, 9 FKs, zero float columns.)*
- [x] **`P0-B4`** `[NO SECRETS — depends on P0-B2, P0-B3]` Verify offline `bun run typecheck` and Drizzle schema check pass cleanly. *(PASS: `bun run typecheck` exit 0; `drizzle-kit generate` verified 6 tables & exact `DEFAULT 25000000`/`DEFAULT 0` SQL.)*
- [x] **`P0-B5`** `[REQUIRES .env: DATABASE_URL — depends on P0-B4]` Push Drizzle 6-table schema to Railway Postgres via `bun run db:push`. *(PASS: `bun run db:push --force` exit 0 `[✓] Changes applied`; live Postgres verified 6 tables, 9 enums, 9 FKs with exact `ON DELETE` rules, 18 indexes + 6 PKs, zero float columns.)*

#### Sub-Agent 3 — `test-worker` (Read-Only Mainnet Genesis/Connectivity Tooling, Static Audits & Gate 0 Verification)
- **Write Ownership:** `scripts/verify-phase0.ts` and Phase 0 unit tests under `tests/`. Read-only on `src/*`, root configs, `Dockerfile`, and `docs/*`. Strictly **`$0` mainnet spend** (read-only RPC/WS calls only).
- **Execution Split:** `P0-T1`–`P0-T2` run immediately with zero secrets; `P0-T3` waits for `.env` and `P0-B5`.

- [x] **`P0-T1`** `[NO SECRETS — parallel with P0-B2/P0-B3 after P0-B1]` Build `scripts/verify-phase0.ts` (`--static`, `--sdk`, `--db`, `--rpc`, `--all`) and Phase 0 unit tests under `tests/`: *(PASS: `scripts/verify-phase0.ts` + `tests/phase0.test.ts` created; zero secrets; `$0` spend.)*
  - **Static & Safety Guardrail Tests (`--static` + `bun test`):**
    - Verifies all 6 tables, unique constraints, indexes, and **zero** float/real/double columns in `src/db/schema.ts`.
    - Verifies `DEV_SAFETY_CAPS` defaults to `true` with exact caps (`2_000_000n` micro-USDC, `30_000_000n` lamports, `10_000_000n` max seed).
    - Verifies `assertMainnetGenesis()` passes on `5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d` and crashes immediately on a mocked devnet/wrong genesis hash.
    - Verifies `.env.example` matches `src/config.ts`, `Dockerfile` targets `oven/bun:1-alpine`, `.env` is gitignored, and zero secrets are committed.
  - **SDK Probe (`--sdk`):** Confirms `@pm-amm/sdk` resolves and exports all methods verified in `P0-A2`.
  - **Read-Only Mainnet Connectivity Probe (`--rpc`, `$0` spend):**
    - Calls `getGenesisHash()` on `HELIUS_RPC_URL` and asserts exact match to `5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d`.
    - Calls `getSlot()`, `getVersion()`, and dynamic `getMinimumBalanceForRentExemption(165)`.
    - Calls `getAccountInfo("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y")` and verifies account exists & `executable === true` on Mainnet-Beta.
    - Performs read-only `HELIUS_WS_URL` WebSocket subscription handshake + clean unsubscribe/close.
    - Verifies `ORBITFLARE_RPC_URL` genesis hash + slot (if configured).
  - **Live Postgres Probe (`--db`):** `SELECT 1` + `information_schema` audit confirming all 6 tables, `bigint`/`integer` column types (zero floats), unique constraints, and indexes.
- [x] **`P0-T2`** `[NO SECRETS — depends on P0-B4, P0-T1]` Run offline verification sweep (`bun run typecheck`, `bun test`, `bun run scripts/verify-phase0.ts --static --sdk`) and deliver evidence report. *(PASS: `typecheck` exit 0; `bun test` 33 pass / 0 fail / 153 expects; `verify-phase0 --static --sdk` 95 PASS / 0 FAIL / 1 INFO.)*
- [x] **`P0-T3`** `[REQUIRES .env: DATABASE_URL, HELIUS_RPC_URL, HELIUS_WS_URL, optional ORBITFLARE_RPC_URL — depends on P0-B5, P0-T2]` Execute live read-only (`$0` spend) Gate 0 checks (`bun run scripts/verify-phase0.ts --db --rpc`) and report exact outputs. *(PASS: `bun run typecheck` exit 0; `bun test` 34/34 pass; `verify-phase0.ts --all` 147 PASS / 0 FAIL / 5 INFO; Helius + OrbitFlare Mainnet-Beta genesis match, dynamic 165-byte rent `1,488,440` lamports, PREDICT program executable, Helius WS ack + clean close, Railway Postgres 6/6 tables verified; secret scan CLEAN.)*

### 3.4 Execution Order & Parallelism
1. **Batch 1 (Immediate — Zero Secrets):** `P0-A1` + `P0-A3` + `P0-A4` (`arch-worker`)
2. **Batch 2 (Zero Secrets):** `P0-B1` (`build-worker`), then **`P0-A2` (`arch-worker` `.d.ts` cross-check) ∥ `P0-B2` + `P0-B3` (`build-worker`) ∥ `P0-T1` (`test-worker`)**
3. **Offline Check (Zero Secrets):** `P0-B4` (`build-worker`) → `P0-T2` (`test-worker`)
4. **Live Read-Only Gate 0 (Requires `.env`, `$0` Spend):** `P0-B5` (`build-worker`) → `P0-T3` (`test-worker`) → Neon Gate 0 Verdict & `docs/wagenn_build_memory.md` update

---

## 4. Human Prerequisites Checklist

### 4.1 Runs Immediately (Zero Secrets Required)
- `P0-A1`–`P0-A4` (Mainnet `@pm-amm/sdk`, Jupiter 0-bps, Pyth Hermes v2, Helius priority fee & schema grounding)
- `P0-B1`–`P0-B4` (Bun init, dependencies, `.env.example`, `Dockerfile`, Zod `src/config.ts` + `DEV_SAFETY_CAPS=true` + genesis helper, 6-table `src/db/schema.ts`, offline `typecheck`)
- `P0-T1`–`P0-T2` (`scripts/verify-phase0.ts`, unit tests for `DEV_SAFETY_CAPS` / genesis-mismatch crash / schema integrity, offline SDK + static verification)

### 4.2 Required `.env` Inputs from Human to Close Gate 0 (`$0` Mainnet Spend)
- [x] **`DATABASE_URL`** — Set in `/home/xion/wagenn/.env`.
- [x] **`HELIUS_RPC_URL`** — Set in `/home/xion/wagenn/.env`.
- [x] **`HELIUS_WS_URL`** — Set in `/home/xion/wagenn/.env`.
- [x] **`ORBITFLARE_RPC_URL` + `ORBITFLARE_API_KEY`** — Set in `/home/xion/wagenn/.env`.
- [x] **`JUPITER_API_KEY`** — Set in `/home/xion/wagenn/.env`.
- [x] **`git init` Authorization** — Authorized by user (`P0-B1` MUST create `.gitignore` ignoring `.env` BEFORE `git init`).
- [x] **Host Bun Runtime Blocker (`B1`):** Authorized by user — installing Bun 1.x (`~/.bun/bin/bun`) to unblock `P0-B1`–`P0-B5` and Gate 0.

### 4.3 NOT Needed in Phase 0 (Optional Until Phases 1–3; Placeholders Only in `.env.example`)
- **Phase 1 (Live Canary `e2e:canary`):** `WAGENN_MASTER_KEK_HEX` (32-byte hex), funded mainnet `RELAYER_PRIVATE_KEY` (micro-stake SOL + USDC), **`FEE_ROUTER_PRIVATE_KEY`** + `FEE_ROUTER_PUBKEY` *(separate signable Authority/Fee-Router key per user decision)*, `PRIVATE_TEST_MARKET_PDA` (created once and reused across Phases 1–3).
- **Phase 2:** `TG_BOT_TOKEN`, `TG_WEBHOOK_SECRET`, `PUBLIC_BASE_URL`.
- **Phase 3:** **`PYTH_API_KEY`** *(NEWLY DISCOVERED: Pyth Hermes v2 `/v2/updates/price/*` now returns HTTP 401 without an API key)*, `DISCORD_BOT_TOKEN`, `DISCORD_APP_ID`, `DISCORD_GUILD_ID`.

---

## 5. Gate 0 Exit Checklist (`$0` Mainnet Spend — Enforced by Neon Before Phase 1) — `PASS`

Phase 0 cannot be marked `PASS` until **every check below** passes with real, observed command output independently verified by `test-worker`:

- [x] **1. Clean TypeScript Build:**
  - **Command:** `bun run typecheck`
  - **Observed Output:** Exit code `0`, zero TypeScript errors (verified by `test-worker` & Neon).
- [x] **2. Confirmed `@pm-amm/sdk` Types & Mainnet Interface Grounding:**
  - **Command:** `bun run scripts/verify-phase0.ts --sdk` (+ `arch-worker` doc-vs-`.d.ts` handoff)
  - **Observed Output:** Exit code `0`; `@pm-amm/sdk@0.2.0` `dist/index.d.ts` `sha256` byte-identical to published `0.2.0`; peers pinned (`@solana/web3.js@1.98.4`, `@anchor-lang/core@1.2.2`, `@solana/spl-token@0.4.15`); all required `send.*`/`ix.*`/PDA methods confirmed under Bun `1.4.5`; Jupiter V2 `/build`, Pyth Hermes v2, Helius `getPriorityFeeEstimate` grounded.
- [x] **3. Live Postgres 6-Table Schema Push & Audit:**
  - **Commands:** `bun run db:push --force` and `bun run scripts/verify-phase0.ts --db`
  - **Observed Output:** Exit code `0`; `SELECT 1` succeeded; `information_schema` proved all 6 tables (`users`, `markets`, `group_syndications`, `lp_positions`, `trades`, `fee_ledger`), 9 enums, 9 FKs (`ON DELETE` matched), required unique constraints & indexes, `trades.source_platform NOT NULL`, and zero floating-point columns.
- [x] **4. Read-Only Mainnet Genesis, Program Account & Helius WS Handshake (`$0` Spend):**
  - **Command:** `bun run scripts/verify-phase0.ts --rpc`
  - **Observed Output:** Exit code `0`; strictly `$0` spend (zero transactions signed/broadcast);
    - `getGenesisHash() === "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d"` verified on Helius (slot `477390597`, `solana-core 4.4.2`) and OrbitFlare failover (slot `477390599`),
    - dynamic `getMinimumBalanceForRentExemption(165)` returned `1,488,440` lamports (`0.00148844 SOL`),
    - `getAccountInfo("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y")` confirmed PREDICT pm-AMM exists & `executable === true`,
    - `HELIUS_WS_URL` `slotSubscribe` ack + `slotUnsubscribe` clean disconnect passed.
- [x] **5. Mainnet-First Safety Guardrails, Tests & Repo Hygiene:**
  - **Commands:** `bun test` and `bun run scripts/verify-phase0.ts --static`
  - **Observed Output:** Exit code `0`; `34/34` unit tests (`155` expects) + `147/147` `--all` checks passed; `DEV_SAFETY_CAPS=true` & genesis-mismatch crash proven; `Dockerfile` targets `oven/bun:1-alpine`; `.env` gitignored & untracked; secret scan CLEAN; zero Phase 1+ code leaked.
- [x] **6. Durable Memory & Gate Verdict:**
  - Neon recorded Phase 0 grounded facts, exact validation outputs, and `PASS` verdict in `docs/wagenn_build_memory.md` and marked Phase 0 `PASS` in `docs/TASK.md`.

---

## 6. Phase 1 — Core Mainnet Solana Engine, DM Wallet Crypto, Relayer Guard & Fee Ledger (`PASS`)

### 6.1 Phase 1 Scope Boundaries & Target Files
- **In Scope:**
  - `src/wallet/crypto.ts` — AES-256-GCM Ed25519 envelope encryption, random 12-byte IV + 16-byte auth tag, `withDecryptedKeypair()` with mandatory `finally { buf.fill(0) }` memory scrubbing.
  - `src/wallet/manager.ts` — DM wallet provisioning (`users` table), `user.maxTxUsdcE6` + `DEV_SAFETY_CAPS` (`$2.00 USDC` / `0.03 SOL` wager, `$10.00 USDC` max vault/seed) enforcement, separate `RELAYER_PRIVATE_KEY` & `FEE_ROUTER_PRIVATE_KEY` (asserting derived pubkey === `FEE_ROUTER_PUBKEY`), Helius `getPriorityFeeEstimate` (`ComputeBudgetProgram`), dynamic `getMinimumBalanceForRentExemption(165)` two-ATA rent reimbursement (`missingAtaCount × max($0.15, ceil(liveRentUsd * 1.25))`), atomic `CloseAccount` rent reclaim, strict Relayer Program Whitelist, per-user velocity caps (`5 tx/min`, `40 tx/day`), `0.25 SOL` relayer low-balance alert, and zero blind retry idempotency guard.
  - `src/core/canonical.ts` — Deterministic SHA-256 Pyth canonical hashing, `WGN-XXXX` short codes, timestamp sanity guard (`expiryTs` strictly Unix seconds, in future, and `≤ now + 30d`), `$1.00 USDC` / `0.01 SOL` minimum wager floor, exact integer `0.30% / 0.30% / 0.40%` creator-fee splitter with runtime conservation check (`lp + creator + admin + wagenn === creatorFeeUsdcE6`) excluding `yesToNo`/`noToYes`, thin-market quick-bet presets (capped under `DEV_SAFETY_CAPS=true`), and status badge classifier.
  - `src/core/poolCache.ts` — In-memory `Map<marketPda, PoolState>` + `< 0.2 ms` pure quote simulator via `@pm-amm/sdk/math` enforcing `drift > 200 bps`, `impact > 1000 bps`, or `missingAtaCount > 0` → `needsConfirm = true`.
  - `src/core/jupiter.ts` — Direct live Mainnet **Jupiter Swap V2 `/build`** (`https://api.jup.ag/swap/v2/build`, 0-bps, optional `x-api-key`) SOL ↔ mainnet USDC (`EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`) instruction builder, ALT hydration (`VersionedTransaction` v0), and mandatory `simulateTransaction()` gate.
  - `src/core/pmamm.ts` — Full `@pm-amm/sdk@0.2.0` `ix.*` mainnet execution engine (Commitment Vault create/commit/launch/claimCommitter/refund, upfront market + `depositLiquidity`, `swap`, authority-signed `resolveMarket`, `claimWinnings` + atomic `CloseAccount`, `withdrawLiquidity` / `claimLpResiduals`), pre-generated `randomU48()` IDs for crash-safe idempotency, mandatory `simulateTransaction()` dry-run gate before broadcast, on-chain `winningSide` (`0/1/2`) mapping, and atomic Postgres persistence (`markets`, `lp_positions`, `trades`, `fee_ledger`).
  - `scripts/e2e-mainnet-canary.ts` (wired as `"e2e:canary"` in `package.json`) — Two-stage canary: `--dry-run` (`$0` live-state simulation of all paths) and `--live` (micro-stake `$1–$2` end-to-end mainnet test reusing a single `$5` private test market, gated behind `LIVE_TRADING_ENABLED=true` + explicit user authorization).
- **Explicitly Out of Scope (Do NOT Build in Phase 1):** Telegram bot (`src/bots/telegram.ts`), Discord bot (`src/bots/discord.ts`), `cardRenderer.ts`, Helius WS / broadcaster / Pyth resolver workers (`src/workers/*`), or Hono `/webhook/tg` / `/metrics` UI (`src/web/server.ts`).

### 6.2 3-Sub-Agent Delegation Plan & Parallel Workstreams

#### Sub-Agent 1 — `arch-worker` (Phase 1 Exact SDK Math, Non-ATA Rent, Fee-Router Blast Radius, Jupiter V2 Tx Size/ALT & Whitelist Contracts · Read-Only · `$0` Spend)
- **Write Ownership:** Read-only (zero file edits; returns exact Phase 1 implementation blueprint to Neon).
- **Can Run Immediately (Zero Secrets, `$0` Spend):** YES (`P1-A1`–`P1-A6`).

- [x] **`P1-A1`** `[NO SECRETS · $0]` Inspect installed `node_modules/@pm-amm/sdk/dist/math.d.ts` and `dist/index.d.ts` (exact math functions, `MarketAccount` / `CommitmentVaultAccount` / `LpPositionAccount` field types, `ix.*` account lists & `creatorAuthority` parameter, `CU` constants, and `randomU48()`). Confirm exact formulas for `< 0.2 ms` `poolCache.ts` quoting (`usdcToYes`, `usdcToNo`, `yesToUsdc`, `noToUsdc`) including the 2% USDC-leg fee and $L_t = L_0\sqrt{T - t}$. *(PASS: i80f48 reserves/lZero via `i80f48ToNumber()`, live proof 35.03% == 3503 bps; `Market` on-chain = 443B; buys via `estimateSwapOutput`, sells via closed-form `capitalPhi`/`phi` inverse.)*
- [x] **`P1-A2`** `[NO SECRETS · $0]` Ground exact Jupiter Swap V2 `/build` JSON response schema (`setupInstructions`, `swapInstruction`, `cleanupInstruction`, `otherInstructions`, `computeBudgetInstructions`, `addressesByLookupTableAddress`), ALT loading & `TransactionMessage.compileToV0Message` composition under `@solana/web3.js@1.98.4`, AND exact mainnet program IDs for the Relayer Program Whitelist (PREDICT, SPL Token, Associated Token, ComputeBudget, System Program constraints, Jupiter V2 router). *(PASS: live `/build` HTTP 200; ALTs match on-chain tables 1:1; Jupiter returns `SetComputeUnitPrice` only; top-level-only whitelist grounded.)*
- [x] **`P1-A3`** `[NO SECRETS · $0]` Deliver exact Phase 1 module contract blueprint (`src/wallet/crypto.ts`, `src/wallet/manager.ts`, `src/core/canonical.ts`, `src/core/poolCache.ts`, `src/core/jupiter.ts`, `src/core/pmamm.ts`, `scripts/e2e-mainnet-canary.ts`) covering: atomic Drizzle transaction boundaries for `trades` + `fee_ledger` + `lp_positions`, idempotency/signature pre-check flow (zero blind retries), and the single reusable `$5` private test market canary choreography (Commitment Vault vs instant-seed reuse so we never spawn throwaway pools). *(PASS: Complete contracts + `authoritySigner.ts` isolation + sentinel two-tx journaling locked.)*
- [x] **`P1-A4`** `[NO SECRETS · $0 — Mandatory Check #1: Non-ATA Rent & Token Program Grounding]` Inspect `@pm-amm/sdk@0.2.0` (`dist/index.d.ts`, `dist/index.js`, `idl/pm_amm.json`) to verify whether outcome tokens use classic SPL Token (`165` bytes) or Token-2022 with extensions, and check whether first-time trades (`swap`, `vaultCommit`, `depositLiquidity`) initialize any per-user position PDA whose rent the relayer must also front. Produce the exact finalized dynamic rent formula (updating `missingAtaCount * max($0.15, live_rent_usd * 1.25)` if larger token accounts or extra PDAs apply). *(PASS — `PROVEN`: Classic SPL Token 165B ATAs, NO Token-2022; `swap` creates NO PDA; `vaultCommit` creates `CommitPosition` 106B, `depositLiquidity`/`claimCommitter` create `LpPosition` 145B — PDAs have NO close ix so only ATAs are reclaimable via `CloseAccount`.)*
- [x] **`P1-A5`** `[NO SECRETS · $0 — Mandatory Check #2: FEE_ROUTER_PRIVATE_KEY Blast-Radius Guard]` Confirm whether Phase 1 actually needs to programmatically sign sweeps/withdrawals or authority actions (`initializeMarket`/`initializeVault`/`resolveMarket`) with `FEE_ROUTER_PRIVATE_KEY`. Define strict hot-runtime isolation: any path that only receives fees MUST reference `FEE_ROUTER_PUBKEY` only (never load `FEE_ROUTER_PRIVATE_KEY` into hot trade execution); wherever `FEE_ROUTER_PRIVATE_KEY` MUST sign, enforce the same `DEV_SAFETY_CAPS`, spend caps, program whitelist, and rate-limit guards protecting `RELAYER_PRIVATE_KEY`. *(PASS — `PROVEN`: 1% creator fee streams on-chain per swap into `creator_usdc` (`owner == market.authority`); zero fee sweeps needed in Phase 1; hot trade path uses `FEE_ROUTER_PUBKEY` only; authority ops isolated in `src/wallet/authoritySigner.ts` gated by `AUTHORITY_OPS_ENABLED=true`.)*
- [x] **`P1-A6`** `[NO SECRETS · $0 — Mandatory Check #3: Jupiter V2 /build + @pm-amm/sdk Tx Size & ALT Feasibility]` Measure/verify whether composing Jupiter `/swap/v2/build` + `@pm-amm/sdk` trade + ATA/fee transfer into a single atomic `VersionedTransaction` fits within Solana's **1,232-byte** serialized packet limit using Jupiter's returned ALTs, or if SOL-to-USDC execution requires an **idempotent two-tx flow** (`jupiter_tx_sig` + `pm_amm_tx_sig`) tracked in `trades` and `fee_ledger`. *(PASS — `PROVEN`: Full atomic SOL tx = 1,262–1,420B > 1,232B; VERDICT: `TWO_TX_IDEMPOTENT` for SOL wagers [Tx1 Jupiter 703–1,220B + Tx2 pm-AMM 825B] and `SINGLE_TX` for USDC-only wagers [825B]; sentinel `pm_amm_tx_sig='pending:<uuid>'` preserves locked 6-table schema.)*

#### Sub-Agent 2 — `build-worker` (Phase 1 Core Implementation · Owns `src/wallet/*`, `src/core/*`, `src/config.ts` if Check #2 requires isolation, `scripts/e2e-mainnet-canary.ts`, `package.json` scripts)
- **Write Ownership:** `src/wallet/crypto.ts`, `src/wallet/manager.ts`, `src/core/canonical.ts`, `src/core/poolCache.ts`, `src/core/jupiter.ts`, `src/core/pmamm.ts`, `scripts/e2e-mainnet-canary.ts`, `package.json` scripts (and `src/config.ts` / `.env.example` ONLY if `P1-A5` blast-radius isolation requires decoupling `FEE_ROUTER_PRIVATE_KEY` from hot trade startup). Must NOT modify `docs/*`, `tests/*`, `scripts/verify-phase0.ts`, or `.env`.
- **Execution Split:** `P1-B1`–`P1-B4` run immediately at `$0` spend right after `P1-A1`–`P1-A6` finish.

- [x] **`P1-B1`** `[NO SECRETS · $0 — depends on P1-A1..A6]` Implement `src/wallet/crypto.ts` and `src/wallet/manager.ts`: *(Implemented: `crypto.ts` Bun-native AES-256-GCM + `finally` scrub; `manager.ts` Check #1 dynamic rent 165/106/145B + Check #2 hot isolation + caps/whitelist/velocity/idempotency; `authoritySigner.ts` isolated authority signer + `AUTHORITY_OPS_ENABLED` config split.)*
  - **Check #4 (Bun-Native Crypto for Alpine):** Implement `src/wallet/crypto.ts` AES-256-GCM envelope encryption (`WAGENN_MASTER_KEK_HEX`) strictly with **Bun-native WebCrypto (`crypto.subtle`) or `node:crypto`** — ZERO native C/Rust npm bindings (`oven/bun:1-alpine` musl safe) — with mandatory `finally { buf.fill(0) }` buffer scrubbing.
  - **Check #1 (Finalized Dynamic Rent):** Implement the exact finalized dynamic rent reimbursement + atomic `CloseAccount` reclaim formula grounded by `P1-A4` (covering exact token program size + any per-user PDA rent).
  - **Check #2 (`FEE_ROUTER_PRIVATE_KEY` Blast-Radius Guard):** Follow `P1-A5` strictly — never load `FEE_ROUTER_PRIVATE_KEY` into hot fee-receiving/trade paths (reference `FEE_ROUTER_PUBKEY` only); wherever authority signing uses `FEE_ROUTER_PRIVATE_KEY`, enforce the same `DEV_SAFETY_CAPS`, spend caps, program whitelist, and rate-limit guards protecting `RELAYER_PRIVATE_KEY`.
  - Plus DM wallet provisioning, `max_tx_usdc_e6` + `DEV_SAFETY_CAPS`, Helius `getPriorityFeeEstimate`, strict Relayer Program Whitelist, per-user velocity caps (`5/min`, `40/day`), `0.25 SOL` low-balance alert, and zero blind retry idempotency guard.
- [x] **`P1-B2`** `[NO SECRETS · $0 — depends on P1-A1..A6]` Implement `src/core/canonical.ts` (SHA-256 Pyth hash, timestamp sanity guard, `WGN-XXXX` codes, `$1.00`/`0.01 SOL` floor, exact integer `0.30/0.30/0.40` fee splitter with sum invariant assertion, thin-market presets & status badges) and `src/core/poolCache.ts` (`Map<marketPda, PoolState>` + `< 0.2 ms` quote simulator via `@pm-amm/sdk/math` with drift/impact/ATA confirm triggers). *(Implemented: `canonical.ts` + `poolCache.ts`; buy quotes 0.0046–0.0117ms, sell quotes 0.0012–0.0018ms.)*
- [x] **`P1-B3`** `[NO SECRETS · $0 — depends on P1-B1, P1-B2, P1-A6]` Implement `src/core/jupiter.ts` and `src/core/pmamm.ts`: *(Implemented: direct live Jupiter V2 `/build` + `SINGLE_TX` USDC [749B] & `TWO_TX_IDEMPOTENT` SOL [584–990B + 749B] with `pending:<uuid>` sentinel & `recoverPendingSolWagers`.)*
  - **Check #3 (Grounded Single-Tx vs Idempotent Two-Tx Flow):** Implement the exact SOL ↔ USDC + `@pm-amm/sdk` execution architecture grounded by `P1-A6` (single atomic v0 tx ≤1,232 bytes OR idempotent two-tx flow tracked via `jupiter_tx_sig` + `pm_amm_tx_sig` in `trades` & `fee_ledger`).
  - Wire direct live Mainnet Jupiter Swap V2 `/build` (0 bps, ALT hydration), full `@pm-amm/sdk` `ix.*` mainnet client, mandatory `simulateTransaction()` dry-run gate before broadcast, and atomic Drizzle `trades` + `fee_ledger` + `lp_positions` persistence.
- [x] **`P1-B4`** `[NO SECRETS · $0 — depends on P1-B3]` Implement `scripts/e2e-mainnet-canary.ts` (`--dry-run` `$0` simulation mode + `--live` micro-stake `$1–$2` canary mode), wire `"e2e:canary"` in `package.json`, **implement Check #5 (Safe DB Migration Policy — retire `db:push --force` from scripts/workflows and enforce explicit migration diff/review via `drizzle-kit generate` + `migrate` so canary wallets/ledger columns can never be silently dropped)**, and verify `bun run typecheck` exits `0`. *(Implemented: `db:push` retired, `db:migrate`/`db:check`/`e2e:canary` added; `typecheck` exit 0; `--dry-run` exit 0, `$0` spend; pending independent `test-worker` Stage A audit.)*

#### Sub-Agent 3 — `test-worker` (Unit, Adversarial, `$0` Mainnet Simulation & Live Gate 1 Verification · Owns `tests/phase1.*.test.ts` Only)
- **Write Ownership:** `tests/phase1.wallet.test.ts`, `tests/phase1.canonical.test.ts`, `tests/phase1.core.test.ts` (and optional `scripts/verify-phase1.ts` if needed for static/Gate 1 checks). Read-only on `src/*`, `scripts/e2e-mainnet-canary.ts`, `package.json`, `docs/*`.
- **Execution Split:** `P1-T1`–`P1-T2` run immediately at `$0` spend (zero funded keys needed); `P1-T3` waits for explicit user authorization + funded Phase 1 `.env` keys.

- [x] **`P1-T1`** `[NO SECRETS · $0 — parallel once P1-A1..A6 contracts are locked]` Author unit & adversarial test suites (`tests/phase1.wallet.test.ts`, `tests/phase1.canonical.test.ts`, `tests/phase1.core.test.ts`): *(PASS: 139 total tests across 4 files, 679 assertions, covering all 5 Mandatory Checks + `F1`/`F2`/`F3`/`R2` regressions.)*
  - **Check #4 (Bun-Native Crypto & Custody):** Assert ZERO native C/Rust crypto npm bindings in `package.json` or `src/wallet/crypto.ts` (strictly WebCrypto or `node:crypto`); test AES-256-GCM encrypt/decrypt round-trip, wrong-KEK rejection, ciphertext/IV/tag tamper detection, `buf.fill(0)` memory zeroing, and zero secret logging.
  - **Check #1 (Grounded Non-ATA Rent & Token Program Math):** Verify finalized dynamic rent calculation against the exact grounded account sizes (SPL Token 165B vs Token-2022) and any per-user PDA rent confirmed by `P1-A4`.
  - **Check #2 (`FEE_ROUTER_PRIVATE_KEY` Blast-Radius Guard):** Verify hot trade/fee-receiving paths do NOT load `FEE_ROUTER_PRIVATE_KEY` (reference `FEE_ROUTER_PUBKEY` only), and verify every path that DOES sign with `FEE_ROUTER_PRIVATE_KEY` enforces `DEV_SAFETY_CAPS`, spend caps, program whitelist, and rate-limit guards.
  - **Check #3 (Tx Size ≤ 1,232 Bytes & Execution Path):** Verify serialized `VersionedTransaction` size is strictly `≤ 1,232` bytes and verify the grounded single-tx or idempotent two-tx state/ledger tracking (`jupiter_tx_sig` + `pm_amm_tx_sig`).
  - **Check #5 (Safe DB Migration Policy):** Static/harness check asserting `db:push --force` is retired (absent from `package.json` scripts and `src/`/`scripts/` execution paths) and explicit diff/review migration scripts are present.
  - **Core Relayer Anti-Drain & Canonical/PoolCache Guardrails:** Reject `$0.99` USDC / `0.009 SOL` dust; reject `> $2.00 USDC` / `> 0.03 SOL` / `> $10` seed under `DEV_SAFETY_CAPS=true`; reject non-whitelisted program IDs; refuse gas sponsorship on `yesToNo`/`noToYes`; enforce `5 tx/min` & `40 tx/day` velocity caps; trigger `< 0.25 SOL` alert; prove zero blind retry; deterministic SHA-256 Pyth hash; timestamp sanity rejects ms & `> 30d`; exact integer fee split conservation `lp + creator + admin + wagenn === creatorFeeUsdcE6` across dust/prime amounts; `< 0.2 ms` `poolCache` quote latency & drift/impact/ATA confirm triggers.
- [x] **`P1-T2`** `[NO FUNDED KEYS · $0 SPEND — depends on P1-B4, P1-T1]` Run full Stage A offline + `$0` live-state simulation sweep: `bun run typecheck`, `bun test` (Phase 0 + Phase 1 suites covering all 5 mandatory checks), live read-only Jupiter V2 `/build` serialized tx-size (`≤ 1,232` bytes) + Helius `getPriorityFeeEstimate` + `bun run e2e:canary --dry-run` (`connection.simulateTransaction()` against live mainnet state, `$0` spend). *(PASS: `typecheck` exit 0; `bun test` 139 pass / 0 fail; `e2e:canary --dry-run` exit 0 [14 PASS / 1 INFO / 0 FAIL], Jupiter Tx1 584B, pm-AMM buy+sell+2ATAs+rent 749B @ 200bps both OK, live `$64.63/SOL` → `300,000n` 2-ATA rent; secret scan CLEAN; `$0` spend.)*
- [x] **`P1-T3`** `[REQUIRES EXPLICIT USER AUTHORIZATION + FUNDED PHASE 1 .env KEYS — depends on P1-T2 PASS]` Run live micro-stake (`$1–$2`) `bun run e2e:canary --live` on Solana Mainnet-Beta, independently verify Solscan tx signatures, USDC-only (`0.000 SOL`) wager + atomic rent reimbursement + atomic `CloseAccount` rent reclaim, SOL wager via live Jupiter V2 `/build`, authority self-resolution, `$1.00` USDC claim, and live Railway Postgres `trades` + `fee_ledger` conservation (`lp + creator + admin + wagenn === creatorFeeUsdcE6`) with zero secret leaks. *(PASS: Attempt 7 landed 9/9 live txs on 14-day reusable market `PRIVATE_TEST_MARKET_PDA=DozPPyVJ9tsQhR5AfjDnuVtqfPGFsVifQfsNLpHhm3cw` [vault, commit, launch, claimCommitter, depositLiquidity $1, gasless User A USDC wager + $0.30 rent reimb, User B SOL Jupiter V2 Tx1 `5qky...` + pm-AMM Tx2 `2hht...`, W2 `+$0.022265` on-chain fees, `fee_ledger` 100% conserved, `unique_traders = 2`]; `resolveMarket`, `claimWinnings` + atomic ATA close & `claimLpResiduals` proven live on `9248...` & `HwoBe...`; `bun test` 164/164, `dry-run` 22 PASS / 1 INFO / 0 FAIL; secret scan CLEAN.)*

### 6.3 Phase 1 Execution Order & Parallelism
1. **Batch 1 (Immediate · `$0` Spend, Zero New Keys):** `P1-A1`–`P1-A6` (`arch-worker`, including Mandatory Checks #1, #2, #3)
2. **Batch 2 (Immediate · `$0` Spend, Zero New Keys):** `P1-B1` + `P1-B2` (`build-worker`, including Checks #1, #2, #4) **∥** `P1-T1` (`test-worker` authoring unit/adversarial tests for all 5 checks against locked `P1-A1`–`P1-A6` contracts)
3. **Batch 3 (Immediate · `$0` Spend, Zero New Keys):** `P1-B3` (Check #3) → `P1-B4` (Check #5) (`build-worker`) → `P1-T2` (`test-worker` full Stage A sweep: unit + adversarial + static Check #4/#5 + serialized tx-size ≤1,232B + `$0` mainnet `simulateTransaction()` dry-run)
4. **Stage B Live Canary (Paused Until ALL 5 Checks & Stage A Pass + Explicit User Authorization + Funded Phase 1 `.env`):** `P1-T3` (`bun run e2e:canary --live`, micro-stakes `$1–$2` under `DEV_SAFETY_CAPS=true`) → Neon Gate 1 Verdict & `docs/wagenn_build_memory.md` update

### 6.4 Phase 1 Human Prerequisites (Strictly Separated)
- **Needed NOW to Start Phase 1 (Code, Tests & `$0` Mainnet Simulations):** **NONE** — `P1-A1`–`P1-A3`, `P1-B1`–`P1-B4`, and `P1-T1`–`P1-T2` run immediately at `$0` spend!
- **Needed ONLY Before Stage B Live Canary (`P1-T3` — `bun run e2e:canary --live`):**
  - [ ] **`WAGENN_MASTER_KEK_HEX`** — 64-char hex (32-byte) AES-256-GCM master encryption key (`openssl rand -hex 32`).
  - [ ] **`RELAYER_PRIVATE_KEY`** — Mainnet relayer wallet funded with micro-budget (`~0.15–0.25 SOL` for tx fees & ATA rent deposits + `~$2–$5 USDC` if funding canary test wallets).
  - [ ] **`FEE_ROUTER_PRIVATE_KEY` + `FEE_ROUTER_PUBKEY`** — Separate signable Mainnet Authority / Fee-Router wallet (`~0.02 SOL` + initialized USDC ATA to receive 1% creator fees & sign `resolveMarket`).
  - [ ] **`LIVE_TRADING_ENABLED=true`** (keeping `DEV_SAFETY_CAPS=true`) + **explicit spend authorization** for micro-stake canary budget (`~$8–$12 USDC` + `~0.05 SOL` across canary flows, mostly recoverable via `claimWinnings` + `withdrawLiquidity`).
  - [ ] *(Optional)* **`JUPITER_API_KEY`** — Jupiter V2 `/build` works keyless at 0.5 RPS; add key if you want higher rate limits.

### 6.5 Gate 1 Exit Checklist (Enforced by Neon Before Phase 2)

**Stage A — Offline & `$0` Mainnet Simulation Gate (Must Pass ALL 5 Mandatory Checks Before Requesting ANY Live Broadcast) — `PASS`:**
- [x] **1. Clean TypeScript Build:** `bun run typecheck` → exit `0`, zero errors.
- [x] **2. Full Unit, Adversarial & 5-Check Verification Suite:** `bun test` (Phase 0 + Phase 1 suites) → exit `0`, **139 pass / 0 fail** (679 assertions); proves:
  - **Check #1:** Finalized dynamic rent math matches classic SPL Token (165B) + PDAs (106B/145B), live Jupiter SOL/USD (`~$64.63` → `300,000n` 2-ATA rent), and SPL-only `CloseAccount`.
  - **Check #2:** `FEE_ROUTER_PRIVATE_KEY` is NOT loaded in hot fee-receiving paths (`FEE_ROUTER_PUBKEY` only), and `authoritySigner.ts` (`AUTHORITY_OPS_ENABLED=true`) enforces `DEV_SAFETY_CAPS`, spend caps, whitelist, and rate-limit guards.
  - **Check #3:** Serialized tx sizes strictly `≤ 1,232` bytes (Jupiter Tx1 `584B`, pm-AMM `749B`), `TWO_TX_IDEMPOTENT` sentinel + Tx2-only recovery verified.
  - **Check #4:** `src/wallet/crypto.ts` uses strictly Bun-native `node:crypto` (zero native C/Rust npm bindings for `oven/bun:1-alpine`), passing encrypt/decrypt/tamper/buffer-zeroing tests.
  - **Check #5:** `db:push` / `db:push --force` retired from `package.json`, `src/`, `scripts/` in favor of `db:generate` / `db:migrate` / `db:check`.
  - All core Section 7 guardrails + `F1`/`F2`/`F3`/`R2` fixes (`PREDICT_CREATOR_FEE_BPS=100n`, live Jupiter SOL/USD, accrual-scaled `poolCache` + fee-first sell rounding matching on-chain `60,720n` exact).
- [x] **3. Live `$0` Mainnet Dry-Run (`simulateTransaction()`):** `bun run e2e:canary --dry-run` → exit `0` (**14 PASS / 1 INFO / 0 FAIL**, `$0` spend); proves `assertMainnetGenesis()`, live Helius `getPriorityFeeEstimate`, live Jupiter V2 `/build` (`584B`), and `connection.simulateTransaction()` passes for BOTH buy (`minOut=1,939,555n`) and sell (`minOut=60,830n`) at **200 bps**, plus `initializeVault+vaultCommit` (`565B`), `depositLiquidity` (`459B`), and `CloseAccount` (`352B`). Secret scan CLEAN.

**Stage B — Live Mainnet Canary Gate (`bun run e2e:canary --live`, Requires Explicit Authorization) — `PASS`:**
- [x] **4. End-to-End Micro-Stake Mainnet Lifecycle:** Proven live on Solana Mainnet-Beta (`DEV_SAFETY_CAPS=true`): fresh 14-day reusable market **`PRIVATE_TEST_MARKET_PDA=DozPPyVJ9tsQhR5AfjDnuVtqfPGFsVifQfsNLpHhm3cw`** (9/9 txs confirmed: `initializeVault` → `vaultCommit` `$5` → `launchVaultMarket` → `claimCommitter` → Co-Host `depositLiquidity` `$1` → gasless User A USDC wager + `$0.30` 2-ATA rent reimb → User B SOL wager via live Jupiter V2 `TWO_TX_IDEMPOTENT` `5qky...` + `2hht...`), plus `refundCommit` (`2MDpqBsr...`), authority `resolveMarket` (`2ahyQu8y...`), `claimWinnings` + atomic ATA close (`6BCNeDqR...`), and post-resolution `claimLpResiduals + claimWinnings` (`5PtB38Z2...`, `2CKmxgWJ...`) all proven live with Solscan proofs.
- [x] **5. Live Postgres Audit & Secret Hygiene:** Railway Postgres `markets` (`DozPPy...`, `unique_traders = 2`), `lp_positions` (`6,000,002` shares / `$6.00`), `trades` (`0` `pending:%`), and `fee_ledger` (`10,000 == 10,000` & `12,264 == 12,264`, sum `22,264`) match on-chain signatures 1:1; final `bun run typecheck` exit `0`, `bun test` `164/164`, `e2e:canary --dry-run` `22 PASS / 1 INFO / 0 FAIL`; secret scan CLEAN.
- [x] **6. Durable Memory & Gate 1 Verdict:** Neon wrote persisted report `docs/reports/phase_1_report.md`, updated `docs/wagenn_build_memory.md`, and marked Phase 1 / Gate 1 **`PASS`** in `docs/TASK.md`.

---

## 7. Grounded Findings & Decisions Log (Updated by Neon)

- **2026-12-04 (v2.2 Pivot):** Pivoted to **Mainnet-First** (skipping devnet completely) across a 4-day sprint (Fri Dec 4 – Tue Dec 8, 4:00 PM ET). Updated `docs/wagenn_blueprint.md` to v2.2 with 7 new Mainnet-First Safety Guardrails, removed devnet mock-USDC bridge and `e2e-devnet.ts`, replaced with `e2e-mainnet-canary.ts` (`bun run e2e:canary`), and repopulated `docs/TASK.md`.
- **2026-12-04 (`arch-worker` Grounding):**
  - **SDK & Peers (`PROVEN`):** `@pm-amm/sdk@0.2.0` requires `@solana/web3.js@1.98.4` (v1), `@anchor-lang/core@1.2.2` (not `@coral-xyz/anchor`), `@solana/spl-token@0.4.15`. Mainnet PREDICT program (`GV1FM...N16y`, executable) and USDC mint (`EPjFW...TDt1v`, 6 decimals) verified live.
  - **Jupiter / Pyth / TG / Discord (`PROVEN`):** Jupiter 0-bps Swap API is V2 `/build` (`https://api.jup.ag/swap/v2/build`); `grammy@1.48.0` natively types Bot API 10.3 ephemerals (`ephemeral_message_parameters`, `deleteEphemeralMessage`, `is_ephemeral`); `discord.js@14.28.1` supports `MessageFlags.Ephemeral`; Pyth Hermes v2 price updates now require `PYTH_API_KEY` (added to Phase 3 prerequisites).
  - **Blocker `B1` (`CLOSED`):** User authorized Bun 1.x installation (`bun 1.4.5` at `~/.bun/bin/bun`).
  - **Phase 1 Design Decisions Locked (`A8`, `A16`):** (1) **Two-ATA Rent Scaling:** Dynamically reimburse `missingAtaCount` (1 or 2) × `max($0.15, live_rent_usd * 1.25)` when `ix.swap` requires creating missing YES/NO ATAs, and reclaim both via `CloseAccount` on full exit/claim; (2) **Separate Authority Key:** Keep `RELAYER_PRIVATE_KEY` and `FEE_ROUTER_PRIVATE_KEY` / `FEE_ROUTER_PUBKEY` (market `authority` for `resolveMarket` & 1% creator fee) as two separate signable keys in `.env`.
- **2026-12-04 (`build-worker` + `test-worker` Gate 0 Closure — `PASS`):**
  - Applied pre-`db:push` polish (`S1`/`S2`/`C1`/`C2`), pushed 6-table schema to Railway Postgres (`bun run db:push --force`), and passed full independent read-only Gate 0 sweep (`typecheck` exit 0, `bun test` 34/34, `verify-phase0.ts --all` 147/147, `$0` mainnet spend, secret scan CLEAN).
  - Accepted Drizzle's inline `*_unique` constraint names as semantically equivalent (`CLOSED`). Recorded Phase 0 entry in `docs/wagenn_build_memory.md`. **Phase 0 is `PASS`; ready for Phase 1 planning & kickoff.**
- **2026-12-04 (`arch-worker` Phase 1 Workstream A `P1-A1`–`P1-A6` `PASS`, `$0` spend):**
  - **Check #1 (Non-ATA Rent & Token Program — `PROVEN`):** Classic SPL Token (`Tokenkeg...`, 165B ATA, 82B mint) — ZERO Token-2022 extensions. `swap` creates NO per-user PDA (needs both YES & NO ATAs); `vaultCommit` creates `CommitPosition` (106B, `1,188,720` lamports); `depositLiquidity`/`claimCommitter` create `LpPosition` (145B, `1,386,840` lamports). **No close ix exists for `CommitPosition`/`LpPosition`** (rent permanently locked; covered by `$0.15` floor; only ATAs are reclaimable via `CloseAccount`). On-chain `Market` is `443B` (use `fetchAllMarkets(443)`).
  - **Check #2 (`FEE_ROUTER_PRIVATE_KEY` Blast-Radius Guard — `PROVEN`):** 1% creator fee streams on-chain per swap into `creator_usdc` (`owner == market.authority`) — zero fee sweeps needed in Phase 1. Hot trade path references `FEE_ROUTER_PUBKEY` ONLY and never loads `FEE_ROUTER_PRIVATE_KEY`. Authority ops (`initializeMarket`, `initializeVault`, `resolveMarket`) isolated in `src/wallet/authoritySigner.ts` gated by new `AUTHORITY_OPS_ENABLED` flag (default `false`) with full `DEV_SAFETY_CAPS`, spend caps, whitelist, and rate limits.
  - **Check #3 (Jupiter V2 `/build` + Tx Size & ALTs — `PROVEN`):** Full atomic SOL tx measures **1,262–1,420 bytes** (> 1,232B limit; 2,028B without ALTs). **Neon Verdict:** `TWO_TX_IDEMPOTENT` for SOL wagers (Tx1 Jupiter 703–1,220B + Tx2 pm-AMM 825B) and `SINGLE_TX` for USDC-only wagers (825B). Accepted sentinel `pm_amm_tx_sig='pending:<uuid>'` journaling (Neon decision on `R1`) to preserve locked 6-table schema cleanly. Enforced top-level-only Relayer Program Whitelist and hard priority-fee cap (`≤ 200,000` µLamports/CU under `DEV_SAFETY_CAPS`).
- **2026-12-04 (Phase 1 Stage A `PASS` — All 5 Mandatory Checks Verified at `$0` Spend):**
  - Independent `test-worker` + `arch-worker` audits caught and closed 4 material defects BEFORE any live mainnet spend: **`F1`** (10× creator fee bug → fixed `PREDICT_CREATOR_FEE_BPS = 100n`), **`F2`/`F3`** (hardcoded `$200/SOL` rent → live Jupiter `solUsdE6` giving `300,000n` 2-ATA rent at `~$64.63/SOL`), and **`R2`** (missing time-decay `accrue()` reserve scaling in `poolCache.ts` + sell fee-first rounding → exact `0.0000%` parity with on-chain `2,009,059` buy / `60,720` sell net; live dry-run buy & sell both pass at **200 bps**!).
  - Final Stage A verification: `bun run typecheck` exit `0`, `bun test` **139 pass / 0 fail** (679 assertions), `bun run e2e:canary --dry-run` exit `0` (**14 PASS / 1 INFO / 0 FAIL**, `$0` spend), `--live` refused without `--i-authorize-mainnet-spend`, secret scan CLEAN.
  - **2026-12-04 (Option 1 Canary Upgrade + `F4`/`F5`/`F6` Closures — `PASS`, `$0` Spend):** Upgraded `scripts/e2e-mainnet-canary.ts`, `src/wallet/manager.ts`, and `src/core/pmamm.ts` for full Gate 1 `--live` lifecycle, idempotent USDC ATAs, upfront `checkRelayerBalance`, `$5` Commitment Vault (`launchVaultMarket` `payer=W1`, W2 `< 0.03 SOL`), and 2-wallet (W1+W2) auto-funding. Closed `F4` (included live `2×82B` + `2×607B` launch rent → W1 min `0.056750 SOL` / rec `0.066750 SOL`), `F5` (dynamic User A USDC funding), and `F6` (`executeSolWager` post-Tx1 actual `post − pre` USDC delta). Re-verified by `test-worker`: `typecheck` exit `0`, `bun test` **149 pass / 0 fail** (779 assertions), `e2e:canary --dry-run` **20 PASS / 1 INFO / 0 FAIL**, secret scan CLEAN. Updated `docs/reports/phase_1_stage_a_report.md`.
  - **Paused at Stage B Gate:** Ready for W1/W2 `.env` funding & explicit user authorization to execute `bun run e2e:canary --live --i-authorize-mainnet-spend`.
