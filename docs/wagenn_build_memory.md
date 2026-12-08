# WAGENN — Durable Engineering Build Memory

Canonical engineering memory for `/home/xion/wagenn`. Cumulative chronological record; never overwrite prior entries. No raw secrets, private keys, or API keys are stored here.

---

## [2026-12-04] Phase 0 — Mainnet-First Infra, RPCs & SDK Grounding (`PASS`)

### 1. Objective & Scope
- **Sources of Truth:** `docs/wagenn_blueprint.md` (upgraded v2.1 → **v2.2 — Mainnet-First, Locked**), `docs/TASK.md`.
- **Objective:** Pivot blueprint to a 4-day Mainnet-First schedule (Fri Dec 4 – Tue Dec 8, 2026, 4:00 PM ET), embed all 14 Section 7 engineering + Mainnet-First safety guardrails in `docs/TASK.md`, ground `@pm-amm/sdk` / Jupiter / Pyth / Helius / OrbitFlare contracts, scaffold the Bun + TypeScript + Zod + 6-table Drizzle Postgres + `Dockerfile` repository, push the schema to Railway Postgres, and pass read-only (`$0` mainnet spend) Gate 0 verification.
- **Out of Scope:** Live Solana transaction signing/broadcasting (`$0` spend enforced), Phase 1+ application logic (`src/wallet/*`, `src/core/*`, `src/bots/*`, `src/workers/*`, `src/web/*`, `scripts/e2e-mainnet-canary.ts`).

### 2. Initial Baseline
- `/home/xion/wagenn` was not a Git repository; contained only `docs/wagenn_blueprint.md` (v2.1), empty `docs/TASK.md`, empty `docs/wagenn_build_memory.md`, and user-supplied `.env` (never read/printed).
- Host had `node v26.13.1`, `npm 11.20.0`, `git 2.53.0`; **Bun was absent** until user authorized installing **Bun `1.4.5`** (`~/.bun/bin/bun`).

### 3. Architectural & Implementation Decisions (Locked)
1. **Mainnet-First Pivot (v2.2, user-authorized):** Dropped all devnet throwaway code (mock-USDC bridge in `src/core/jupiter.ts`, `scripts/e2e-devnet.ts`). Added 7 Mainnet-First safety guardrails: startup genesis hash assertion (`5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d`), mandatory `simulateTransaction()` dry-run gate, timestamp sanity guard (`expiryTs` seconds and `≤ now + 30d`), `DEV_SAFETY_CAPS=true` default (`$2.00 USDC` / `0.03 SOL` wager, `$10.00 USDC` max vault/seed), zero blind retry loops, single reusable `$5` private test market, and Phase 1 Helius `getPriorityFeeEstimate` + dynamic `getMinimumBalanceForRentExemption(165)`.
2. **Pinned Dependency Matrix (`arch-worker` grounded, `PROVEN`):**
   - `@pm-amm/sdk@0.2.0` requires `@solana/web3.js@1.98.4` (v1, NOT v2/v3), `@anchor-lang/core@1.2.2` (NOT `@coral-xyz/anchor`), `@solana/spl-token@0.4.15`. Bun `1.4.5` ESM imports `@pm-amm/sdk` cleanly (`PmAmmClient: function`) with single peer copies in `node_modules`.
   - Jupiter 0-bps Swap API is **V2 `/build`** (`https://api.jup.ag/swap/v2/build`, optional `x-api-key` header; Metis v1 deprecated).
   - `grammy@1.48.0` (`@grammyjs/types@5.2.0`) natively types Telegram Bot API 10.3 ephemerals (`ephemeral_message_parameters`, `deleteEphemeralMessage`, `BotCommand.is_ephemeral`). `discord.js@14.28.1` supports `MessageFlags.Ephemeral`.
   - `typescript@5.9.3` + `@types/bun@1.4.5`, `drizzle-orm@0.45.4`, `drizzle-kit@0.31.11`, `postgres@4.2.0`, `zod@4.6.7`, `hono@4.13.23`, `@pythnetwork/hermes-client@3.1.0`, `bs58@6.0.0`.
3. **Phase 1 Design Decisions Locked by User:**
   - **Two-ATA Dynamic Rent Scaling (`A8`):** Because `ix.swap` requires BOTH YES & NO ATAs to exist on-chain (`AccountNotInitialized 3012` otherwise), Phase 1 atomic USDC rent reimbursement dynamically scales by `missingAtaCount` (`1` or `2` × `max($0.15, live_rent_usd * 1.25)`), reclaiming both via atomic `CloseAccount` on full exit/claim.
   - **Separate Authority/Fee-Router Signer (`A16`):** Keep `RELAYER_PRIVATE_KEY` and `FEE_ROUTER_PRIVATE_KEY` / `FEE_ROUTER_PUBKEY` (market `authority` for `resolveMarket` & 1% creator fee) as separate signable keys.
4. **Drizzle BigInt Default Workaround (`F3`):** `drizzle-kit@0.31.11` fails JSON serialization on JS BigInt literals in `.default(25_000_000n)`. Used SQL expression defaults (`.default(sql\`25000000\`)`, `.default(sql\`0\`)`), verified live in Postgres as `DEFAULT 25000000` / `DEFAULT 0`.
5. **Constraint Naming (`DEFERRED` → `CLOSED`):** Accepted Drizzle's inline `*_unique` Postgres constraint names as semantically equivalent to `*_uq` (Blueprint §6.2 specifies column uniqueness, not literal constraint identifiers).

### 4. Actual Files Created / Changed
- **Docs (Orchestrator):** `docs/wagenn_blueprint.md` (v2.2), `docs/TASK.md`, `docs/wagenn_build_memory.md`.
- **Infra & Foundation (`build-worker`):** `.gitignore` (created before `git init`; ignores `.env`), `package.json`, `bun.lock`, `tsconfig.json`, `drizzle.config.ts`, `Dockerfile` (`oven/bun:1-alpine`), `.env.example` (27 keys), `src/config.ts`, `src/db/schema.ts` (6 tables, 9 enums, 9 explicit-`onDelete` FKs, zero float columns), `src/db/index.ts`, `src/index.ts` (Hono `/health` + startup `assertMainnetGenesis`), `.gitkeep` placeholders in `src/{wallet,core,bots,workers,web}/` and `scripts/`.
- **Verification (`test-worker`):** `scripts/verify-phase0.ts` (`--static`, `--sdk`, `--db`, `--rpc`, `--all`), `tests/phase0.test.ts`.
- **Git state:** `git init` executed; `.env` and `node_modules/` verified ignored; nothing committed yet.

### 5. Exact Validation Commands & Outcomes (Final Tree, Bun `1.4.5`)
| Command | Tier | Exit | Actual Outcome |
|---|---|---|---|
| `bun run typecheck` | Static (TS) | `0` | Zero compiler errors (verified by `test-worker` & Neon) |
| `bun test` | Unit (`tests/phase0.test.ts`) | `0` | **34 pass, 0 fail**, 155 assertions |
| `bun run db:push --force` | Live Railway Postgres | `0` | `[✓] Changes applied`; 6 tables, 9 enums, 9 FKs, 18 indexes (+6 PKs) |
| `bun run scripts/verify-phase0.ts --all` | Static + SDK + Live DB + Read-Only Mainnet RPC/WS (`$0` spend) | `0` | **147 PASS, 0 FAIL, 5 INFO → RESULT: PASS** |
| Secret-leak regex scan over full verifier output | Security Hygiene | Clean | Zero matches; `.env` ignored & untracked |

**Observed Live Read-Only Telemetry (2026-12-04, `$0` Mainnet Spend):**
- **Helius Mainnet RPC:** `getGenesisHash() === 5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d` (match), `getSlot() = 477390597`, `solana-core 4.4.2`, dynamic `getMinimumBalanceForRentExemption(165) = 1,488,440` lamports (`0.00148844 SOL`, SIMD-0437 Step 2), `getAccountInfo(GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y)` exists & `executable === true`.
- **Helius Mainnet WS:** `slotSubscribe` ack + `slotUnsubscribe` + clean close (`PASS`).
- **OrbitFlare Mainnet Failover RPC:** `getGenesisHash()` exact Mainnet-Beta match, `getSlot() = 477390599` (`PASS`).
- **Railway Postgres:** `SELECT 1`, all 6 tables (`users`, `markets`, `group_syndications`, `lp_positions`, `trades`, `fee_ledger`), zero float columns, 19 `bigint` monetary columns, 3 `integer` bps columns, `trades.source_platform NOT NULL`, all required unique constraints & indexes (`PASS`).
- **`@pm-amm/sdk@0.2.0` Grounding (`arch-worker`):** Installed `node_modules/@pm-amm/sdk/dist/index.d.ts` `sha256` (`f4c2dd1a...e4d5`) byte-identical to published `0.2.0`; all required `send.*` / `ix.*` / PDA methods confirmed at runtime.

### 6. Findings, Limitations & Residual Risks
- **`B1` (Bun absent):** `CLOSED` — Bun `1.4.5` installed.
- **`F1` / `F2` (`.env` Railway template & OrbitFlare `http://`):** `CLOSED` — User updated `.env`; live DB push and RPC checks passed.
- **`F3` (`drizzle-kit` BigInt default serialization):** `CLOSED` — SQL literal defaults verified in live Postgres.
- **`S1` / `S2` / `C1` / `C2` (`trades.source_platform` NOT NULL, explicit FK `onDelete`, `.env.example` `?api-key=`, HTTPS check on `PUBLIC_BASE_URL`/`PYTH_HERMES_URL`):** `CLOSED` — applied and verified in live DB & unit tests.
- **`A10` / `B2` (Phase 3 External Prerequisite — `OPEN` / `BLOCKED` for Phase 3 only):** Pyth Hermes v2 `/v2/updates/price/*` endpoints return HTTP `401` without an API key; `PYTH_API_KEY` must be provisioned before Phase 3.
- **Unverified Outside Phase 0 Scope:** Docker image build (`docker build`) was not executed (Dockerfile statically verified); `src/index.ts` HTTP server boot not run as a daemon (genesis assertion verified via unit test + `--rpc` probe); Rabbit Hole Protocol §10.1 durable handoff state machine remains a provisional OpenCode child-session compatibility note (non-blocking for this task).

### 7. Final Status & Next Continuation Action
- **Phase 0 / Gate 0 Verdict:** **`PASS`** (strictly bounded to Phase 0 scope; `$0` mainnet spend).
- **Smallest Concrete Next Action:** Expand **Phase 1** (Core Mainnet Solana Engine, DM Wallet Crypto, Relayer Guard, Fee Ledger & `scripts/e2e-mainnet-canary.ts`) in `docs/TASK.md` and confirm Phase 1 `.env` prerequisites (`WAGENN_MASTER_KEK_HEX`, micro-funded `RELAYER_PRIVATE_KEY`, `FEE_ROUTER_PRIVATE_KEY` + `FEE_ROUTER_PUBKEY`) before dispatching Phase 1 sub-agents.

---

## [2026-12-04] Phase 1 Workstream A — Mainnet SDK Math, Non-ATA Rent (#1), Fee-Router Blast Radius (#2) & Jupiter V2 Tx Size (#3) Grounding (`PASS` · `$0` Spend)

### 1. Grounded Facts (`arch-worker` `P1-A1`–`P1-A6`, Read-Only, `$0` Mainnet Spend)
1. **Check #1 — Classic SPL Token & Exact Account Sizes (`PROVEN` on-chain + IDL):**
   - Outcome YES/NO mints and USDC use classic **SPL Token (`TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA`, 165B ATA, 82B mint)** — zero Token-2022 extensions.
   - Live SIMD-0437 Step 2 dynamic rent (`(size + 128) * 5,080` lamports): ATA `165B = 1,488,440` lamports, `CommitPosition` `106B = 1,188,720` lamports (`init_if_needed` on first `vaultCommit`), `LpPosition` `145B = 1,386,840` lamports (first `depositLiquidity`/`claimCommitter`), `CommitmentVault` `288B = 2,113,280`, **`Market` `443B = 2,900,680`** (14B larger than IDL's 429B; use `fetchAllMarkets(443)`).
   - **`swap` creates NO per-user PDA** (requires both YES & NO ATAs pre-existing).
   - **Non-reclaimable PDA rent (`PROVEN`):** PREDICT IDL has NO close instruction for `CommitPosition` or `LpPosition` — only SPL token ATAs are reclaimable via atomic `CloseAccount`. Finalized exact integer micro-USDC reimbursement per missing account `s_i`: `reimb_i = max(150_000n, ceil(usdE6(rentL(s_i)) * 12_500n / 10_000n))`, summed across missing accounts (`0/1/2` ATAs + `CommitPosition`/`LpPosition` if applicable).
2. **Check #2 — `FEE_ROUTER_PRIVATE_KEY` Blast-Radius Isolation (`PROVEN`):**
   - On-chain `SWAP_FEE_BPS = 200` (2% on USDC leg) streams 50% `dao_usdc` (`PROTOCOL_DAO = 4qXyczAr5DuBVaHUwmZT5Xt6hgQ6RwqBYcFGtrv8QEph`) + 50% `creator_usdc` (`owner == market.authority`) directly per swap — **zero programmatic sweeps needed in Phase 1**.
   - Hot trading path (`swap`, `vaultCommit`, `depositLiquidity`, `claimCommitter`, `claimWinnings`, `withdrawLiquidity`, `redeemPair`, `launchVaultMarket` with relayer as payer) MUST reference **`FEE_ROUTER_PUBKEY` ONLY** and NEVER read/load `FEE_ROUTER_PRIVATE_KEY`.
   - Authority-only signing (`initializeMarket`, `initializeVault`, `resolveMarket`) isolated in dedicated `src/wallet/authoritySigner.ts`, gated by a new `AUTHORITY_OPS_ENABLED` flag (default `false`), enforcing `DEV_SAFETY_CAPS`, SOL spend cap, program whitelist, rate limits, `simulateTransaction()`, and pubkey derivation equality (`Keypair(FEE_ROUTER_PRIVATE_KEY).publicKey === FEE_ROUTER_PUBKEY`).
   - `src/config.ts` refined: `LIVE_TRADING_ENABLED=true` requires `RELAYER_PRIVATE_KEY`, `FEE_ROUTER_PUBKEY`, `WAGENN_MASTER_KEK_HEX`; `AUTHORITY_OPS_ENABLED=true` requires `FEE_ROUTER_PRIVATE_KEY`, `FEE_ROUTER_PUBKEY`.
3. **Check #3 — Jupiter V2 `/build` + `@pm-amm/sdk` Tx Size & ALTs (`PROVEN` via live measurements):**
   - Full single atomic SOL tx (Jupiter + 2 ATAs + rent transfer + `ix.swap`) = **`1,262–1,420` bytes** (> Solana 1,232B limit; 2,028B without ALTs).
   - **Locked Architecture Verdict:**
     - **SOL wagers ⇒ `TWO_TX_IDEMPOTENT`**: Tx 1 Jupiter V2 `/build` SOL → USDC (`703–1,220` bytes with ALTs) + Tx 2 re-quote & pm-AMM `ix.swap` + ATAs + rent (`825` bytes). Crash-safe: if Tx 1 confirms and Tx 2 fails, USDC remains in user DM wallet — retry Tx 2 only, never re-run Tx 1.
     - **USDC-only wagers ⇒ `SINGLE_TX`**: pm-AMM `ix.swap` + 2 ATAs + rent = **`825` bytes** (≤ 1,232B).
   - **Decision `R1` (Journaling within locked 6-table schema):** Use sentinel `trades.pm_amm_tx_sig = 'pending:<uuid>'` on Tx 1 `JUPITER_CONFIRMED`, updated atomically on Tx 2 confirm, with startup reconciliation for `pending:%` rows — avoids adding a 7th table.
   - **Jupiter `/build` & Priority Fee Caveats:** Jupiter returns `SetComputeUnitPrice` only (Wagenn adds simulated `SetComputeUnitLimit`, `1.2×` capped at `1_400_000`). Helius live `high` level hit `950,000` µLamports/CU (and omits `priorityFeeEstimate` when `includeAllPriorityFeeLevels: true`) — parse explicit level (`Medium`) and enforce a hard priority-fee cap (`≤ 200,000` µLamports/CU under `DEV_SAFETY_CAPS`).
   - **Relayer Program Whitelist:** Enforced strictly on **top-level `instructions[].programId` ONLY** (`GV1FM...N16y`, `Tokenkeg...`, `ATokenGP...`, `ComputeBudget...`, `11111111...`, `JUP6LkbZ...`) so route-dependent DEX CPI targets nested inside JUP6 do not false-positive.
4. **SDK Math (`P1-A1`, `PROVEN`):**
   - On-chain `l_zero`, `reserve_yes`, `reserve_no` are `u128` i80f48 fixed-point (`i80f48ToNumber()`); `L_eff(t) = lZero * sqrt(max(0, endTs - nowSecs))` (verified live: `35.03% === 3503 bps`).
   - `estimateSwapOutput` is fee-unaware (2% off input for buys); sells use closed-form `capitalPhi`/`phi` inverse with 2% off curve output (verify sell formula & gross-vs-net `min_output` `R2` via `$0` `simulateTransaction()` in `P1-T2`).

### 2. Open Risks / Next Action
- **`R2` (sell `min_output` gross-vs-net):** To be proven via `$0` `simulateTransaction()` in `P1-T2`.
- **`R3` (Check #5 safe `push` → `migrate` transition):** Retire `db:push --force`, add `db:migrate` / `db:check`, and never blindly run `drizzle-kit migrate` against existing push-created tables without baseline tracking.
- **Next Action:** Dispatch `build-worker` (`P1-B1`–`P1-B4`) and `test-worker` (`P1-T1`–`P1-T2`) for Phase 1 Stage A (`$0` spend).

---

## [2026-12-04] Phase 1 Stage A — Core Mainnet Engine, 5 Mandatory Checks & `$0` Simulation Gate (`PARTIAL` — Stage A `PASS` / Stage B Awaiting Auth & Keys)

### 1. Implementation Completed (`build-worker` `P1-B1`–`P1-B4` + Root-Cause Fixes)
- **`src/config.ts` & `.env.example` (Check #2):** Added `AUTHORITY_OPS_ENABLED` (default `false`), decoupled `FEE_ROUTER_PRIVATE_KEY` from `LIVE_TRADING_ENABLED=true` (hot trade path needs `FEE_ROUTER_PUBKEY` only; authority ops require `AUTHORITY_OPS_ENABLED=true` + `FEE_ROUTER_PRIVATE_KEY` + `FEE_ROUTER_PUBKEY`); exported `MAX_PRIORITY_FEE_MICRO_LAMPORTS_DEV = 200_000`, `MAX_TX_BYTES = 1_232`, `MARKET_ACCOUNT_DATA_SIZE = 443`.
- **`package.json` (Check #5):** Retired `db:push` (zero `--force` anywhere in `package.json`/`src`/`scripts`); added `db:migrate`, `db:check`, and `e2e:canary`.
- **`src/wallet/crypto.ts` (Check #4):** Bun-native `node:crypto` (`crypto`) AES-256-GCM envelope encryption (32B KEK, 12B IV, 16B tag) with `finally { secret.fill(0); kp.secretKey.fill(0); }` scrubbing. Zero native C/Rust npm bindings (`oven/bun:1-alpine` musl safe).
- **`src/wallet/manager.ts` (Check #1 + Check #2 Hot Isolation):** Classic SPL `ACCOUNT_SIZES` (`165/106/145/443/288`), dynamic `<=60s` rent cache, exact integer rent reimbursement formula, SPL-only `CloseAccount` reclaim (never closes non-reclaimable `CommitPosition`/`LpPosition` PDAs), DM wallet provisioning, `$1.00`/`0.01 SOL` floor + `DEV_SAFETY_CAPS` (`$2.00`/`0.03 SOL`/`$10` seed), Helius `getPriorityFeeEstimate` + hard cap, top-level-only Relayer Program Whitelist, `0%`-fee `yesToNo`/`noToYes` sponsorship refusal, `VelocityLimiter` (`5/min`, `40/day`), `<0.25 SOL` balance alert, `IdempotencyGuard` + `sendGuardedTransaction` (≤1,232B + mandatory `simulateTransaction()` gate). Zero reads of `FEE_ROUTER_PRIVATE_KEY`.
- **`src/wallet/authoritySigner.ts` (Check #2 Isolated Authority):** Sole module reading `FEE_ROUTER_PRIVATE_KEY`; enforces `AUTHORITY_OPS_ENABLED=true`, derived pubkey === `FEE_ROUTER_PUBKEY`, `DEV_SAFETY_CAPS`, SOL spend cap, top-level whitelist, dedicated rate limiter, ≤1,232B, `simulateTransaction()`, and idempotency.
- **`src/core/canonical.ts`:** SHA-256 Pyth hash, expiry sanity guard (`seconds`, `>300s`, `≤30d`), `WGN-XXXX` codes, `PREDICT_CREATOR_FEE_BPS = 100n` (1.00%), exact integer 30/10/20/40 split with conservation assertion, thin-market presets & status badges.
- **`src/core/poolCache.ts`:** `Map<marketPda, PoolState>` with `lastAccrualTs`, on-chain accrual reserve scaling (`accrualFactor = min(1, L(now)/L(lastAccrualTs))`), buy via `estimateSwapOutput`, sell via closed-form `capitalPhi`/`phi` + fee-first integer deduction (`fee = (gross*2n)/100n; net = gross - fee`), `< 0.02 ms` quotes, `needsConfirm` triggers (`drift > 200`, `impact > 1000`, `missingAtaCount > 0`).
- **`src/core/jupiter.ts` & `src/core/pmamm.ts` (Check #3):** Direct live Jupiter Swap V2 `/build` (0 bps, ALT hydration, ≤1,232B); `SINGLE_TX` USDC wagers (`749B`) and `TWO_TX_IDEMPOTENT` SOL wagers (`584–1,038B` + `749B`) with `pending:<uuid>` sentinel journaling & `recoverPendingSolWagers` (live Jupiter `solUsdE6` derivation, Tx2-only retry); atomic Drizzle `trades` + 4-bucket `fee_ledger` + `markets` persistence.
- **`scripts/e2e-mainnet-canary.ts`:** `--dry-run` (`$0` spend, live mainnet `simulateTransaction()`) and hard-gated `--live` (`--i-authorize-mainnet-spend` + `LIVE_TRADING_ENABLED=true` + `AUTHORITY_OPS_ENABLED=true` + `DEV_SAFETY_CAPS=true`).
- **`tests/phase0.test.ts` & `tests/phase1.{wallet,canonical,core}.test.ts` (`test-worker`):** Reconciled Check #2 Phase 0 tests and added 105 independent Phase 1 unit/adversarial/5-check/regression tests.

### 2. Defects Caught & Closed at `$0` Spend (Rabbit Hole Loop)
| ID | Defect | Severity | Root Cause & Fix | Disposition |
|---|---|---|---|---|
| **F1** | Creator fee 10× overstated | HIGH | `canonical.ts` used `CREATOR_FEE_SPLIT_BPS.CREATOR` (`1000` bps = 10%) instead of `PREDICT_CREATOR_FEE_BPS = 100n` (1.00%). Fixed & regression-tested (`$100→$1`, `$1→$0.01`). | **`CLOSED`** |
| **F2** | Canary hardcoded `$200/SOL` rent (`744,220n`) | MED-HIGH | Removed `SOL_USD_E6_DEFAULT`; derived live `solUsdE6` from Jupiter `/build` (`~$64.63/SOL` → `300,000n` 2-ATA rent). | **`CLOSED`** |
| **F3** | `recoverPendingSolWagers` hardcoded `$200/SOL` | MEDIUM | Replaced with injected `getSolUsdE6` / live Jupiter `/build` derivation; rejects non-positive prices. | **`CLOSED`** |
| **R2** | Sell/buy quotes off +443%/+53% on stale-accrual markets + 1 µUSDC sell rounding | HIGH | `arch-worker` proved on-chain `swap` accrues first (scaling reserves by `L(now)/L(lastAccrualTs)`) and `min_output` compares **NET** USDC. Added `lastAccrualTs` accrual scaling + fee-first sell rounding (`60,720n` exact on-chain match); both buy and sell now pass live mainnet simulation at **200 bps**. | **`CLOSED`** |

### 3. Independent Stage A Verification (`test-worker`, Final Tree, `$0` Mainnet Spend)
| Command | Tier | Exit | Actual Observed Outcome |
|---|---|---:|---|
| `bun run typecheck` | Static TS | `0` | Zero errors |
| `bun test` | Unit + Adversarial (4 files) | `0` | **139 pass / 0 fail**, 679 assertions (`phase0` 34, `wallet` 46, `canonical` 21, `core` 38) |
| `bun run e2e:canary --dry-run` | Live Read-Only Mainnet + `simulateTransaction()` (`$0` spend) | `0` | **14 PASS / 1 INFO / 0 FAIL**: Genesis match, live `$64.63/SOL`, 2-ATA rent `300,000n`, Jupiter Tx1 `584B` OK, pm-AMM buy (`1,939,555n`) & sell (`60,830n`) @ **200 bps** `749B` OK, `initVault+commit` `565B` OK, `depositLiquidity` `459B` OK, `CloseAccount` `352B` OK, `claimWinnings` `621B` size-verified (`INFO`: no unclaimed winners) |
| `bun run e2e:canary --live` (without auth flag) | Safety Gate Refusal | `1` | Refused cleanly before config/network call |
| Secret-leak regex scan (full dry-run + refusal logs) | Security Hygiene | Clean | **0 hits**; `.env` never read/printed |

**All 5 Mandatory Checks:** Check #1 (`PASS`), Check #2 (`PASS`), Check #3 (`PASS`), Check #4 (`PASS`), Check #5 (`PASS`).

### 4. Status & Smallest Next Action
- **Phase 1 Overall Status:** **`PARTIAL`** — **Stage A (`$0` Simulation Gate) = `PASS`**; **Stage B (`P1-T3` Live `e2e:canary --live`) = `BLOCKED`** pending funded Phase 1 `.env` keys (`WAGENN_MASTER_KEK_HEX`, micro-funded `RELAYER_PRIVATE_KEY`, separate `FEE_ROUTER_PRIVATE_KEY` + `FEE_ROUTER_PUBKEY`) and explicit user authorization to broadcast micro-stake (`$1–$2`) mainnet transactions.
- **Smallest Next Action:** User adds Phase 1 `.env` keys and grants explicit Stage B spend authorization (`--live`), then Neon dispatches `test-worker` (`P1-T3`) to execute `bun run e2e:canary --live` and close Gate 1.

---

## [2026-12-04] Phase 1 Option 1 Upgrade & `F4`/`F5`/`F6` Closures (`PASS` — Stage A Updated, `$0` Spend)

### 1. Summary of Changes
- **Stage B Wallet Audit (`arch-worker`):** Discovered original `--live` executed only one `$1` USDC wager without auto-funding, idempotent USDC ATAs, or market creation. User authorized Option 1 upgrade (`$0` spend).
- **Option 1 Implementation (`build-worker`):** Upgraded `src/wallet/manager.ts` (`buildIdempotentAtaInstruction`, `computeCanaryFundingRequirements`, `ACCOUNT_SIZES.MINT=82`, `METAPLEX_METADATA=607`), `src/core/pmamm.ts` (post-Tx1 `post − pre` USDC delta in `executeSolWager`), and `scripts/e2e-mainnet-canary.ts` (idempotent USDC ATAs for W1/W2/UserA/UserB, upfront `checkRelayerBalance` + fail-fast W1/W2 balance checks, `$5` Commitment Vault 60s/300s with `launchVaultMarket` `payer=W1` keeping W2 `< 0.03 SOL`, auto-funding User A `0.000 SOL` & User B `0.025 SOL` from W1, full Gate 1 lifecycle in `--live`, expanded `--dry-run`).
- **Defects Closed (`test-worker` caught, `build-worker` fixed, `test-worker` independently verified):**
  - **`F4` (`CLOSED`):** Included live `2×82B` mint + `2×607B` Metaplex metadata rent (`9,601,200` lamports) in `relayer.minSolLamports` (`56,750,280` min / `66,750,280` rec).
  - **`F5` (`CLOSED`):** Dynamic User A USDC funding `1_000_000n + userARentReimb + 200_000n` (`$1.50` at `$64.59/SOL`, `$1.94422` at `$200/SOL`).
  - **`F6` (`CLOSED`):** `executeSolWager` reads actual `post − pre` USDC ATA balance delta after Tx 1, subtracts dynamic rent, enforces `$1.00` floor before sizing Tx 2.

### 2. Final Independent Verification (`test-worker`, `$0` Spend)
- `bun run typecheck` → exit **`0`**
- `bun test` → exit **`0`** (**149 pass / 0 fail**, 779 assertions across 4 files)
- `bun run e2e:canary --dry-run` → exit **`0`** (**20 PASS / 1 INFO / 0 FAIL**, `$0` spend; all serialized txs `≤ 1,232B`; W2 budget `5.62M < 30M` cap)
- `bun run e2e:canary --live` (no auth flag) → exit **`1`** (refused before config/network); secret scan **CLEAN (0 hits)**
- Persisted reports updated: `docs/reports/phase_0_report.md`, `docs/reports/phase_1_stage_a_report.md`. Stage B remains held pending user `.env` funding & explicit authorization.

---

## [2026-12-04] Phase 1 Stage B (Gate 1) — Live Mainnet-Beta Canary & Full Lifecycle Closure (`PASS`)

### 1. Live Mainnet-Beta Proof & Reusable 14-Day Market
- **14-Day Reusable Market PDA (Save in `.env` for Phases 2–3):** **`PRIVATE_TEST_MARKET_PDA=DozPPyVJ9tsQhR5AfjDnuVtqfPGFsVifQfsNLpHhm3cw`** (`endTs = 1797626728`, `authority = W2`, `$6.00` LP + `$2.226` volume, OPEN & unresolved for Phase 2–3 debugging).
- **Attempt 7 Confirmed Mainnet Signatures (9/9 landed):**
  - `initializeVault`: `4ZzTMvMjoHbUZ2F4t7WErzuDCj6cBHyNdMrQrmun7uz2DV9ahxpGTDFyfwMbircVsgUDQPwZNcFnnDX3JzTC54wK`
  - `vaultCommit` (`$3 YES + $2 NO`): `2pXTaZyYgC4eqAxRdRhFYwvqhtTxGC5vcigBQMUBuqYD1uFSUCcYhWpVkxbjDESrPPjydzJ1cSpcEb65GwRLShQN`
  - `launchVaultMarket`: `3yDGc3xRLeoT1LcH1K8XoBrJZmARgJ1Q4qmKPKbVJXT3ZdjWj2fS8D2QMtLJ4TgB6jYCrPHkWxZ3gqHBNm9RePmr`
  - `claimCommitter`: `5aG2odjeH4d7FPDxBFPB1jVFKjYurSibAuZSxghpehwtDAzUDVcgAXGk1ruQ2G89R6aJKWdZg6sw7r1wHXg5abJZ`
  - Co-Host `depositLiquidity` (`$1.00`): `2Rmg34gPx6LhchfuRPSdhgKE95p7JWQKGKLr5fCms6bYmzKEDavYuMCLSsPmJv1g5e7sQuNmeDxjtghaUzgcdKGk`
  - User A Gasless USDC Wager (`$1.00` + `$0.30` 2-ATA rent): `4z4a4KtLuTpjr9yCqPaYSqZBc7htixEtmvY7xLy6JmBc7B1awZLxCd63ysWH8UTjjQPZdWifiXSDHyMQ229CYFk4`
  - User B Outcome ATAs: `5AGBQLpeDc6e7XhsYJdhWYz8TTDQoj3dFzk2twbMjPWtY98u2UWR75iL4BnhhSsuaVs99XZLHW8n5po3r1BJU9Sz`
  - User B SOL Wager Tx 1 (Jupiter V2 `0.02 SOL → USDC`): `5qkyPzixjUnUqattHvxoa3Ufz5SWaWa98tX62wXUnrEZoFoGEXzY1ukW5GPsQTLiAbHBeVf7Fx11SCWfVbonUHC1`
  - User B SOL Wager Tx 2 (pm-AMM): `2hhtZMBayZfipa6hoS1JwD6h1f7YRV9y9i5gFsRp4esxD5Lo5Jwp4e7Eaw2JefA75QmXVD7FNxL72Dd2CWaQVKB7`
- **Additional Live Mainnet Lifecycle Proofs (Prior Stage B Runs):**
  - Idempotent 4-ATA USDC Setup (`5uFJ9JLQ...`), Vault 1:1 `$5.00` Refund (`2MDpqBsr...`), Authority `resolveMarket` (`2ahyQu8y...`), Post-Resolution LP Settlement `claimLpResiduals + claimWinnings` (`5PtB38Z2...` `+$5.417157` on `HwoBe...`; `2CKmxgWJ...` `+$4.999999` on `9248...`), and User A `claimWinnings` + Atomic ATA Close (`6BCNeDqR...` `+$1.562840` + `+2,976,880` lamports).

### 2. Live Defects Discovered & Closed During Stage B
- **Landing Hardening (`CLOSED`):** Post-sim fresh blockhash + `broadcastAndConfirmIdempotent` (2s dual Helius+OrbitFlare same-sig rebroadcast) + `25k` µLamport priority floor.
- **Keypair Aliasing (`CLOSED` — CRITICAL):** `Keypair.fromSecretKey(bytes)` aliased buffer zeroed in `finally` → fixed with `Uint8Array.from(bytes)` copy + local Ed25519 `assertValidTransactionSignatures(tx)` guard pre-broadcast.
- **Vault Duration (`CLOSED`):** `300s` left `298s < 300s` at launch (`InvalidDuration 6012`) → upgraded to `14d` (`1,209,600s`) reusable market with non-hanging keep-open handling.
- **`F12`–`F14` (`CLOSED`):** Scaled `lp_shares_raw` via `raw >> 48n` (no int8 overflow, no schema migration), inserted `markets` row before `claimCommitter`/LP persistence, added `+20M` Metaplex creation fee + `650,240` W2 reserve.
- **`F15`–`F16` (`CLOSED`):** Replaced post-resolve `withdrawLiquidity` (`MarketAlreadyResolved 6000`) with `claimLpResiduals + claimWinnings` and removed duplicate `CloseAccount` (program closes ATAs atomically).
- **`F17` (`CLOSED`):** Added `fetchSizedJupiterBuild` (`maxAccounts=32` + automatic `onlyDirectRoutes=true&maxAccounts=20` fallback) keeping Jupiter Tx1 strictly `≤ 1,232 B`.
- **`F18` (`CLOSED`):** Added transactional `COUNT(DISTINCT user_id)` → `markets.unique_traders` inside `finalizePendingSolWager` and reconciled `DozPPy...` to `unique_traders = 2`.

### 3. Final Verification & Balances
- **Final `$0` Sweep (`test-worker`):** `bun run typecheck` exit `0`, `bun test` **164 pass / 0 fail** (849 expects), `bun run e2e:canary --dry-run` **22 PASS / 1 INFO / 0 FAIL** (exercising live `DozPPy...`), secret scan **CLEAN**.
- **Postgres (`DozPPy...`):** `status=LIVE`, `unique_traders=2`, `volume_usdc_e6=2,226,497`, `lp_shares_raw=6,000,002`, `0` `pending:%`, `fee_ledger` 100% conserved (`10,000 == 10,000` & `12,264 == 12,264`).
- **Final Wallet Balances:** W1 = `0.063357 SOL` / `$3.517256 USDC`; W2 = `0.004777 SOL` / `$0.032265 USDC`; User A = `0.002977 SOL` / `$0.462840 USDC`; User B = `0.005000 SOL` / `$0.000000 USDC`.
- **Verdict & Persisted Report:** **Phase 1 / Gate 1 = `PASS`**. Persisted report saved at `docs/reports/phase_1_report.md`.
- **Next Continuation Action:** User saves `PRIVATE_TEST_MARKET_PDA=DozPPyVJ9tsQhR5AfjDnuVtqfPGFsVifQfsNLpHhm3cw` in `.env`, commits verified Phase 0 + Phase 1 baseline to Git, and authorizes Phase 2 (Telegram Bot API 10.3 ephemerals, Helius WS listener, 3-tier `cardBroadcaster`, Hono `/metrics`).

---

## [2026-12-05] Phase 2 Stage A — Telegram Bot (10.3 Ephemerals), DM Wallet Import, Helius WS, 3-Tier Broadcaster & Hono Web Server (`PARTIAL` — Stage A `PASS` at Hard Pause / Stage B Awaiting TG Token & Auth)

### 1. Objective, Scope & Locked Decisions (`D1`–`D3`)
- **Sources of Truth:** `docs/wagenn_blueprint.md` (v2.2), `docs/TASK.md` (§7 Phase 2 locked requirements).
- **Spend & Safety:** Strictly **`$0.00`** mainnet spend (`LIVE_TRADING_ENABLED=false`, `AUTHORITY_OPS_ENABLED=false`). Hard pause enforced at Gate 2 after Stage A.
- **Decisions Locked:**
  - **`D1`:** `scripts/verify-phase0.ts` remains Phase-0-only; `.env.example` kept in exact parity with `EnvSchema` (`TG_MODE`, `ADMIN_TG_CHAT_ID`).
  - **`D2`:** Helius WS updates `poolCache` + `markets.yes_price_bps` only (`markets.pool_usdc_e6` remains the trade/LP cumulative tally).
  - **`D3`:** `/wager` authority orchestration isolated in `src/bots/authorityOps.ts` (zero `authoritySigner` imports in `src/core/*` or `src/wallet/manager.ts`; zero `FEE_ROUTER_PRIVATE_KEY` / `RELAYER_PRIVATE_KEY` / `WAGENN_MASTER_KEK_HEX` identifiers in `src/bots/*`, `src/workers/*`, `src/web/*`).
  - **Phase 3 Discord Prep Locked:** Discord deferred to Phase 3 (`discord.js@14.28.1` `ModalBuilder`-only `flags: MessageFlags.Ephemeral` key import); Phase 2 DB/wallet bindings, `cardRenderer`, and `cardBroadcaster` stay platform-agnostic with **zero schema migrations**.

### 2. Implementation & Files Changed
- **Grounding (`arch-worker`, `P2-A1`–`P2-A4`):** Verified `@grammyjs/types@5.2.0` (`ephemeral_message_id` returned while `message_id === 0`; `deleteEphemeralMessage` requires `{ chat_id, receiver_user_id, ephemeral_message_id }`; `replace_callback_query_message: false`; `is_ephemeral: true`), 24B max `callback_data` (`≤ 64B`), and live `$0` 443B `Market` decode on `DozPPy...`.
- **Implementation (`build-worker`, `P2-B1`–`P2-B5` + Remediation):**
  - Modified: `.env.example`, `src/config.ts` (`TG_MODE`, `ADMIN_TG_CHAT_ID`), `src/core/poolCache.ts` (`POOL_STALE_MS=15_000`, `isPoolStale`, `priceBpsFromPoolState`, `getPoolCacheStatus`), `src/wallet/manager.ts` (equal Generate + Import Existing: Base58 64B, Solana CLI JSON array, `.json` buffer ≤4096B; unaliased `Uint8Array.from` copies; `finally .fill(0)` scrub; DB + app-level duplicate-pubkey & overwrite guards; sole `WAGENN_MASTER_KEK_HEX` reader), `src/index.ts` (unified Phase 2 boot + flag-gated `authorityOps`/`executeWager`).
  - Created: `src/bots/cardRenderer.ts`, `src/bots/confirmNonce.ts`, `src/bots/authorityOps.ts`, `src/bots/telegram.ts`, `src/workers/heliusListener.ts`, `src/workers/cardBroadcaster.ts`, `src/web/server.ts`.
- **Verification & Tests (`test-worker`, `P2-T1`–`P2-T2`):** Created `tests/phase2.{wallet,card,workers,telegram,web}.test.ts` (153 tests including logger-spy secret-leak tests) and `scripts/verify-phase2.ts`.

### 3. Independent Review Defects Closed & Residuals
- **Closed (`CLOSED` with regression tests):** `H1` (`/join` card send + `card_message_id` persistence + `reply_markup` in broadcaster `editMessageText`), `H2` (flag-gated `index.ts` wiring), `H3` (SOL callback encoding + `[ 🪙 Switch SOL/USDC ]` `t:<nonce>` toggle), `H4` (operator authorization gate on `/wager`), `M1` (`pendingImport` DM gate preventing ordinary DM deletion), `M2` (`connectTimeoutMs` non-hanging WS `start()`), `M3` (broadcaster interval `.catch()` + self-healing `is_dirty`), `M4` (`Content-Length` + streaming 1 MiB `/webhook/tg` cap), and 4 Low items.
- **Open Residuals (Explicitly Recorded):** `M5` partial (`/withdraw` execution flow & Tier 1 Co-Host `depositLiquidity` call), `H4` production wiring note (`ADMIN_TG_CHAT_ID` must equal operator user ID for `/wager`; fails closed if group ID), cosmetic `formatUsdc` 2-decimal truncation, and idle-market live `accountNotification` caveat (proven via `accountSubscribe` ack + 38 `slotNotification`s + live `getAccountInfo` 443B decode).

### 4. Exact Validation Commands & Outcomes (Final Tree, `$0` Spend)
- `bun run typecheck` → exit **`0`**
- `bun test` → exit **`0`**, **317 pass / 0 fail**, 1,575 assertions (164/164 Phase 0+1 zero regression + 153 Phase 2)
- `LIVE_TRADING_ENABLED=false AUTHORITY_OPS_ENABLED=false bun run scripts/verify-phase2.ts --stage-a` → exit **`0`**, **13 PASS / 0 FAIL / 0 SKIP** (`$0` spend)
- `git diff --exit-code src/db/schema.ts` → exit **`0`** (zero schema drift)
- Static blast-radius & secret/PII scan → **CLEAN (0 hits)**

### 5. Status & Smallest Next Action
- **Phase 2 Overall Status:** **`PARTIAL`** — **Stage A = `PASS` (Hard Pause Enforced)**; **Stage B (`P2-T3`) = `BLOCKED`** pending Phase 2 `.env` Telegram credentials (`TG_BOT_TOKEN`, `TG_WEBHOOK_SECRET` + `PUBLIC_BASE_URL` or `TG_MODE=polling`, `PRIVATE_TEST_MARKET_PDA=DozPPy...`), a private Telegram test group, and explicit user authorization.
- **Persisted Report:** `docs/reports/phase_2_report.md` (zero `SKILL_DRIFT`; 100% skills loaded via `skill` tool).
- **Smallest Next Action:** User reviews `docs/reports/phase_2_report.md`, decides whether to close `M5` (`/withdraw` + Co-Host `depositLiquidity`) pre-Stage-B, adds Phase 2 Telegram `.env` vars, and explicitly authorizes Stage B (`P2-T3`).

---

## [2026-12-05] Phase 2 Pre-Stage B Fixes — DB Constraint Proof, `M5` Closure & `H4` Hardening (`PASS` at `$0` Spend — Ready for Stage B Checklist)

- **DB Constraint Verified Live (`PROVEN`):** Queried live Railway Postgres `pg_constraint` & `pg_indexes` on `users` — confirmed **`users_wallet_pubkey_unique`** (`UNIQUE (wallet_pubkey)` + backing btree unique index), alongside `users_tg_id_unique` & `users_discord_id_unique`. Zero schema migration needed.
- **`M5` (`CLOSED`):** Added `validateWithdrawalRequest` + flag-gated `executeUserWithdrawal` (`src/wallet/manager.ts`), DM-only `/withdraw <USDC|SOL> <amount> <destination>` (`src/bots/telegram.ts`), and flag-gated `executeDepositLiquidity` (`src/core/pmamm.ts`) wired into `/join <code> cohost [amount]` (fail-closed: only promotes to `CO_HOST` + `adminFeeUnlocked=true` on `{ executed: true, signature }`). Fixed `src/index.ts` `depositLiquidity` user lookup (`eq(users.id, request.userId)` UUID lookup caught by `test-worker`).
- **`H4` (`CLOSED`):** Preserved `ADMIN_TG_CHAT_ID`, added optional `ADMIN_TG_USER_IDS` (`src/config.ts`, `.env.example`), and wired `resolveOperatorUserIds(config)` at boot in `src/index.ts` (positive `ADMIN_TG_CHAT_ID` fallback; negative group chat ID emits boot warning and fails closed on `/wager`).
- **Final Pre-Stage B Verification (`$0` Spend):** `bun run typecheck` exit `0`; `bun test` **341 pass / 0 fail** (1,629 assertions across 9 files: 164/164 Phase 0+1 + 177 Phase 2); `LIVE_TRADING_ENABLED=false AUTHORITY_OPS_ENABLED=false bun run scripts/verify-phase2.ts --stage-a` **13 PASS / 0 FAIL / 0 SKIP**; `git diff --exit-code src/db/schema.ts` exit `0`; blast-radius & secret/PII scan **0 hits**. Updated `docs/reports/phase_2_report.md`.
- **Status:** Hard pause held before Stage B (`P2-T3`); no git commit yet per user instruction. Ready for Stage B-1 (`$0` live Telegram polling/DM/ephemeral checks) followed by user-authorized Stage B-2 (`LIVE_TRADING_ENABLED=true` micro-stakes on `DozPPy...`).

---

## [2026-12-05] Phase 2 Stage B (Gate 2) — Live Telegram Bot API 10.3 Ephemerals, Gasless USDC & SOL Mainnet Wagers (`PASS`)

- **Live Stage B-1 (`$0` Spend) & Stage B-2 (User-Authorized `LIVE_TRADING_ENABLED=true`, `AUTHORITY_OPS_ENABLED=false`, `DEV_SAFETY_CAPS=true`) on `WGN-WRVY` (`DozPPyVJ9tsQhR5AfjDnuVtqfPGFsVifQfsNLpHhm3cw`):**
  - **Step 1 — Gasless (`0.000 SOL`) `$1.00 USDC` Wager (`BUY_NO` + `$0.30` 2-ATA Setup):** `5iFwCpwBZoXfjTmS4eGzHCRUZbdFTsybNtGWs2AqiF9TftTaaVuh72mr2tQapnqQgTkLXABpV6XSrumb1HTw9xsY` (`source_chat_id: -1005721327954`, `yes_price_bps: 7095 → 6128`, `fee_ledger: 10,000 == 10,000`, live Helius WS → `cardBroadcaster` in-place edit `< 5s`).
  - **Step 2 — `0.017880 SOL` → `$1.020402 USDC` Wager (`BUY_YES`, `$0.00` Repeat-User ATA Rent):** Tx 1 Jupiter V2 `CGBDHPA3uKiUEEYC1gXcVuvqTUdG5CyU7Cfm41W7HicBYzdGhXXPmwMqN7TJDYVerPWJpvSNRkYBbb4Z6nNfLff` + Tx 2 pm-AMM `5t3Y1fSsEKn4cKBEA6tPyFwh8pgcApBJfce5XxTYGN6NGHXqWV23QKxZrAiRD8FiHpTNUEjYMFMLzcgnF41QALWs` (`yes_price_bps: 6128 → 6663`, `fee_ledger: 10,204 == 10,204`, `0` `pending:%` sentinels, `card_message_id: 26` updated in-place `is_dirty: false`).
- **Stage B Live Fixes & Final SOL Hardening Closed (`bun test`: `356 pass / 0 fail`, 1,680 assertions; `typecheck` exit `0`; `verify-phase2 --stage-a` `13/13 PASS`):**
  - Fast-fail confirm callback + `meta.chatId` fallback + `try/catch` DM receipt; `slotSubscribe` WS heartbeat + post-reconnect `syncedMarkets` + on-demand `refreshMarketState`; swap-vs-LP `pool_usdc_e6` separation + `markLpPositionWithdrawn` + per-market `/api/metrics` `poolUsdcE6`/`volumeUsdcE6` + `WGN-WRVY` reconciled to `pool_usdc_e6 = 6000000`; ATA rent disclosure in ephemeral quotes + pre-simulation balance checks + structured `consoleLogger`; **Pre-Tx 1 Jupiter floor guard (`assertPreTx1SolWagerFloor`)** validating quoted + slippage-adjusted min output minus ATA rent before Tx 1 so SOL is never stranded; **first-market ATA rent + `+3%` buffer** on `USDC → SOL` toggle. `.env` reset to `LIVE_TRADING_ENABLED=false` & `AUTHORITY_OPS_ENABLED=false`.
- **Final Live `/api/metrics` & Postgres:** `walletCount=4`, `tradeCount=5`, `syndicatedChatCount=1`, aggregate `volumeUsdcE6="5.246899"`, `WGN-WRVY` `poolUsdcE6="6.000000"`, `volumeUsdcE6="4.246899"`, `unique_traders=3`; temporary local daemon (`PID 863177`) stopped cleanly.
- **Verdict & Persisted Report:** **Phase 2 / Gate 2 = `PASS`**. Persisted report updated at `docs/reports/phase_2_report.md`.
- **Smallest Next Action:** Commit verified Phase 2 baseline to Git (when user says go) and begin **Phase 3** (Pyth Hermes v2 auto-resolver + `discord.js@14.28.1` `ModalBuilder`-only `MessageFlags.Ephemeral` cross-platform sync on `DozPPy...`).

---

## [2026-12-05] Phase 2.5 — Telegram UX Polish (Pattern C Hybrid DM + Mobile-Safe Cards) — `PASS` at `$0` Spend

- **Objective / scope:** Pre-Phase 3 Telegram-only UX polish at **strict `$0.00` mainnet spend** (`LIVE_TRADING_ENABLED=false`, `AUTHORITY_OPS_ENABLED=false`): 5-state DM reply/inline state machine, safe wallet delete/unbind, mobile-safe group/ephemeral cards. No `src/db/schema.ts` change and no on-chain/provider/metrics contract change.
- **Baseline:** Pre-existing Phase 0/1/2 suite green (351 tests before Phase 2.5 additions); working tree carried `arch-worker`/`build-worker` Phase 2.5 edits in `src/bots/telegram.ts`, `src/bots/cardRenderer.ts`, `src/wallet/manager.ts`, `src/index.ts`, `src/workers/cardBroadcaster.ts`.
- **Locked decisions implemented (`D1`–`D7`):**
  - `D1` Pattern C Hybrid: reply keyboards for DM navigation; inline keyboards only on the separate Wallet Card / warning / quote cards — **single `reply_markup` per message**.
  - `D2` Persistent DM trays: `NO_WALLET` (Generate/Import only), `IMPORT_PROMPT` (`← Cancel` + `input_field_placeholder`, 5-min TTL), `WALLET_HOME` (3×2 tray), all with `is_persistent: true` + `resize_keyboard: true`.
  - `D3` Safe deletion (`deleteOrUnbindUserWallet`): DELETE only when zero trades + zero LP; otherwise UPDATE-unbind `wallet_pubkey`/`enc_*`/`username` plus **`tg_id`/`discord_id` (`unbindIdentity` defaults to `true`)** while retaining the row, so re-onboarding creates a fresh `users` row without mixing historical trades into `/portfolio`; active LP → `WalletDeletionError("WALLET_HAS_ACTIVE_LP")`; optimistic `expectedWalletPubkey` → `WALLET_STATE_CHANGED`; missing → `WALLET_NOT_FOUND`; zero secret logging.
  - `D4` `EXPORT_CONFIRM`: warning card → strip buttons via `editMessageReplyMarkup({ inline_keyboard: [] })` → `<tg-spoiler>KEY</tg-spoiler>` (no nested `<code>`) + `🗑 Delete Now`; 30s scheduled delete.
  - `D5` `DELETE_CONFIRM`: live USDC+SOL balances, Export-First/Confirm-Delete/Cancel, single-use nonce, confirm → `deleteWallet` → `NO_WALLET` tray.
  - `D6` Mobile-safe cards: 2-line odds (`🟢 YES n% · 🔴 NO n%` + 12-block bar), `buildCardButtons` ≤2 buttons/row, labels ≤14 chars, styles `primary|success|danger`, Wallet Card `copy_text`.
  - `D7` Group/ephemeral overflow: 2-row quote (`[Confirm][Cancel]` + `[Switch to SOL/USDC]`), no redundant `/join` mirror chatter below the card.
- **Validation (exact, final tree):** `bun run typecheck` exit `0`; `bun test` **378 pass / 0 fail**, 1,836 assertions across 9 files (169 Phase 0/1 + 209 Phase 2/2.5); `LIVE_TRADING_ENABLED=false AUTHORITY_OPS_ENABLED=false bun run scripts/verify-phase2.ts --stage-a` **13 PASS / 0 FAIL / 0 SKIP**; `git diff --exit-code src/db/schema.ts` exit `0`; blast-radius (incl. `src/index.ts`), `editMessageText`-free, and secret/PII scans **0 hits**.
- **Files changed by `test-worker` (this phase):** `tests/phase2.wallet.test.ts` (delete/unbind suite), `tests/phase2.card.test.ts` (`formatOddsBarLines`/button bounds), `tests/phase2.telegram.test.ts` (5 DM states + stale guards + zero-leak + quote/join), `tests/phase1.core.test.ts` (2.5 regression additions), `docs/TASK.md`, this memory file, and `docs/reports/phase_2_5_report.md`. No `src/*` edits by test-worker.
- **Findings / limitations:** `build_memory_keeper` was **not** loadable through the OpenCode `skill` tool this turn (permission denied); its canonical Markdown was read directly and applied. No live Telegram server was restarted; UI visual inspection remains a `$0` `TG_MODE=polling` follow-up. No git commit/push performed.
- **Status & next action:** **Phase 2.5 = `PASS`** (`$0`). Next: visual inspection via `$0` `TG_MODE=polling`, then user-authorized commit/Phase 3.

---

## [2026-12-05] Phase 2.5 Refinement Pass — Export Spoiler/Portfolio/Card Redesign/Refresh (`P2.5-B3` + `P2.5-B4` + `P2.5-T2`, `PASS` at `$0`)

- **Objective:** Final pre-Phase-3 Telegram UX refinement at **`$0.00`** (`LIVE_TRADING_ENABLED=false`, `AUTHORITY_OPS_ENABLED=false`); no `src/db/schema.ts` or provider/metrics changes.
- **B3 (DM refinements):** Export Private Key is `<tg-spoiler>KEY</tg-spoiler>` only (zero `<code>`), Row 1 `[📋 Copy Private Key]` via `copy_text` + `[🗑 Delete Now]` (`style: "danger"`), 30s auto-delete. Shared `formatPortfolioText` (Line 1 live USDC+SOL + USD total; Open/Closed positions incl. 0-count `None`) used by DM `/portfolio` and Group ephemeral `📊 Portfolio` with zero-leak fallback.
- **B4 (group card/actions):** `Powered by Wagenn Markets`, `Creator:`, `Co-host:` (`unclaimed` or claimed), HTML-escaped names/titles, no Beta caution, `🔥 HOT` via `HOT_MARKET_THRESHOLDS`/`isHotMarket`, 2-line 12-block odds, compact `$K/$M` Volume/Live Pool, `Mirrors:`, `Traders:`, `Dd Hh Mm` Ends, `Place your wagers`. `buildCardButtons` removes Asset; Row 1 `[🟢 YES $1][🔴 NO $1]`, Row 2 `[📊 Portfolio][🔄 Refresh]`, Row 3 `[🔗 Co-Host]` only when `!isCohosted`. `r:<CODE>` refreshes state/card immediately (ignores `400 message is not modified`, ~3s per-chat debounce). Co-Host `/join` re-renders `Co-host: @...` and hides the Co-Host button.
- **Tests/docs (`test-worker`):** aligned 13 superseded assertions; added 11 refinement tests (3 card, 8 Telegram), bringing final **389 pass / 0 fail / 1,875 assertions** across 9 files (169 Phase 0/1 + 220 Phase 2/2.5). Updated `docs/TASK.md` (`P2.5-B3/B4/T2` `[x]`, Phase 2.5 `PASS`), `docs/reports/phase_2_5_report.md`, and this entry.
- **Validation:** `bun run typecheck` exit `0`; `bun test` **389/0** (1,875 assertions); `verify-phase2 --stage-a` **13/13 PASS** (`$0`; live metrics `wallets=5 markets=2 trades=5 vol=5.246899`); `git diff --exit-code src/db/schema.ts` exit `0`; blast-radius + `editMessageText`-free + secret/PII scans **0 hits**.
- **Limitations / next:** no git commit/push; no server restart; live Telegram visual pass remains a `$0` `TG_MODE=polling` follow-up. `build_memory_keeper` was loaded via canonical disk fallback (skill-tool permission denied). **Status: Phase 2.5 = `PASS`.**

---

## [2026-12-05] Phase 3 Stage A — Pyth Auto-Resolver & Cross-Platform Discord Sync (`PARTIAL` — Stage A `PASS` at Hard Pause / Stage B Awaiting Discord+Pyth Keys & Auth)

### 1. Objective, Scope & Locked Decisions
- **Sources of Truth:** `docs/wagenn_blueprint.md` (v2.2), `docs/TASK.md` (§9 Phase 3 + 4 explicit requirements).
- **Spend & Safety:** Strictly **`$0.00`** mainnet spend (`LIVE_TRADING_ENABLED=false`, `AUTHORITY_OPS_ENABLED=false`, `PYTH_RESOLVER_ENABLED=false`, `DEV_SAFETY_CAPS=true`). Zero `src/db/schema.ts` changes.
- **Decisions Locked:**
  - **`F1`:** DB `price_operator` enum is `ABOVE|BELOW` (no schema change); locked exact integer tie semantics: `ABOVE` → `YES` iff `comparePythToStrikeE6 >= 0`; `BELOW` → `YES` iff `< 0`.
  - **4 Explicit Requirements Verified `PASS`:** (1) `interaction.showModal(...)` immediately on Discord Import Key click before DB/RPC, never after `deferReply()`; (2) `@pythnetwork/hermes-client@3.1.0` `accessToken` (`Authorization: Bearer`), fixed public `resolution_proof_url` (`https://hermes.pyth.network`), `PYTH_API_KEY` redaction on logs/errors, and thin `PriceOracleProvider` interface; (3) Phase 2.5 UX parity on `renderDiscordMarketCard`, Discord `/wallet`, and `/portfolio` (Creator `"Wagenn"`, Co-host `"unclaimed"`, hide Co-Host when `isCohosted`, zero Beta/Asset/Relayer-balance text, shared markdown Portfolio formatter); (4) `DiscordBroadcasterAdapter` checks **BOTH** `ChannelType.GuildAnnouncement` **AND** `MessageFlags.Crossposted` (`20022` guard) plus `card_created_at > 1h` forced Idle 60s (`30046` guard).

### 2. Implementation & Files Changed
- **Modified:** `.env.example`, `src/config.ts` (`ADMIN_DISCORD_USER_IDS`, `PYTH_POLL_INTERVAL_MS`), `src/bots/authorityOps.ts` (`resolveMarketWithAuthority`, shared `resolveSocialMarket`), `src/bots/cardRenderer.ts` (`renderDiscordMarketCard`, `formatPortfolioText` `markup: "markdown"`), `src/bots/telegram.ts` (`/resolve <code> YES|NO`), `src/workers/cardBroadcaster.ts` (`cardCreatedAtMs`, `DiscordBroadcasterAdapter`, `classifyDiscordEditError`), `src/web/server.ts` (`phase: 3`, `discordReady`, `pythResolverEnabled`), `src/index.ts`, `docs/TASK.md`.
- **Created:** `src/workers/pythResolver.ts`, `src/bots/discord.ts`, `tests/phase3.{pyth,discord,broadcaster,resolve}.test.ts` (100 new tests), `scripts/verify-phase3.ts` (`18/18 PASS`), `docs/reports/phase_3_report.md`.

### 3. Independent Review Defects Closed & Residuals
- **Closed (`CLOSED` and independently re-verified by `test-worker`):** `H1` (Discord card edits now update `{ content, embeds, components }` with Discord markdown body), `M1` (dry-run/simulation `sent === false || !signature` never mutates Postgres `status = "RESOLVED"`), `M2` (`10003 Unknown Channel` coded REST errors propagate → `CHAT_GONE` prune), `M3` (Discord `/wager` wired to operator allowlist + `AUTHORITY_OPS_ENABLED` + `authorityOps`), `L1` (`discordReady` uses `client.isReady()`), `L2` (Discord `/wallet` calls `deferReply` before DB lookup).
- **Non-Gating LOW Residuals (`OPEN`):** `L3` (standalone Telegram `/resolve` fallback omits `connection`; runtime `index.ts` supplies it), `L4` (Discord card edit duplicates `content` + embed description; cosmetic — recommend `content: ""` before Stage B live UX).

### 4. Exact Validation Commands & Outcomes (Final Tree, `$0` Spend)
- `bun run typecheck` → exit **`0`**
- `bun test` → exit **`0`**, **500 pass / 0 fail**, 2,258 assertions across 13 files (400 pre-existing + 100 Phase 3)
- `LIVE_TRADING_ENABLED=false AUTHORITY_OPS_ENABLED=false PYTH_RESOLVER_ENABLED=false bun run scripts/verify-phase3.ts --stage-a` → exit **`0`**, **18 PASS / 0 FAIL / 0 SKIP**
- `git diff --exit-code src/db/schema.ts` → exit **`0`**
- Blast-radius & secret/PII scans → **0 hits**; `.env` ignored & untracked.

### 5. Status & Smallest Next Action
- **Phase 3 Overall Status:** **`PARTIAL`** — **Stage A = `PASS` (Hard Pause Enforced)**; **Stage B (`P3-T3`) = `BLOCKED`** pending `PYTH_API_KEY`, `DISCORD_BOT_TOKEN`, `DISCORD_APP_ID`, `DISCORD_GUILD_ID` in `.env` and explicit user authorization.
- **Persisted Report:** `docs/reports/phase_3_report.md` (zero `SKILL_DRIFT`; 100% skills loaded via `skill` tool).
- **Smallest Next Action:** User reviews `docs/reports/phase_3_report.md` (optionally deciding on `L4` `content: ""`), provisions Phase 3 `.env` credentials (`PYTH_API_KEY`, `DISCORD_BOT_TOKEN`, `DISCORD_APP_ID`, `DISCORD_GUILD_ID`), and grants explicit Stage B authorization for live TG ↔ Discord sync + short-expiry `PRICE_PYTH` auto-resolution.

---

## [2026-12-06] Phase 3 Stage B (Gate 3) — Live Cross-Platform TG ↔ Discord Sync & Pyth Hermes Auto-Resolution (`PASS`)

### 1. Objective & Scope
- **Sources of Truth:** `docs/wagenn_blueprint.md`, `docs/TASK.md` §9, `docs/reports/phase_3_report.md`.
- **Authorized:** explicit Stage B micro-stake under `DEV_SAFETY_CAPS=true`; total consumed spend cap ≈ `$5.00`.
- **Environment:** live credentials loaded in `.env` (never read/printed; boolean presence checks only); all live flags passed via ephemeral process-env overrides; `.env` untouched and safe at rest.
- **Baseline:** `HEAD 32f1e0d` (Phase 3 Stage A + L3/L4 polish committed), 500/500 tests green, verifier 18/18.

### 2. Live Evidence (Mainnet-Beta)
- **`$0` smoke:** authenticated Pyth SOL $56.0488 / BTC $42,851.78; key-free proof URLs; Discord `wagenn_bot#3486` ready; guild commands `[join, portfolio, resolve, wager, wallet]`; `/health` phase 3 + `discordReady` + `pythResolverEnabled`; clean shutdown; log scan clean.
- **First canary (proved chain; 2 failures):** market `WGN-5J88` (`59bXQFZWagBZkczFnHfCX1VwuJiSxKhevEyKPGT3CZiq`) created for `33,995,320` lamports (tx `22jttPRu…`); `$1.00` wager (`52JDoAcH…`); engine resolver auto-resolved `NO` (Pyth $55.9802 < $56; tx `36GQ1VuD…`) with on-chain `winningSide=2` and key-free proof; fee ledger conserved. Failures: `D1` (no `last_activity_at` refresh → IDLE, 468 bps < 500, no ≤5s reprice) and `D2` (`statusBadge()` dead code → no RESOLVED/winner on cards).
- **Remediation (`build-worker`):** `D1` refresh `last_activity_at` for all market syndications on WS/trade persistence; `D2` render `statusBadge()` + winner in TG/Discord bodies, hide wager prompt/bet buttons on terminal statuses; `D3` `MARKET_CREATION_MAX_SOL_LAMPORTS = 40_000_000n` (measured 33,995,320) opt-in for `initializeMarket`. `tests/phase3.remediation.test.ts` added 14 tests.
- **Re-check PASS:** `$1.00` funding (tx `4VTpJ1tm…`) + `$1.00` wager (`3PiTaaY7…`); natural non-forced sync **TG 66 ms / Discord 552 ms** (≤5000); resolved cards re-render **TG 1284 ms / Discord 2047 ms** with `✅ RESOLVED · Winner: NO`; single embed/no duplicate; fee ledger conserved; 0 pending; `anySecretLeak=false`.
- **Spend:** market rent ≈ `$1.91` + two `$1.00` wagers + ~65k lamports fees ≈ **`$3.91`** (≤ `$5.00`); internal relocations `$1.35 USDC` + `0.031 SOL` remain in project wallets.

### 3. Verification (Final Tree)
- `bun run typecheck` → exit `0`
- `bun test` → **514 pass / 0 fail**, 2,339 assertions, 14 files
- `bun run scripts/verify-phase3.ts --stage-a` (no overrides; at-rest flags) → **18 PASS / 0 FAIL / 0 SKIP**, `LIVE_TRADING_ENABLED=false`, `AUTHORITY_OPS_ENABLED=false`, `PYTH_RESOLVER_ENABLED=false`, `DEV_SAFETY_CAPS=true`
- `git diff --exit-code src/db/schema.ts` / `package.json` → exit `0`
- Blast-radius & secret/PII scans → **0 hits**; `.env` ignored & untracked

### 4. Status, Residuals & Next Action
- **Phase 3 / Gate 3:** **`PASS`** (bounded to the live scenario; live-evidence caveats recorded in `docs/reports/phase_3_report.md` §6–§7).
- **Closed findings:** `L3`, `L4`, `D1`, `D2`, `D3` all `CLOSED`. No open in-scope Stage B defect remains.
- **Non-gating notes:** post-settlement actual-spend enforcement still relies on the truthful declared budget (40M lamports); `<100 bps` HOT moves still do not flush (existing delta gate).
- **Smallest Next Action:** begin **Phase 4** — Railway Hobby production deploy (App Sleeping OFF), `DEV_SAFETY_CAPS=false` public launch flip, and live mainnet traction push; no git push performed yet.

---

## [2026-12-06] Phase 3.5 — Unified TG ↔ Discord UX, Hybrid Stake Ticket, Command Parity & D1–D17 Remediation (`PASS` at `$0`)

### 1. Objective & Scope
- **Sources of Truth:** `docs/wagenn_blueprint.md` (v2.2 + user-authored v2.3 Phase 6), `docs/TASK.md`, `docs/reports/phase_3_report.md` §8.
- **Guardrails:** strict `$0` (`LIVE_TRADING_ENABLED=false`, `AUTHORITY_OPS_ENABLED=false`, `PYTH_RESOLVER_ENABLED=false`); `.env` never read/touched; zero drift on `src/db/schema.ts`, `package.json`, `src/workers/cardBroadcaster.ts`; `docs/wagenn_blueprint.md` preserved (user-authored v2.3 Phase 6 X-spec, excluded from commit).
- **Grounding (`arch-worker`, read-only, zero `SKILL_DRIFT`):** `editEphemeralMessageText` exists in grammY 1.48/@grammyjs/types 5.2 (api-level `chat_id/receiver_user_id/ephemeral_message_id`, delete+resend fallback; ids may be reused); `BotCommand.is_ephemeral` supported; exact wiring map for codec/presets/nonce/deps; Discord `StringSelectMenuBuilder`/`select.showModal()`/`isFromMessage().update()` semantics.

### 2. Implementation & Files Changed
- **Modified:** `src/config.ts` (`MIN_PRODUCTION_WAGER_USDC_E6=10_000_000n`, production preset ladder), `src/core/canonical.ts` (production `$10–$100` presets, dev `$1–$2` unchanged), `src/bots/cardRenderer.ts` (`resolutionProofUrl`, `o:` ticket-trigger codec, uniform `[🟢 YES]/[🔴 NO]` public buttons, `Proof:` lines), `src/bots/telegram.ts` (`/create`, user `/wager`, ephemeral stake picker/custom template, `/help`, `/start setup_<code>`, 8-command menu, removed `/withdraw`/`/claim`/`/export`, D9 revalidation, D7 default asset), `src/bots/discord.ts` (8 slash commands incl. `/cap`, `/create`, `/help`; `StringSelectMenu` ticket + immediate custom modal; public `/join` card + real id (D1); enriched model (D2); non-downgrading join SQL (D3); confirm precheck/receipt (D8), revalidation (D9), 2-step delete (D10), export warning (D11), refresh debounce (D5)), `src/index.ts` (resolutionProofCache hydrate/wire; Discord `depositLiquidity`/`refreshCardNow`/`estimateAtaSetup` (D4/D5)), `scripts/verify-phase3.ts` (+4 checks), `tests/phase2.card.test.ts`, `tests/phase2.telegram.test.ts`, `tests/phase3.discord.test.ts`.
- **Created:** `src/bots/assetConvert.ts` (shared USDC↔SOL conversion + `computeSolPresets` + floor helper, D6), `tests/phase3_5.regression.test.ts` (14 tests).
- **Protected/Untouched (proven):** `src/db/schema.ts`, `package.json`, `src/workers/cardBroadcaster.ts`, `.env`; blueprint user change preserved.

### 3. Key Decisions
- **Public card vs ticket:** public YES/NO buttons emit new `o:<CODE>:<y|n>` triggers (never overloads compact `b:` or toggle `t:`); preset amounts live in the ephemeral ticket via existing `b:` grammar.
- **Proof line without broadcaster edits:** `index.ts` in-memory `resolutionProofCache` hydrated at boot from `markets.resolution_proof_url`, updated on resolve success + PythResolver `onMarketResolved`, read by `renderTargetCard`.
- **Production SOL presets:** pure `computeSolPresets(solUsdE6, devSafetyCaps)` in `assetConvert.ts`; bots supply live `getSolUsdE6` (dev keeps 0.01/0.02/0.03 SOL).
- **Interpretations:** Co-Host button keeps existing "show only when not already CO_HOST"; terminal cards keep Portfolio + Refresh.

### 4. Verification (Final Tree, `$0`)
- `bun run typecheck` → exit **`0`**
- `bun test` → **529 pass / 0 fail**, 2,434 assertions, 15 files (20 intentional contract deltas updated; 14 new Phase 3.5 regressions)
- `LIVE_TRADING_ENABLED=false AUTHORITY_OPS_ENABLED=false PYTH_RESOLVER_ENABLED=false bun run scripts/verify-phase3.ts --stage-a` → **22 PASS / 0 FAIL / 0 SKIP**
- `git diff --exit-code src/db/schema.ts package.json src/workers/cardBroadcaster.ts` → **`0`**
- Blast-radius & secret/PII scans → **0 hits**; `.env` ignored/untracked

### 5. Residuals & Next Action
- **Residual coverage:** D2/D3/D4/D5/D7/D10/D15/D17 are static/source-asserted (not full behavioral); live Discord modal/select/`channel.send` and TG `editEphemeralMessageText` behavior remain unverified at `$0` — Phase 4 live smoke should exercise them. Proof cache is single-process in-memory.
- **Status:** **Phase 3.5 = `PASS`** (`$0`). Local commit staged excluding `docs/wagenn_blueprint.md`; **no push**.
- **Smallest Next Action:** Phase 4 — Railway Hobby deploy (App Sleeping OFF), `DEV_SAFETY_CAPS=false` launch flip, live mainnet traction push, then live UX smoke of the new tickets.

### 6. Post-Closeout Discord Visual Polish (2026-12-06)
- **Discord-only `buildDiscordCardButtons`** (`src/bots/cardRenderer.ts`): Row 1 `🟢 Buy YES` / `🔴 Buy NO` + non-collapsing `\u2002` padding; Row 2 `📊 Portfolio` / `🔄 Refresh` (padded); Row 3 `🔗 Co-Host` iff `!isCohosted`; terminal suppression unchanged; Telegram `buildCardButtons` labels byte-identical.
- **`/wallet` full-width `StringSelectMenu`** (`d:wallet:menu`) in `src/bots/discord.ts`: Generate / Import / Export / Delete; import → immediate `showModal()` before any defer/DB; export/delete route into the existing 2-step warning/confirmation flows; address + Deposit copy retained. Platform limitation: discord.js 14.28.1 has no per-option `disabled`, so invalid options stay visible with explanatory descriptions + handler guards.
- **Verification:** typecheck `0`; `bun test` **544 pass / 0 fail** (2,491 expects); `verify-phase3 --stage-a` **22/22**; zero drift on schema/`package.json`/`cardBroadcaster`; scans clean. Local commit (blueprint excluded); **no push**.
- **Residual:** cosmetic padding is presentation-only; Discord live rendering and gateway select/modal behavior remain unverified at `$0` (Phase 4 live smoke).

### 7. Terminal-Card Hygiene + `$0` Live Gateway Smoke (2026-12-06)
- **Fix (`b6c5e78`):** `[🔗 Co-Host]` omitted on `LOCKED`/`RESOLVED`/`REFUNDED` in both builders; stale `c:<CODE>` handlers load the market and fail closed with an ephemeral "market is closed" message; `src/index.ts` now registers Discord guild commands at boot (guild-scoped PUT, secret-safe warning).
- **Spend audit:** all on-chain paths fail closed/no-broadcast with flags false (wager executor `src/index.ts:255`; `sendGuardedTransaction` `manager.ts:2597` simulation-only; `/create`+`/resolve` authority gates; `/join cohost` fail; Pyth not started; withdrawal inert). `DEV_SAFETY_CAPS=false` preview renders the `$10–$100` ladder but cannot sign/broadcast.
- **Live smoke (`$0`):** `/health` phase 3, `discordReady:true`, flags false; Discord guild commands exactly 8 + global 0; Telegram 8 with correct `is_ephemeral`; log scan clean; clean SIGTERM; `.env` untouched.
- **Verification:** `typecheck` 0; `bun test` **556/556**; verifier **22/22**; zero drift on schema/`package.json`/`cardBroadcaster`.
- **Tmux `$0`:** `cd /home/xion/wagenn && LIVE_TRADING_ENABLED=false AUTHORITY_OPS_ENABLED=false PYTH_RESOLVER_ENABLED=false bun run src/index.ts` (optional preview: add `DEV_SAFETY_CAPS=false`).
- **Residual:** registration provenance inferred; preview is code-tier; live interactions not exercised; withdrawal dep inert but must inherit the live gate if wired later.

### 8. Live-Testing UI/UX Fixes (2026-12-06)
- **Telegram stake picker:** exact 3 rows — Row 1 ≤2 presets for the per-ticket active asset, Row 2 full-width `⇄ Switch to USDC/SOL` (`x:tktasset:<CODE>:<y|n>`), Row 3 `✏️ Custom` + `❌ Cancel`. Per-ticket `asset` on `TicketEphemeralEntry`; `peekTicket`; toggle recomputes presets and edits in place (`editEphemeralMessageText`, delete+resend fallback); no `users.default_asset` write.
- **Telegram cancel:** picker **and** custom-screen cancel now do a same-user check → `deleteEphemeralMessage` → single `answerCallbackQuery("Cancelled")`; no `ConfirmNonceStore` nonce; x-branch restructured to avoid double-ack.
- **Discord cancel:** `d:ticket:cancel` handled before codec decode; stake-picker and quote `k:<nonce>` cancels release nonce and collapse in place via `interaction.update({ content:"❌ Wager cancelled.", embeds:[], components:[] })` (`editReply` fallback) — no `deleteReply()` tombstone.
- **Telegram header parity:** `renderMarketBody` first line is `⚡ <code>CODE</code>`; Discord embed body unchanged (title `⚡ CODE`).
- **Verification:** `typecheck` 0; `bun test` **565 pass / 0 fail** (2,620 expects); verifier **22/22**; zero drift on schema/`package.json`/`cardBroadcaster`; scans clean.
- **Residual:** unit/fake-tier only; live Telegram `editEphemeralMessageText` and foreign-`receiver_user` guard paths not live-verified; `d:ticket:cancel` is stateless by design.

### 9. Telegram ↔ Discord 1:1 Account Linking (`/link`) (2026-12-06)
- **`src/bots/linkCodes.ts`:** `LinkCodeStore` — `WGN-XXXX-XXXX` (32-symbol unambiguous alphabet, crypto random), 5-min TTL, case-insensitive, exactly one active code per `tgId` (reissue revokes), atomic synchronous single-use consume, bounded eviction; codes never logged.
- **Telegram:** `/link` is the 9th advertised command (`is_ephemeral`); group→DM nudge; DM requires a wallet; unlinked → code card + `[🔄 New Code]`/`[❌ Cancel]`; linked → status + `[🔓 Unlink Discord]` 2-step (sets `discord_id = NULL`, preserving wallet/keys/trades/LP); conditional wallet-card subtitle under the address (unlinked: “Link your Discord with /link…”; linked: “You can add funds…”); help updated.
- **Discord:** `/link` (optional `code`, 9th command); consume → target TG row → 1-Discord-per-TG → **explicit caller-already-linked guard** → standalone-row policy (wallet/keys ⇒ fail with export/delete instruction; no wallet ⇒ detach preserving history) → **transactional** detach+CAS bind (`WHERE discord_id IS NULL`, `23505` → generic); ephemeral success with shared wallet pubkey + best-effort TG DM; no-code path status/2-step unlink/instructions. Linked `/wallet` shows `🔗 Linked to Telegram`, blocks Generate/Import/Delete (handler hard-guards; delete routes to unlink).
- **Wiring:** one shared `LinkCodeStore` in `src/index.ts` passed to both bots; `notifyTelegramUser` via `telegram.bot.api.sendMessage(String(tgId), …)` with swallowed errors.
- **Schema:** zero changes; uses `users.tg_id`/`discord_id` (not `telegram_id`); no row deletions during link/unlink (FK-safe).
- **Review findings (LOW) all `CLOSED`:** explicit already-linked guard/copy; New Code wallet recheck; transactional detach+bind with rollback; unlink nonce sweep on issue.
- **Verification:** `typecheck` 0; `bun test` **616 pass / 0 fail** (3,758 expects, 17 files); `verify-phase3 --stage-a` **22/22** (9-command parity); zero drift on schema/`package.json`/`cardBroadcaster`; `.env` untracked; blueprint untouched; `docs/TASK.md` pre-existing M unstaged.
- **Residual:** offline/fake-DB tier only — real Postgres transaction/`23505` and live Telegram/Discord flows unverified; `LinkCodeStore` is single-process in-memory (fine for current single Railway instance; multi-instance needs shared storage).

---

## [2026-12-06] Phase 4 Stage 1 — Launch Readiness (`PASS` at `$0`; Railway deploy not yet authorized)

### 1. Objective & Scope
- **Sources:** `docs/TASK.md` §10 (Phase 4), `docs/wagenn_blueprint.md` (v2.3, untouched), `docs/reports/phase_3_report.md`.
- **Audit (`P4-A1`–`A4`, arch-worker, read-only):** `CIRCUIT_BREAKER: CLEAR` — no frozen-file change required; mandatory market USDC seed **`$0`** (<$15); D12 payout proofs feasible without schema migration.
- **Build (`P4-B1`–`B3`):** production config/authority/velocity/alert/webhook; D12 claim-proof telemetry; Docker/migrations/SIGTERM; Discord global registration/purge.
- **Verification (`P4-T1`–`T3`):** 27 new tests + `scripts/verify-phase4.ts --local/--live`.

### 2. Key Changes
- **Authority signing (F1):** removed the blanket `DEV_SAFETY_CAPS=false` refusal; added `MAX_AUTHORITY_SOL_LAMPORTS_PROD=50_000_000n` (0.05 SOL) per-op ceiling; dev market creation (40M) unchanged; whitelist/simulation/idempotency/velocity retained.
- **Low-SOL alert:** `RELAYER_LOW_BALANCE_LAMPORTS` env (default 250M) + dynamic log; `.env.example` parity.
- **Velocity:** per-user `5/min`, `40/day` wired into live `sendGuardedTransaction`; SOL wager = 2 tokens; dry-runs consume none.
- **Webhook:** boot-time `setWebhook` (webhook mode) + `scripts/set-webhook.ts`; host-only logs.
- **Disclosure:** DM onboarding “Beta · unaudited — micro-stakes ($10–$100) recommended.”; `/metrics` text aligned; cards remain beta-free.
- **D12 payouts:** `scripts/claim-payout.ts` (dry-run default; live requires `--live --i-authorize-mainnet-spend` + `LIVE_TRADING_ENABLED=true`); claims winning custodial wallets; appends ` | claim: https://solscan.io/tx/<sig>` to `markets.resolution_proof_url` idempotently.
- **Metrics:** `/api/metrics` + `/metrics` expose `resolutionProofUrl` + `claimProofUrls[]`; cards strip the claim segment.
- **Discord:** global registration when `DISCORD_GUILD_ID` unset; `scripts/purge-guild-commands.ts`; 9-command surface preserved.
- **Docker/DB:** committed `drizzle/0000…sql`; `scripts/migrate.ts` (programmatic migrator) + `scripts/start-prod.ts` (migrations at runtime, never build); Dockerfile runs `start-prod.ts`; `railway.json` healthcheck `/health`, 1 replica; bounded SIGTERM drain.
- **Config:** `.gitignore` now tracks `drizzle/` (committed migrations).

### 3. 50 USDC Float (audited)
- Mandatory USDC seed per market: **$0**; `initializeMarket` costs **33,995,320 lamports (~0.034 SOL)** incl. Metaplex metadata; 6 markets ≈ **0.204 SOL**.
- Markets resolve with zero liquidity (proven `WGN-5J88`), single- or two-sided `$10` bets; no protocol minimum.
- $50 USDC float is ample; optional Co-Host seeds are reclaimable/at-risk, not mandatory.

### 4. Verification (Final Tree, `$0`)
- `bun run typecheck` → **0**
- `bun test` → **645 pass / 0 fail**, 3,919 expects, 19 files
- `verify-phase3.ts --stage-a` → **22/22**
- `bun run scripts/verify-phase4.ts --local` → **24 PASS / 0 FAIL / 0 SKIP**
- Frozen files (`schema.ts`, `package.json`, `cardBroadcaster.ts`) → **zero drift**
- `.env` untracked; docs untouched; secret/PII scans clean.

### 5. Residuals & Next Action
- **R1 approved:** `.gitignore` tracks `drizzle/` (migrations are committed artifacts).
- **R2:** runtime migrations assume a **fresh** Railway Postgres add-on; do not replay `0000` against the existing dev DB.
- **R3:** SOL wager consumes 2 velocity tokens (conservative).
- `scripts/claim-payout.ts`/`migrate.ts` are typechecked but not run against DB/chain; `--live` verifier implemented but not executed.
- `docs/TASK.md` §10 still says “8-command surface” (actual 9 with `/link`) — docs fix pending.
- **Status:** Phase 4 Stage 1 **`PASS` at `$0`**. Next: Stage 2 (`P4-B2` Railway deploy) requires explicit deploy authorization + production Variables + fresh Postgres; Stage 3 requires live-spend authorization/funding. **No push.**

---

## [2026-12-06] Phase 4 Stage 2 — Telegram + Discord Market Card Redesign (`PASS` at `$0`)

### 1. Objective & Scope
- Redesign both public market-card layouts: shared `WAGENN_BRAND_URL`, compact terminal statuses, tree-branch metadata/stats, native Telegram `<blockquote>` + Discord Markdown blockquote, clean clickable proof labels, `VOL:` uppercase, and Telegram link-preview suppression on card sends/edits.
- Strict boundaries: no `.env` reads, no bots, no live calls, no changes to `src/db/schema.ts`, `package.json`, `docs/TASK.md`, `docs/wagenn_blueprint.md`. `$0` spend.

### 2. Baseline
- Branch `main`, HEAD `4bae4e4`; clean tracked tree except three pre-existing untracked Phase 5 recovery reports. Build memory tracked.

### 3. Decisions / Implementation
- `src/bots/cardRenderer.ts`: added `WAGENN_BRAND_URL = "https://x.com/dili369_"`; replaced `statusBadge` with compact `FUNDING/THIN/LIVE`, `🔒 LOCKED`, `✅ RESOLVED`, `↩️ REFUNDED`; added https-only labelled proof helper (`Pyth Hermes`/`Solscan`/`Verify`); rebuilt TG HTML and Discord Markdown bodies in the specified order; removed `Powered by Wagenn Markets`/`Place your wagers`; made `renderCardForPlatform` platform-aware.
- Hot marker: used `isHotMarket && !isTerminalStatus` on both platforms. The request’s TG snippet said `isHot && isTerminal`; treated as a typo to satisfy “terminal statuses show cleanly” and the Discord `!isTerminal` spec; documented in code + report.
- `src/bots/telegram.ts`: `link_preview_options: { is_disabled: true }` on the market-card `sendCard` send only.
- `src/workers/cardBroadcaster.ts`: added the same preview guard to the Telegram edit adapter + type; added `CardEmbed` and optional embed propagation through `CardRenderResult`/`CardEditAdapter`/`CardBroadcasterOptions`/`process`.
- `src/index.ts`: Discord `renderTargetCard` now forwards the full freshly rendered embed; broadcaster and Discord on-demand refresh pass it through. This closes F1 (edits previously fell back to `⚡ CODE`).
- Buttons unchanged: terminal hides YES/NO + Co-Host; Portfolio/Refresh remain.

### 4. Files Changed
- Source: `src/bots/cardRenderer.ts`, `src/bots/telegram.ts`, `src/workers/cardBroadcaster.ts`, `src/index.ts`.
- Tests: `tests/phase2.card.test.ts`, `phase2.telegram.test.ts`, `phase2.workers.test.ts`, `phase3.broadcaster.test.ts`, `phase3.discord.test.ts`, `phase3.remediation.test.ts`, `phase3_5.regression.test.ts`, `phase4.t2.metrics.e2e.test.ts`.
- Verifier: `scripts/verify-phase3.ts`.
- Docs: this file + `docs/reports/phase_4_stage2_card_redesign_report.md` (new).
- Frozen files: zero drift.

### 5. Validation (Final Tree, `.env` disabled)
- `bun --no-env-file run typecheck` → **0**
- `bun --no-env-file test` → **660 pass / 0 fail**, 4,068 expects, 19 files
- `verify-phase3.ts --stage-a` (dummy temp env, no `.env`) → **22 PASS / 0 FAIL / 0 SKIP**
- `git diff --exit-code src/db/schema.ts package.json docs/TASK.md docs/wagenn_blueprint.md` → **0**
- Blast-radius grep → zero forbidden private-key identifiers; `.env` untracked/absent from status; `git diff --check` → **0**

### 6. Findings / Residuals
- **F1 (`CLOSED`, HIGH):** Discord broadcaster edits dropped the new embed title (`⚡ CODE` regression). Fixed via full `CardEmbed` propagation; Check A + 5 seam tests pass; full suite green.
- **F2 (`CLOSED`):** removed unused `hot` local in `renderDiscordMarketBody`.
- **F3 (`CLOSED`):** `telegram.ts` still contains no direct `editMessageText` call.
- **F4 (`DEFERRED`, LOW):** Discord proof URL with parentheses is not specially escaped; current Solscan/Pyth URLs are safe.
- **Residual:** platform I/O tests use fakes; no live Telegram/Discord visual smoke (no bots started, `$0`). Hot-emoji interpretation recorded above.

### 7. Status & Next Action
- **Status:** `PASS` at `$0`.
- Local commit on `main` (excluding `docs/TASK.md`; no push). Next: review/push/deploy, then `$0` live card smoke before production promotion.

### 8. Post-Closeout Polish — Terminal `Ends:` + Discord Quote (2026-12-06)
- Terminal cards (`LOCKED`/`RESOLVED`/`REFUNDED`) now omit `Ends:` entirely on both Telegram and Discord; active `FUNDING`/`THIN`/`LIVE` retain the countdown. Resolved footer order is Proof → Wager.
- Discord blockquote blank line is `> \u200b` (zero-width space) so one continuous quote bar renders; no bare `>` line is emitted.
- Tests: **663 pass / 0 fail** (4,122 expects, 19 files); verifier **22/22**; typecheck **0**; frozen files untouched; `.env` never read (`--no-env-file`).
- Commit `fix(ui): hide Ends on terminal market cards`; local only, no push. Tests live in `tests/phase2.card.test.ts`.

---

## [2026-12-07] Phase 7 — Dynamic Pyth Hermes USD Feed Discovery & Real PRICE_PYTH Create Flow (`PARTIAL` — local gates PASS; LTC externally BLOCKED)

### 1. Objective, Scope & Baseline
- **Objective:** `/create PRICE_PYTH <asset> <ABOVE|BELOW> <strike> <YYYY-MM-DD>` creates auto-resolving Pyth markets for active crypto/USD tickers via dynamic Hermes discovery, deterministic canonical-hash dedup, and gated persistence.
- **Scope expansion (user-approved):** `arch-worker` proved the prior `/create` path was a non-persisting on-chain stub — no strike parser, no production caller of `computePythCanonicalHash`, no `insert(markets)` in `src/`, no cross-chat dedup. The docs’ canonical-dedup language was aspirational; the missing path never existed on any branch/stash/worktree/history. The user explicitly approved full end-to-end implementation.
- **Baseline:** `main` @ `68e1833`, clean tracked tree, three pre-existing untracked `phase_5_*` reports. No push/deploy/mainnet/bot.
- **Constraints:** no changes to `src/db/schema.ts`, `package.json`, `bun.lock`, `src/workers/pythResolver.ts`, `src/core/canonical.ts`, `.env`, or Railway. Feed-ID prefix bug disproven; resolver untouched.

### 2. Decisions & Implementation
- New `src/core/pythFeeds.ts`: normalize ticker (`$`/case/`^[A-Z0-9]{1,12}$`) and feed ID (`0x`+lowercase 64-hex); static SOL/BTC/ETH fast path (0 network); 300s positive/negative caches (transport failures not negative-cached); `getPriceFeeds({query,assetType:"crypto"})`; exact `symbol === Crypto.<TICKER>/USD` + quote USD + `.RR`/NAV/wrapped rejection; 120s freshness and price>0; typed `PythFeedUnavailableError`.
- New `src/core/pythCreateSpec.ts`: strict `PRICE_PYTH` parse, `strike_price_e6` with sub-$0.000001 rejection, date sanity.
- `src/bots/authorityOps.ts`: `createPythMarketFromSpec` — parse → resolve feed → canonical hash → pre-create dedup → `createMarketWithAuthority` → persist only when `sent===true && signature` → syndication upsert; simulated creates write nothing.
- `src/index.ts` threads `db`/platform; Telegram/Discord handlers pass chat context and map typed errors. Existing-market reply: `Market <CODE> already exists; this chat joined it.` Unsupported/stale/ambiguous: `No active Pyth USD price feed found for <TICKER>`.
- No schema/package/resolver/canonical changes; no new dependencies.

### 3. Actual Files Changed
- **Modified:** `src/bots/authorityOps.ts` (+343), `src/bots/discord.ts` (+43), `src/bots/telegram.ts` (+48), `src/index.ts` (+97/−42), `tests/phase2.telegram.test.ts` (+57), `tests/phase3.discord.test.ts` (+46).
- **New:** `src/core/pythFeeds.ts`, `src/core/pythCreateSpec.ts`, `tests/pythFeeds.test.ts`, `tests/pythCreateSpec.test.ts`, `tests/pythCreatePersist.test.ts`.
- **Reports:** `docs/reports/phase_7_stage_a_report.md`, `phase_7_stage_b_report.md`, `phase_7_stage_c_report.md`, `phase_7_report.md`.

### 4. Exact Validation & Outcomes (final tree, Bun 1.4.5)
- `bun run typecheck` → exit 0, no diagnostics.
- `bun test` full → **709 pass / 0 fail**, 4,360 expect(), 22 files, 3.56s, exit 0.
- Focused three new files → **43 pass / 0 fail**, 217 expect, exit 0.
- **Live read-only Hermes ($0):** XRP `0xec5d3998...eea1c8` `$0.80842825` fresh; DOGE `0xdcef50dd...c672d25c` `$0.05070321` fresh; LTC feed `0x6e3f3fa8...74e19a54` discovered but price **403 with key / 401 without** → `DISCOVERY_UNAVAILABLE`.
- Prohibited paths status/diff **empty**; HEAD `68e1833`; `origin/main...HEAD = 0 0`; no push.
- Stage C re-verification gate: **PASS (bounded)**; F1/F2/F5 CLOSED.

### 5. Findings & Dispositions
- **F1 (HIGH; live filter required non-existent `attributes.base`):** **CLOSED** — base is now optional, present-but-mismatched rejected, exact symbol authoritative; real-payload fixture + live XRP/DOGE prove it.
- **F2 (MEDIUM; fabricated `base` fixtures):** **CLOSED** — `liveMeta()` real-shape regression tests added.
- **F3 (LOW/external; LTC 403 entitlement):** **BLOCKED** — needs LTC-entitled key or explicit acceptance; code correctly maps to `DISCOVERY_UNAVAILABLE`.
- **F4 (slightly future `publish_time`):** **CLOSED** — within 120s window; benign clock skew.
- **F5 (dedup-existing replied “submitted”):** **CLOSED** — distinct existing-market message in both bots.
- **Prefix normalization bug:** **CLOSED** (none; `pythResolver.ts` untouched).
- **Real Postgres dedup/race integration:** **DEFERRED/UNVERIFIED** — unit-tested with a Drizzle-shaped fake; schema read-only; no DB writes performed.

### 6. Final Status & Smallest Next Action
- **Status: `PARTIAL`** — local gates and XRP/DOGE live PASS; LTC live is externally BLOCKED. No known code defect in the tested scope.
- **Smallest next action:** provision an LTC-entitled `PYTH_API_KEY` (or explicitly accept LTC unavailable), re-run the live LTC resolve; then commit/push only on explicit authorization. No mainnet spend, deploy, or push performed.

---

## [2026-12-07] Phase 8 — Jupiter Prediction Market Integration (`PARTIAL` — local/read-only gates PASS; Kalshi buys externally disabled; live mutations not executed)

### 1. Objective, Scope & Baseline
- **Objective:** Add `JUP_PREDICT_ENABLED` (default `false`) to expose Jupiter Prediction (`https://api.jup.ag/prediction/v1`) discovery, quote, buy, sell, and claim inside Telegram/Discord via `/predict` and extended `/portfolio`, reusing existing Solana USDC DM wallets and `JUPITER_API_KEY`. Zero DB schema changes, zero new dependencies, no Relayer gas sponsorship, no mainnet spend.
- **Baseline (corrected):** `main` @ `e1e6f99` — Phase 7 was committed (unpushed) after the previous task; zero tracked modifications; seven pre-existing untracked reports preserved. Phase 7 code/tests untouched.
- **Constraints honored:** no changes to `src/db/schema.ts`, `package.json`, `bun.lock`, `src/core/pmamm.ts`, `src/workers/pythResolver.ts`, `src/workers/cardBroadcaster.ts`, `.env`, or Railway; no bot start; no live transaction; no push.

### 2. Decisions & Implementation
- `src/config.ts` + `.env.example`: `JUP_PREDICT_ENABLED=false` default; optional `JUPITER_PREDICT_BASE_URL` default `https://api.jup.ag/prediction/v1`; reuse `JUPITER_API_KEY`.
- New `src/core/jupPredict.ts`: native fetch (~6 s timeout), bigint micro-USD parsing, typed errors, discovery (`trading-status`, trending, search, market/event detail), order build (`POST /orders`), `/execute` vs RPC submission, order status, positions, close (`DELETE`), claim (`POST`, RPC path). Payer proof: user DM wallet must be fee payer/sole required signer; simulation fail-closed; stale-build rejection; ≤1232 bytes; no order auto-retry.
- New `src/bots/predictTokens.ts`: 8-char token, `j:` callback = **10 bytes** (Telegram ≤64; Discord ≤100), TTL/per-user/action binding, single-use mutations.
- New `src/bots/predictUi.ts`: compact prediction event/market/ticket/confirm/portfolio renderers using existing formatting conventions.
- Telegram: `/predict` (trending/search), flag-gated registration/help, `j:` callback intercept before codec, ephemeral quote/delete-before-execute, `/portfolio` append-only non-blocking block.
- Discord: `buildDiscordSlashCommands({includePredict})` preserves 9-command default; adds `/predict` only when enabled; `j:` button route; `MessageFlags.Ephemeral` + `deleteReply()`; `/portfolio` non-blocking block.
- `src/index.ts` + `src/web/server.ts`: inject the prediction service, register Discord commands conditionally, expose health flag; bots remain key-free.
- **D1:** no dev-cap bypass. `DEV_SAFETY_CAPS` ($2 max) vs Jupiter $5 minimum returns a clear `CAP_EXCEEDED`/guard error with zero network calls; discovery/quote still work.
- **D2:** `JUP_PREDICT_ENABLED` gates the feature; buy/sell/claim additionally require `LIVE_TRADING_ENABLED`; no signing/submission when false.
- **D3:** Kalshi discovery/quote supported; Kalshi buys are rejected by Jupiter (`kalshi_buys_disabled`) and are hidden/disabled with a clear message; Kalshi sell/claim conservative/disabled.

### 3. Actual Files Changed
- **Modified tracked:** `.env.example`, `src/config.ts`, `src/bots/telegram.ts`, `src/bots/discord.ts`, `src/index.ts`, `src/web/server.ts` — 6 files, +1469/−10.
- **New source:** `src/core/jupPredict.ts`, `src/bots/predictTokens.ts`, `src/bots/predictUi.ts`.
- **New tests:** `tests/jupPredict.test.ts` (47), `tests/jupPredict.tokens.test.ts` (11), `tests/jupPredict.bots.test.ts` (16).
- **Docs:** `docs/reports/phase_8_stage_a_report.md`, `phase_8_stage_b_report.md`, `phase_8_stage_c_report.md`, `phase_8_report.md`.

### 4. Exact Validation & Outcomes (final tree, Bun 1.4.5)
- `bun run typecheck` → exit 0, no diagnostics.
- Full `bun test` → **783 pass / 0 fail / 4595 expect / 25 files / 2.20 s**.
- Focused new tests → **74 pass / 0 fail / 220 expect / 3 files**.
- Live read-only Jupiter GETs (all HTTP 200; key never printed): trading status active; trending top 3 human titles/IDs/prices; search `bitcoin` client-sliced to 3 human titles/IDs/prices; market detail `POLY-1339768` open, YES 41.3¢/NO 59.1¢.
- Prohibited paths status/diff **empty**; no new deps; HEAD `e1e6f99`; no Phase 8 commit/push; no mainnet/bots/Railway.
- Stage C gate: **PASS** (bounded); F1 (event title `metadata.title`) CLOSED.

### 5. Findings & Dispositions
- **F1 (MEDIUM; live event titles rendered as IDs):** **CLOSED** — `mapEvent` prefers `metadata.title`; fixtures mirror live shape; regression tests and live smoke confirm human titles.
- **Kalshi buys:** **BLOCKED external** — Jupiter returns `kalshi_buys_disabled`; discovery/quote works, buys hidden/disabled, sell/claim conservative.
- **D1 dev-cap vs $5:** **CLOSED as designed** — guard error, no cap bypass.
- **D2 live-trading flag:** **CLOSED** — buy/sell/claim require `LIVE_TRADING_ENABLED`.
- **Live buy/sell/claim execution:** **NOT EXERCISED** — no mainnet spend authorized; paths are unit-tested with fakes.
- **Geo-block/rate-limit:** mapped (`unsupported_region`, 429); not live-induced.
- **Jupiter positions/orders persistence:** none by design; live API is source of truth (zero schema changes).

### 6. Final Status & Smallest Next Action
- **Status: `PARTIAL`** — implementation/local gates/live read-only smoke PASS; Kalshi buys externally blocked; live mutation canary not run ($0 guardrail).
- **Smallest next action:** if later authorized, run a single $5 USDC Polymarket canary with `JUP_PREDICT_ENABLED=true`, `LIVE_TRADING_ENABLED=true`, and `DEV_SAFETY_CAPS=false` through the real bot path, verify buy→order status→sell/claim, then restore flags. Kalshi buys remain provider-blocked. No push/deploy/mainnet spend performed.

---

## [2026-12-07] Phase 9 — Automatic PREDICT Winner Payout & DM Portfolio Claim (`PASS` bounded — offline/static; live mainnet claim not executed)

### 1. Objective, Scope & Baseline
- **Objective:** Auto-claim winning custodial DM users immediately after PREDICT pm-AMM resolution (`PRICE_PYTH` via `pythResolver` or `SOCIAL` via `/resolve`), reclaim outcome ATA rent without waiting for user action, and add a DM-only fail-safe `[ 🏆 Claim ]` action in Telegram/Discord `/portfolio`.
- **Baseline:** HEAD `ab0bf64` (`commit untracked files`), clean working tree. Correction to the Phase 8 memory: Phase 8 is committed at `7a4bfb4`; Phase 7 at `e1e6f99`. Phase 9 changes are uncommitted.
- **Constraints honored:** no changes to `src/db/schema.ts`, `package.json`, `bun.lock`, `src/core/jupPredict.ts`, `.env`, or Railway; `src/workers/pythResolver.ts` changed only by the allowed `+14/−0` fire-and-forget reconcile-branch hook; no mainnet broadcast; no bot start; no push; `LIVE_TRADING_ENABLED` respected; AES-256-GCM decrypt + `finally` scrubbing preserved.

### 2. Decisions & Implementation
- New `src/core/autoClaim.ts`: `claimUserMarketWinnings` + `autoClaimResolvedMarket`; per-`(marketPda,userId)` in-flight promise coalescing; live gate before decrypt/sign/send; on-chain winning ATA balance check before any tx; `claimWinnings` atomic close of both outcome ATAs (no separate `CloseAccount`); guarded relayer claim; atomic proof append; best-effort DM notify.
- Pyth: normal path uses the existing `onMarketResolved` hook, wired in `src/index.ts`; the already-resolved reconcile branch gets one guarded fire-and-forget call; resolver loop timing/re-entrancy unchanged.
- SOCIAL: optional injected `onResolved` hook fired after a real successful resolution, fire-and-forget; no `autoClaim` import in `authorityOps`.
- DM UI: Telegram/Discord DM-only claim action using existing `c:<shortCode>:USDC` callback (15 bytes ≤64); identity server-derived from `ctx.from.id`/`interaction.user.id`; group/non-DM exposes no button.
- Exact messages: `No winnings to claim for <code> — either your payout was already auto-credited to your wallet or you hold no winning shares.`; `🏆 Claimed $X.XX USDC from <code>` + Solscan; auto DM `🏆 Auto-paid $X.XX USDC from <code> — already in your wallet` + Solscan.
- Tests: `tests/phase9.autoClaim.test.ts`, `phase9.hooks.test.ts`, `phase9.claimBots.test.ts`; `tests/jupPredict.bots.test.ts` audit adapted to require `removed=0`, added≤20, and the Phase 9/onMarketResolved marker (legitimate; not weakened).

### 3. Actual Files Changed
- **New:** `src/core/autoClaim.ts` (657 lines), `tests/phase9.autoClaim.test.ts` (602), `tests/phase9.hooks.test.ts` (287), `tests/phase9.claimBots.test.ts` (604), phase 9 reports.
- **Modified:** `src/bots/authorityOps.ts` +29/−1; `src/bots/discord.ts` +114/−0; `src/bots/telegram.ts` +92/−27; `src/index.ts` +50/−0; `src/workers/pythResolver.ts` +14/−0 (hook only); `tests/jupPredict.bots.test.ts` +48/−2 (audit adaptation). Total 6 files, +347/−30.

### 4. Exact Validation & Outcomes (final tree, Bun 1.4.5)
- `bun run typecheck` → exit 0, no diagnostics.
- Full `bun test` → **808 pass / 0 fail / 4720 expect() / 28 files / 2.64s**.
- Focused Phase 9 → **24 pass / 0 fail / 112 expect() / 3 files**.
- Baseline hashes unchanged: `jupPredict.ts`, `schema.ts`, `package.json`, `bun.lock`; `pmamm.ts`/`cardBroadcaster.ts` empty diff; `pythResolver.ts` `f6ae630e…` changed only by `+14/−0` hook.
- Race/idempotency: simultaneous auto+manual → 1 `sendGuarded`, 1 decrypt, both `CLAIMED`; 0 balance/closed ATA → 0 send/0 decrypt; `LIVE_TRADING_ENABLED=false` → 0 send/decrypt/fetch; failure isolation and manual retry pass.
- DM-only ownership, 15-byte callback, exact messages, Solscan receipt verified in tests; Phase 7/8 regressions green.
- No mainnet/bot/Railway/push; Stage C gate `PASS` bounded to static/offline evidence.

### 5. Findings & Dispositions
- **Live mainnet claim/ATA-close/Solscan:** **BLOCKED (authorization)** — no live transaction executed under `$0`; offline/static only.
- **Proof-append SQL against real Postgres:** **NOT VERIFIED (Medium residual)** — typechecked and pure-helper/injected-seam semantics tested; atomic `position(sig)=0` guard not exercised against a real DB. Funds safe (failure caught), but integration test recommended before release.
- **Discord DM notifier:** **NOT EXERCISED offline (Low)** — injected/best-effort; fake `users.fetch` not used.
- **`ALREADY_CLAIMED` reason / sub-cent display truncation / 1:1 payout-unit assumption:** **LOW/informational** — copy covers already-credited; payout uses raw balance.
- **In-memory lock:** process-local; restart safety relies on on-chain closed ATAs + mandatory simulation; pure-losing users' ATAs remain open (matches CLI), winners' ATAs close.
- **`jupPredict.bots` audit adaptation:** **ACCEPTED** — still forbids removed lines, caps additions, requires hook marker; manual diff placement verified.

### 6. Final Status & Smallest Next Action
- **Status: `PASS` (bounded to offline/static evidence).** The implementation and local gates are green; live mainnet claim/ATA-close/Solscan remains `BLOCKED` on explicit authorization.
- **Smallest next action:** add a Postgres-backed integration test for `defaultAppendProofUrl` (duplicate + multi-signature compounding) and optionally a fake Discord DM sender test; before release, run a single authorized live claim canary with explicit spend authorization, monitoring, and rollback notes. No push/deploy/mainnet/bot action performed.

---

## [2026-12-07] Phase 10 — Telegram `/predict` Silence & Natural/SOCIAL `/create` (`PASS` bounded — local/static; live production confirmation not run)

### 1. Objective, Scope & Baseline
- **Objective:** Fix the live Telegram `/predict` zero-reply/zero-log/missing-menu defect; upgrade `/create` PRICE_PYTH to natural chat syntax and short expiries while preserving legacy syntax; implement the approved SOCIAL `/create` flow end-to-end with zero routing ambiguity.
- **Baseline:** HEAD `9fff8e9` (Phase 9 committed), clean working tree. Phase 10 changes are uncommitted.
- **Decisions:** SOCIAL `/create` implemented end-to-end; existing `assertExpirySanity` invariant (`> now+300`) unchanged, practical natural minimum **6m**; SOCIAL uses `canonicalHash: null` and is intentionally not deduped; no schema/package/dependency changes.
- **Prohibited files honored:** `src/db/schema.ts`, `package.json`, `bun.lock`, `src/core/pmamm.ts`, `src/workers/pythResolver.ts`, `src/core/autoClaim.ts`, `src/core/canonical.ts`, `.env`, Railway.

### 2. Root Cause & Implementation
- **`/predict` root cause (PROVEN):** `prediction` was already passed to both bots; the silent path was Telegram group `/predict` diverting to `sendDm(...)` with an empty catch (zero in-chat reply, zero log if DM failed). Command registration also ran only lazily inside `bot.init()` on the first webhook update, set `commandsRegistered` before the attempt, and swallowed `setMyCommands` failures, so `/predict` could remain absent from the menu. `BotCommand.is_ephemeral` is valid; schema was not the cause.
- **`/predict` fix:** exported idempotent/retryable `registerCommands`; boot-time `start()` in both polling/webhook modes with bounded wait; success/failure logging; one retry without `is_ephemeral` on 400; group path uses ephemeral reply when supported, otherwise a generic zero-leak public hint plus DM; DM/ephemeral failures logged; handler errors surfaced; Discord `includePredict` aligned with `prediction !== undefined`.
- **`/create` grammar:** `classifyCreateSpec` (quote-led→SOCIAL, `PRICE_PYTH`/ticker+above|below→PRICE, unquoted social-like→quote hint); legacy 5-token byte-compatible; natural `in <m|h|d>` and `by <HH:MM|Day HH:MM|YYYY-MM-DD HH:MM> UTC` with optional `$`, `_`, case-insensitive, next-upcoming weekday, past rejection, 6m minimum; SOCIAL quoted question 1–200 code points, verbatim, duration 6m–30d.
- **SOCIAL persistence:** `createMarketFromSpec` dispatcher; `createSocialMarketFromSpec` reuses `createMarketWithAuthority` with `truncateUtf8(question,32)` and 5000 bps; persists only on `sent===true && signature`; `markets` row `marketType:"SOCIAL"`, full question, `canonicalHash:null`, null Pyth fields, resolver/creator metadata, `status:"FUNDING"`, 0 targets/pool; `onConflictDoNothing(marketPda)`; ORIGIN/MIRROR syndication; `/resolve` compatibility preserved; PRICE path/dedup unchanged.
- **Composition:** new `src/bots/predictionWiring.ts` pure helper; `src/index.ts` builds once and spreads `...predictionWiring` into both Telegram and Discord factories; runtime test proves same prediction instance reaches both when enabled and none when disabled.

### 3. Actual Files Changed
- **Modified:** `src/bots/authorityOps.ts` +251; `src/bots/discord.ts` +40; `src/bots/telegram.ts` +347; `src/core/pythCreateSpec.ts` +478; `src/index.ts` +28; plus tests `jupPredict.bots`, `phase2.telegram`, `phase3.discord`, `pythCreatePersist`, `pythCreateSpec`.
- **New:** `src/bots/predictionWiring.ts`, `tests/phase10.socialCreate.test.ts`, phase 10 reports.
- **Final tracked diff:** 10 files, +1944/−170 (test-worker report); new files/docs untracked.

### 4. Exact Validation & Outcomes (final tree, Bun 1.4.5)
- `bun run typecheck` → exit 0, no diagnostics.
- Full `bun test` → **856 pass / 0 fail / 4932 expect() / 29 files / 6.21s**.
- Focused `jupPredict.bots` + `pythCreateSpec` + `phase10.socialCreate` → **67 pass / 0 fail / 306 expect() / 3 files**.
- Prohibited hashes unchanged: `schema.ts`, `package.json`, `bun.lock`, `pmamm.ts`, `pythResolver.ts`, `autoClaim.ts`, `canonical.ts`; `canonical.ts` diff empty; no new deps; no `.env`/Railway/scripts/mainnet/bot changes.
- F3 guard: seven-file SHA-256 + `git diff --name-only HEAD`; verified to fail on modification (non-destructive probe) and pass clean. F4 runtime composition test 3 pass. F5 Stage B Revision 2 accurately describes the guard; a superseded literal “six-file SHA-256 guard” phrase remains in the old section (doc-only).
- `/predict` group/DM, ephemeral fallback, DM failure warning, boot-time registration, setMyCommands, 400 fallback; natural/SOCIAL parser boundaries; SOCIAL persistence/simulation/DB-failure/`/resolve` compatibility all independently verified.

### 5. Findings & Dispositions
- **F3/F4/F5:** **CLOSED** — strong guard, runtime composition test, corrected report. Doc-only superseded phrase remains (Low/DEFERRED-doc).
- **Live production trigger:** **NOT VERIFIED (authorization)** — no bot start/live Telegram; privacy mode/admin status/`getMyCommands` require a live probe. Code causes are PROVEN and covered.
- **SOCIAL dedup:** intentionally absent (`canonicalHash:null`); a future social hash requires a schema change (prohibited).
- **6m minimum:** intentional due to unchanged `> now+300` canonical invariant; `in 5m` returns the clear 6m error.
- **No mainnet/bot/Railway/push.**

### 6. Final Status & Smallest Next Action
- **Status: `PASS` (bounded to local/static evidence).** Stage C gate PASS; all executable/static gates green.
- **Smallest next action:** after authorized production bot access, verify `getMe().can_read_all_group_messages`, `getMyCommands()` and a group `/predict@bot` probe; optionally remove the superseded doc phrase. No push/deploy/mainnet/bot action performed.

---

## [2026-12-07] Phase 11 — Telegram Group `/predict` Ephemeral & Immediate `/create` Cards (`PASS` bounded — local/static; live group delivery unverified)

### 1. Objective, Scope & Baseline
- **Objective:** Fix group `/predict` posting a persistent public hint instead of an ephemeral, dismissible reply; make `/create` (`PRICE_PYTH` and `SOCIAL`) immediately post and pin the live `WGN-XXXX` market card with bet buttons in the originating Telegram group / Discord channel, and persist the card message id for broadcaster refreshes.
- **Baseline:** HEAD `64a7f39` (Phase 10 committed/pushed), clean tree. Phase 11 changes are uncommitted.
- **Constraints honored:** no changes to `src/db/schema.ts`, `package.json`, `bun.lock`, `src/core/pmamm.ts`, `src/workers/pythResolver.ts`, `src/core/autoClaim.ts`, `src/core/canonical.ts`, `.env`, or Railway; no mainnet broadcast; no bot start; no push.

### 2. Root Causes & Implementation
- **`/predict` root cause:** `handlePredictCommand` attempted ephemeral only when the incoming update already had `ephemeral_message_id`; ordinary group commands fell through to an unconditional public `sendPredictGroupHint` + DM. `sendEphemeral`/`ephemeralBreakerTripped` required `ctx.callbackQuery` and were unreachable from a slash command.
- **`/predict` fix:** new native group ephemeral `sendMessage` with `ephemeral_message_parameters.receiver_user_id`, optional `reply_parameters.ephemeral_message_id`, inline `[✕ Dismiss]` using `x:ped:<8-char nonce>` (14 bytes ≤64), receiver-bound TTL store, `deleteEphemeralMessage`/fallback `deleteMessage(messageId!==0)`, fallback ladder ephemeral → DM → one dismissible auto-deleting public notice (never results). Group browse stays ephemeral; trade actions alert DM-only. Discord remains ephemeral.
- **`/create` root cause:** handlers discarded the create result into a single text reply; PRICE success became `"Market creation submitted."`. `authorityOps` only inserted an ORIGIN syndication with no `card_message_id`; `CardBroadcaster` skips rows without a message id (editor-only).
- **`/create` fix:** after real success, refresh + `hydrateMarket` (new `HeliusMarketListener.subscribeMarket` load→decode→ingest→subscribe→hydrate, wired in `src/index.ts`), load market, render/post the exact `/join` card with `WGN-XXXX` + `o:` bet buttons, best-effort pin, persist real `cardMessageId` with `isDirty:false` via new card-only `src/bots/syndicationCard.ts` upsert (never clobbers `joinTier`/`adminFeeUnlocked`/`lpDepositedUsdcE6`), and send an ephemeral confirmation. Dedup-existing links without double-posting; SIMULATED/`ok:false` remains text-only with zero card/pin/DB writes. Discord posts the embed/components card and pins best-effort.

### 3. Actual Files Changed
- **New:** `src/bots/syndicationCard.ts`; `tests/phase11.predictEphemeral.test.ts` (11); `tests/phase11.createCard.test.ts` (14); phase 11 reports.
- **Modified:** `src/bots/telegram.ts`, `src/bots/discord.ts`, `src/workers/heliusListener.ts`, `src/index.ts`; tests `jupPredict.bots`, `phase2.telegram`, `phase3.discord`, `phase2.workers`.
- **Tracked code/test diff:** 8 files, +840/−85 (per independent test-worker; build-worker reported +842/−85 before final doc/test alignment).

### 4. Exact Validation & Outcomes (final tree, Bun 1.4.5)
- `bun run typecheck` → exit 0, no diagnostics.
- Full `bun test` → **884 pass / 0 fail / 5076 expect() / 31 files / 3.22s**.
- Focused Phase 11 + workers → **68 pass / 0 fail / 250 expect() / 3 files**.
- Prohibited hashes unchanged: `schema.ts`, `package.json`, `bun.lock`, `pmamm.ts`, `pythResolver.ts`, `autoClaim.ts`; `canonical.ts` diff empty; no new deps; no `.env`/Railway/scripts/mainnet/bot changes.
- Ephemeral: group `/predict` and query use native ephemeral send; dismiss same-user deletes, other-user refused, expired handled, no `deleteMessage(chat,0)`; Discord ephemeral confirmed.
- Card: Telegram/Discord `/create` PRICE_PYTH/SOCIAL post `WGN-XXXX` card + bet buttons, pin attempted, `cardMessageId` persisted/isDirty false; card-only upsert preserves Co-Host fields; dedup no double-post; simulated no-op; `subscribeMarket` poolCache/subscription idempotent and wired into both factories.
- No mainnet/bot/Railway/push; Stage C gate `PASS` bounded to static/offline evidence.

### 5. Findings & Dispositions
- **No blocking findings.**
- **Live ephemeral delivery:** **NOT VERIFIED (authorization)** — depends on bot admin status/15s window; fallback ladder covers unsupported/rejected delivery. Live `getMyCommands`/admin check not run.
- **Pin permissions:** best-effort; Telegram `can_pin_messages`/Discord permission/50-pin errors swallowed while card/persistence succeed.
- **Co-Host preservation:** structurally proven via card-only upsert conflict set; not exercised against live Postgres.
- **Unknown/expired dismiss nonce:** visible quiet alert (answered once, no delete), not silent.
- **Permanent-breaker predicate** ignores 403 permission errors; fallback attempts continue.
- **Forum topics:** ephemeral/card sends do not pass `message_thread_id` (pre-existing; out of scope).

### 6. Final Status & Smallest Next Action
- **Status: `PASS` (bounded to local/static evidence).** Stage C gate PASS; all executable/static gates green.
- **Smallest next action:** after authorized production bot access, verify a group `/predict` ephemeral with a Dismiss tap (bot admin status/15s window), a group `/create` card post + pin + `/wager` interaction, and `getMyCommands`; if pinning is unavailable, confirm the card still posts and persists. No push/deploy/mainnet/bot action performed.

---

## [2026-12-07] Phase 12 — PREDICT pm-AMM Minimum $10 → $3 (`PASS` bounded — local/static/fake seams; no live chain/bot)

### 1. Objective, Scope & Baseline
- **Objective:** Lower the PREDICT pm-AMM production minimum wager from `$10.00` (`10_000_000n`) to `$3.00` (`3_000_000n`), including SOL USD-equivalent, across core validation, Relayer/anti-drain checks where present, Telegram/Discord bots, card quick-bet presets, `/help`, and Telegram `setMyCommands`; keep Jupiter `/predict` at `$5.00` (`5_000_000n`).
- **Baseline:** HEAD `64a7f39`, with uncommitted Phase 11 changes preserved. Phase 12 changes are uncommitted.
- **Decisions:** D1 approved — add production-only `$3` floor to core `assertWagerSpendCaps` for USDC and SOL USD-equivalent; keep dev `$1` absolute floor and `$2 DEV_SAFETY_CAPS` cap unchanged. D2 approved — leave beta disclosure `$10–$100 recommended` unchanged.
- **Constraints honored:** no changes to `src/db/schema.ts`, `package.json`, `bun.lock`, `src/core/jupPredict.ts`, `src/workers/pythResolver.ts`, `src/core/autoClaim.ts`, `.env`, or Railway; no `DEV_SAFETY_CAPS`/`max_tx_usdc_e6` relaxation; no mainnet/bot/push.

### 2. Findings & Implementation
- **Premise correction:** the `$10` was a production **ticket/UI** minimum (`MIN_PRODUCTION_WAGER_USDC_E6`), not a core constant; core enforced the documented `$1` absolute floor. `$3` is now the production floor; dev remains `$1` floor / `$2` cap.
- `src/config.ts`: `MIN_PRODUCTION_WAGER_USDC_E6 = 3_000_000n`; `PRODUCTION_USDC_PRESETS_E6 = [3_000_000n, 5_000_000n, 10_000_000n]`; decoys unchanged (`MAX_SEED_USDC_E6=10M`, `DEV_SAFETY_CAPS.MAX_WAGER_USDC_E6=2M`, `MIN_WAGER_LAMPORTS=0.01 SOL`).
- `src/bots/assetConvert.ts`: shared `MIN_PRODUCTION_WAGER_USDC_E6`/`PRODUCTION_USDC_PRESETS_E6`; removed duplicate floor/SOL targets; `minWagerFloorUsdcE6(false)=3M`, `(true)=1M`; added shared `validateWagerFloor`.
- `src/wallet/manager.ts` `assertWagerSpendCaps`: production-only USDC `amountRaw < 3M` and SOL `usdcEquivalentE6 < 3M` floors (`<`, exact $3 accepted); dev `$1` floor/$2 cap and user `maxTx` unchanged.
- `src/core/pmamm.ts`/relayer: audited; no production bypass or `$10` anti-drain minimum; no logic change. `src/core/canonical.ts`: comments only (`$3/$5/$10`).
- Bots: Telegram/Discord SOL messages, `/help`, Telegram `setMyCommands`, Discord slash description all `(min $3)`; quick-bet presets `$3/$5/$10`; USDC floor messages render `$3` from the shared constant.
- `scripts/verify-phase4.ts`: verifier expectations updated for the new preset ladder.
- Tests updated: `phase4.launch`, `phase3_5.regression`, `phase2.card`, `phase1.canonical`; added `tests/phase12.minWager.test.ts`; Jupiter tests prove `$3/$4.99` reject, `$5` accept; bot copy assertions.
- `JUP_PREDICT_MIN_ORDER_USDC_E6` remains `5_000_000n`; `jupPredict.ts`/`predictUi.ts` untouched.

### 3. Actual Files Changed (Phase 12 set)
- Source/scripts: `src/config.ts`, `src/bots/assetConvert.ts`, `src/wallet/manager.ts`, `src/core/canonical.ts` (comments), `src/bots/telegram.ts`, `src/bots/discord.ts`, `scripts/verify-phase4.ts`.
- Tests: `tests/phase4.launch.test.ts`, `phase3_5.regression.test.ts`, `phase2.card.test.ts`, `phase1.canonical.test.ts`, `jupPredict.test.ts`, `jupPredict.bots.test.ts` (static audit re-pin for canonical comments), `phase2.telegram.test.ts`, `phase3.discord.test.ts`, new `tests/phase12.minWager.test.ts`.
- Docs: phase 12 reports; this memory entry.
- Combined working tree still includes the earlier uncommitted Phase 11 changes; Phase 12 did not alter Phase 11 files except bot/test files it necessarily extended.

### 4. Exact Validation & Outcomes (final tree, Bun 1.4.5)
- `bun run typecheck` → exit 0, no diagnostics.
- Full `bun test` → **897 pass / 0 fail / 5118 expect() / 32 files / 2.45s**.
- Focused 8-file suite → **319 pass / 0 fail / 1673 expect() / 8 files**; Phase 11 regression → **68 pass / 0 fail / 250 expect()**.
- Boundary evidence: `$2.99`/`2_999_999n` USDC reject, `$3`/`$5` accept; SOL USD-equiv below `$3` reject, exactly `$3`/above accept; dev `$3` rejected by `$2` cap (not min), `$1` passes, `$2.01` rejected; user cap enforced; zero tx/fake send on rejection.
- Stale `min $10`/`at least $10` grep across `src/`/`scripts/` → no matches. Remaining `$10` references are legitimate (seed cap, beta `$10–$100` disclosure, dev/Co-Host caps, Jupiter `$5/$10` presets).
- Six prohibited hashes unchanged; `pmamm.ts`/`predictUi.ts` no diff; `canonical.ts` comments-only; no new deps; no `.env`/Railway/scripts-mainnet/bot changes.
- No mainnet/bot/Railway/push; Stage C gate `PASS` bounded to local/static/fake seams.

### 5. Findings & Dispositions
- **No blocking findings.**
- **Core production floor:** implemented in `assertWagerSpendCaps`; dev path remains `$1` floor/`$2` cap. `DEV_SAFETY_CAPS_CONFLICT: YES` but mode-scoped and intentionally unchanged.
- **Confirm-time SOL refloor** at `telegram.ts:2116` is `1n` in production — pre-existing, not a bypass; `$3` is enforced before send by `validateWagerFloor`/`assertWagerSpendCaps`.
- **Jupiter `/predict` `$5`:** unchanged and regression-tested.
- **Beta `$10–$100` disclosure:** intentionally left unchanged (recommendation band, not minimum).

### 6. Final Status & Smallest Next Action
- **Status: `PASS` (bounded to local/static/fake-seam evidence).** Stage C gate PASS; all executable/static gates green.
- **Smallest next action:** after authorized live testing, verify a `$3` production PREDICT wager end-to-end (USDC and SOL-equivalent) and confirm Jupiter `/predict` still rejects below `$5`; no push/deploy/mainnet/bot action performed.

---

## [2026-12-07] Phase 13 — `/create <pool>` Seeding + Resolved-LP Settlement (`PASS` bounded — local/static/fake seams; no live chain/bot)

### 1. Objective, Scope & Baseline
- **Objective:** Support optional upfront USDC pool seeding inside `/create` for `PRICE_PYTH` and `SOCIAL` using the existing deposit path; automate creator/Co-Host LP settlement after resolution; add a DM `/portfolio` LP fail-safe.
- **Baseline:** HEAD `608f5c5`, clean tree. Phase 13 changes are uncommitted.
- **Decisions:** D1 — resolved markets reject `withdrawLiquidity`; use the validated **`claimLpResiduals` → `claimWinnings`** path. D2 — seed range **$2.00–$10.00 USDC** for now/testing; no `MAX_SEED`/user-cap increase; `50` examples rejected under defaults. D3 — reuse the Phase 9 guarded relayer claim path; no separate `CloseAccount`.
- **Constraints honored:** no changes to `src/db/schema.ts`, `package.json`, `bun.lock`, `src/core/jupPredict.ts`, `src/workers/pythResolver.ts`, `.env`, or Railway; no mainnet/bot/push.

### 2. Root Findings & Implementation
- **Parser:** optional leading pool (`$`, `_`/`,`, ≤6 decimals) for seeded `PRICE_PYTH`/natural/SOCIAL; `poolUsdcE6:null` for pool-less forms; malformed → `INVALID_POOL`; `1INCH` remains a ticker; legacy/natural/SOCIAL preserved.
- **Pre-flight (before `createMarketWithAuthority`):** creator DM wallet + encrypted keys; `$2 <= seed <= $10`; `seed <= user.maxTxUsdcE6`; live USDC ATA balance `>= seed`. Deterministic failure → zero create/seed/DB writes. `50` intentionally rejected; tests use `$2/$5/$10` and reject `$1.99`/`$10.01`/`50`.
- **Create-then-seed:** create → simulation gate → persist market/syndication → inject `seedLiquidity` (`executeDepositLiquidity`) only on `sent===true && signature`; `seed:<pda>` idempotency; verify `lp_positions`; dedup `EXISTING_MARKET` no seed; seed failure keeps the market/card and adds `/join ... cohost` retry hint. Card hint success `💧 Pool seeded with $X.XX USDC.`.
- **LP tracking:** existing `lp_positions` (creator + Co-Host); no schema change. `markLpPositionsWithdrawnForUser` sets `withdrawn=true` and decrements `markets.poolUsdcE6` clamped at 0.
- **Corrected resolved-LP settlement:** `withdrawUserMarketLiquidity` uses raw `BigInt(lp.shares)` + checkpoint/cum; zero/checkpoint-equal → `NOTHING_TO_WITHDRAW` with 0 decrypt/send; non-zero → one guarded tx with idempotent YES/NO ATA creates, 1.4M CU, `claimLpResiduals` + `claimWinnings`; **no `withdrawLiquidity`/`executeWithdrawLiquidity`/separate `CloseAccount`**; USDC delta receipt; separate `inFlightLp` coalesces auto+manual to 1 send/1 decrypt; live gate/retry/per-user isolation.
- **Auto:** `autoClaimResolvedMarket` runs trader claims first, then an isolated LP participant loop with `lpWithdrawn/lpSkipped/lpFailed`; LP failure never alters trader summary.
- **DM fail-safe:** `c:<CODE>:LP` (14 bytes ≤64/≤100), DM-only/server-derived; group/forged refused; `WITHDRAWN`/`NOTHING_TO_WITHDRAW`/retry copy; mark syndications dirty after settlement.

### 3. Actual Files Changed
- **Source:** `src/config.ts` (`MIN_POOL_SEED_USDC_E6=2M`, no cap raise), `src/core/pythCreateSpec.ts`, `src/bots/authorityOps.ts`, `src/core/pmamm.ts`, `src/core/autoClaim.ts`, `src/bots/cardRenderer.ts`, `src/bots/telegram.ts`, `src/bots/discord.ts`, `src/index.ts`.
- **Tests:** six new `tests/phase13.*` files; `tests/jupPredict.bots.test.ts` guard re-pin for the authorized `pmamm`/`autoClaim` changes and added `jupPredict` to the protected hash set (length 8).
- **Docs:** phase 13 reports; this memory entry.

### 4. Exact Validation & Outcomes (final tree, Bun 1.4.5)
- `bun run typecheck` → exit 0, no diagnostics.
- Full `bun test` → **951 pass / 0 fail / 5404 expect() / 38 files / 3.18s**.
- Focused 4-file → **69 pass / 0 fail / 347 expect()**; Phase 13 six files → **54 pass / 0 fail / 286 expect()**.
- Prohibited hashes unchanged: `schema.ts`, `package.json`, `bun.lock`, `jupPredict.ts`, `pythResolver.ts`. `pmamm.ts`/`autoClaim.ts` changed only under the authorized Phase 13 scope; guard re-pinned and still hash-locks prohibited files.
- Evidence: seed `$1.99`/`$10.01`/`50` reject with 0 create/seed/DB writes; `$2/$5/$10` accepted (caps/balance permitting); create→seed→hydrate→card; seed failure card fallback; zero/checkpoint-equal LP no-op; race 1 send/1 decrypt; live-off 0 sends; auto/manual retry; DM LP callback binding.
- No mainnet/bot/Railway/push; Stage C gate `PASS` bounded to offline/static/fake seams.

### 5. Findings & Dispositions
- **No blocking findings.** The original `withdrawLiquidity` post-resolution request was corrected to `claimLpResiduals → claimWinnings` with explicit user approval.
- **Live tier:** **NOT VERIFIED (authorization)** — no on-chain seed/claim/withdraw was broadcast; all evidence is offline/static/fake-seam.
- **Seed policy:** `$2–$10`; `50` unsupported under current caps; no cap increase.
- **LP economics:** auto-return is current claimable LP value, not guaranteed to equal the original seed; LP position PDA rent remains (protocol).
- **DB ledger risk:** `executeDepositLiquidity` may swallow `lp_positions` write errors; seed path verifies/warns but full reconciliation is a follow-up.
- **Single-process locks:** `inFlightLp` is process-local; DB `withdrawn` + on-chain state provide retry safety; multi-instance reconciliation is future work.

### 6. Final Status & Smallest Next Action
- **Status: `PASS` (bounded to local/static/fake-seam evidence).** Stage C gate PASS; all executable/static gates green.
- **Smallest next action:** after explicit live authorization, run a controlled `$5` seeded PRICE_PYTH market + resolution/LP settlement canary and verify the DM LP fail-safe; no push/deploy/mainnet/bot action performed.

---

## [2026-12-07] Phase 14 — Multi-Co-Host UX, Reliable LP Ledger & Multi-LP Settlement (`PASS` bounded — offline/static/fake seams; no live chain/bot)

### 1. Objective, Scope & Baseline
- **Objective:** Any user (multiple per group/mirrored groups) can tap `[ 💧 Co-Host ]`, seed USDC via a private ephemeral card (presets + custom), cards show `Co-hosts: N`, and every co-host receives Phase 13’s automatic `claimLpResiduals` → `claimWinnings` settlement.
- **Baseline:** HEAD `608f5c5`, with uncommitted Phase 13 changes preserved. Phase 14 changes are uncommitted.
- **Constraints honored:** no schema change (`lp_positions` proven multi-user), no `package.json`/`bun.lock`/`jupPredict.ts`/`pythResolver.ts`/Railway changes; no post-resolution `withdrawLiquidity`; no mainnet/bot/push.

### 2. Findings & Implementation
- **`lp_positions` reuse (PROVEN):** non-unique `(market_pda,user_id)` index; multiple distinct users and repeated same-user deposits are supported; one row per (market,user) with accumulated `usdcContributedE6`; creator seed + co-hosts share the table. **No schema change.**
- **Ledger reliability:** `executeDepositLiquidity` no longer silently swallows the DB write after on-chain success. New persistence path uses row locks/`FOR UPDATE`, bounded transient retry, post-failure re-read verification (no double count), `ledgerPersisted` + loud secret-free `LEDGER_WRITE_FAILED`, and marks syndications dirty. Bots warn privately if ledger persistence needs reconciliation.
- **Card/UI:** `MarketCardModel.cohostCount`; `Co-hosts: N` (Telegram/Discord) from `COUNT(DISTINCT user_id)` active `lp_positions`; repeated deposits count once; broadcaster uses one batched query (no N+1); `[ 💧 Co-Host ]` is visible on all non-terminal cards (`FUNDING`/`ACTIVE`/`LIVE`) even when count>0 and hidden/rejected on `LOCKED`/`RESOLVED`/`REFUNDED`.
- **Ephemeral Co-Host UX:** public `c:<CODE>` opens a private panel with pool/co-host count, USDC balance, presets `$2/$5/$10` filtered by `$2–$10`/user cap/live balance, `[ ✏️ Custom Amount ]`, and receiver-bound `[ ✕ Dismiss ]` (`x:ped`).
  * Telegram custom amount uses a dedicated `pendingCohostAmount` DM prompt checked before `handleImportText`, mutually exclusive with key import; a numeric amount is never parsed as key material; non-numeric does not reach import.
  * Discord uses native `ModalBuilder`/`TextInputBuilder`; custom IDs ≤100.
  * Pre-flight before deposit: non-terminal market, wallet/keys, `$2–$10`, user cap, live USDC, live-trading gate; rejection → 0 deposit/DB writes. Success → reliable ledger row, hydrate/refresh, card dirty, private receipt with amount/pool/Solscan.
- **Multi-LP settlement:** Phase 13 `defaultListLpParticipants`/`autoClaimResolvedMarket` already discovers all distinct `lp_positions` users, uses per-user isolation, zero-residual short-circuit, `inFlightLp`, and `c:<CODE>:LP`; no settlement-path change required. Tests prove 3 co-hosts settle, one error does not block others, zero-residual = 0 decrypt/send, no `withdrawLiquidity` post-resolution.

### 3. Actual Files Changed
- **Source:** `src/core/pmamm.ts` (ledger reliability/count), `src/index.ts` (pass-through/count/hydration), `src/bots/cardRenderer.ts` (count/render/button), `src/workers/cardBroadcaster.ts` (batched count), `src/bots/telegram.ts`/`src/bots/discord.ts` (ephemeral panel/presets/custom/modal/Dismiss/pre-flight/receipt).
- **Tests:** new `tests/phase14.cohostLedger.test.ts`, `.cohostCard`, `.cohostEphemeral.telegram`, `.cohostEphemeral.discord`, `.multiLpSettlement`; updated legacy `phase2.card`, `phase2.telegram`, `phase3.discord`, `phase3_5.regression`; `tests/jupPredict.bots.test.ts` guard re-pin for authorized `pmamm`/`cardBroadcaster`.
- **Docs:** phase 14 reports; this memory entry.

### 4. Exact Validation & Outcomes (final tree, Bun 1.4.5)
- `bun run typecheck` → exit 0, no diagnostics.
- Full `bun test` → **998 pass / 0 fail / 5620 expect() / 43 files / 2.37s**.
- Focused 6-file (guard + Phase 14) → **77 pass / 0 fail / 323 expect()**; Phase 14 5 files → **47 pass / 0 fail / 205 expect()**.
- Prohibited hashes unchanged: `schema.ts`, `package.json`, `bun.lock`, `jupPredict.ts`, `pythResolver.ts`. No `.env`/Railway/scripts/mainnet; no new deps.
- Evidence: ledger failure/retry/re-read tests; `Co-hosts:3` and repeat-deposit count once; button visible non-terminal/hidden terminal; Telegram import-isolation and Discord modal; preflight zero-send/DB; 3 co-hosts settle with per-user isolation; `c:<CODE>:LP`; `withdrawLiquidity` trap count 0.
- No mainnet/bot/Railway/push; Stage C gate `PASS` bounded to offline/static/fake seams.

### 5. Findings & Dispositions
- **No blocking findings.**
- **Real Postgres `FOR UPDATE`/SQL** not exercised; fakes model it. Residual for release integration.
- **Multi-LP participant query** is injected in tests, not executed against a live DB.
- **Same-ms ledger marker under-count across restart** remains DEFERRED; exactly-once would need an idempotency column/schema change.
- **No DB UNIQUE** on `(market_pda,user_id)`; application upsert keeps one row per user/market; future unique constraint would require migration.
- **Live tier NOT VERIFIED** (no on-chain deposit/settlement/bot).
- **Legacy card tests** updated to `Co-hosts: N`/persistent button; not weakened.

### 6. Final Status & Smallest Next Action
- **Status: `PASS` (bounded to offline/static/fake-seam evidence).** Stage C gate PASS; all executable/static gates green.
- **Smallest next action:** after live authorization, verify a 3-co-host same-group market updates `Co-hosts: 3` and all 3 receive Phase 13 auto-settlement; optionally add a Postgres-backed ledger test. No push/deploy/mainnet/bot action performed.

---

## [2026-12-07] Phase 15 — Final Code-Freeze Surgical Fixes (`PASS` bounded — offline/static/fake seams; no live chain/bot)

### 1. Objective, Scope & Baseline
- **Objective (only the 3 audit-approved fixes):** (1) valid `executeDepositLiquidity` transaction (1.4M CU + priority fee, idempotent USDC ATA create, atomic conditional LpPosition rent funding); (2) remove silent critical-path swallowing with a shared secret-free logger; (3) clean SOL preflight on Jupiter `/predict` buy/sell/claim.
- **Baseline:** HEAD `e0a5d2c`; only untracked `docs/reports/wagenn_reality_audit_e0a5d2c.md`; Phase 15 changes uncommitted.
- **Constraints honored:** no schema/package/bun.lock/`src/workers/pythResolver.ts`/`src/core/jupPredict.ts`/Railway changes; no new commands/UX/features; no mainnet/bot/push.

### 2. Root Findings & Implementation
- **Deposit tx was under-constructed:** bare PREDICT instruction; no CU budget, no USDC ATA create, no LpPosition PDA rent. SDK high-level uses `CU.HEAVY=1.4M` + ATA create; program has `init_if_needed, payer=signer` for `LpPosition` (145 B), so the user—not the relayer fee payer—must fund ~1,386,840 lamports.
- **Fix 1:** instruction order `[SetComputeUnitLimit(1_400_000), SetComputeUnitPrice(priority), idempotent USDC ATA create?, SystemProgram.transfer?, depositLiquidity]`; priority fee fallback 25,000 on RPC error/non-finite; ATA create only when missing (payer relayer); rent transfer only when LpPosition PDA absent AND user lamports < dynamic rent; exact shortfall capped 2,000,000; same atomic tx; fee payer relayer, signers [relayer,user]; 1,232 guard. Measured worst-case tx **746 B**. Try/catch logs redacted `DEPOSIT_EXECUTION_FAILED`; ambiguous `BlockhashExpired`/send errors use `DEPOSIT_UNCONFIRMED` (never “no funds moved”); ledger throw/`persisted:false` returns `executed:true` + signature + `ledgerPersisted:false` + redacted `ledger.error`; LP-share read failure logs.
- **Fix 2:** new `src/core/safeError.ts` single redactor/no-throw log helpers; `autoClaim.ts` imports shared `safeErrorMessage`; all audited catches now log (Telegram/Discord Co-Host/join/resolve/create/balance, index lookup/relayer/deposit, pmamm fetch/build/send/ledger/LP-share, authorityOps seed/syndication). Redaction covers PEM/DB/HTTP/WS URLs, credentials/Bearer, long int arrays (including labeled), 64-hex, base64, base58, 200 cap.
- **Fix 3:** new `src/core/predictSolPreflight.ts`; `PREDICT_MIN_SOL_LAMPORTS=5_000_000n`; exact message; Telegram/Discord buy/sell/claim checks SOL after wallet and before any Jupiter mutation; 0 SOL → alert + 0 mutation calls; read error fail-closed; no connection → skip (unit fakes); funded proceeds; `jupPredict.ts` untouched.

### 3. Actual Files Changed
- **Source:** `src/core/pmamm.ts`, `src/core/autoClaim.ts`, `src/core/safeError.ts` (new), `src/core/predictSolPreflight.ts` (new), `src/bots/telegram.ts`, `src/bots/discord.ts`, `src/index.ts`, `src/bots/authorityOps.ts`.
- **Tests:** new `tests/phase15.depositTx.test.ts`, `tests/phase15.logging.test.ts`; updated `tests/phase14.cohostLedger.test.ts`, `tests/jupPredict.bots.test.ts`; guard re-pinned `pmamm.ts`/`autoClaim.ts` (9 entries; five prohibited files double-gated).
- **Docs:** phase 15 reports; this memory entry.

### 4. Exact Validation & Outcomes (final tree, Bun 1.4.5)
- `bun run typecheck` → exit 0, no diagnostics.
- Full `bun test` → **1027 pass / 0 fail / 5789 expect() / 45 files / 2.71s**.
- Focused (logging + jupPredict bots + depositTx) → **59 pass / 0 fail / 273 expect() / 3 files**.
- Deposit tx: **746 B ≤ 1,232**; CU/priority/ATA/rent/ledger conditions verified.
- Logging: P15-C1 labeled-int-array leak **CLOSED** (zero key digits; `[redacted]`); P15-C2 0-SOL buy/sell/claim mutation-call assertions **CLOSED**.
- Prohibited hashes unchanged: `schema.ts`, `package.json`, `bun.lock`, `pythResolver.ts`, `jupPredict.ts`; no `.env`/Railway/scripts/mainnet; no new deps.
- No mainnet/bot/Railway/push; Stage C gate `PASS` bounded to offline/static/fake seams.

### 5. Findings & Dispositions
- **No blocking findings.**
- **P15-C1:** **CLOSED** (redaction ordering + bracket handling + regression test).
- **P15-C2:** **CLOSED** (0-SOL Telegram/Discord buy/sell/claim assertions; funded paths unchanged).
- **Live tier:** **NOT VERIFIED (authorization)** — no on-chain simulate/deposit; next is an authorized `$0 simulateTransaction` with 0-SOL user + 1.4M CU, then a `$2` Co-Host canary.
- **Residual:** funded-sell positive `close=1` assertion not separately added (Low, pre-existing); rent/ATA subsidy bounded per tx but not per day beyond velocity limits; post-broadcast confirmation ambiguity remains a pre-existing guarded-send property.

### 6. Final Status & Smallest Next Action
- **Status: `PASS` (bounded to offline/static/fake-seam evidence).** Stage C gate PASS; all executable/static gates green.
- **Smallest next action:** authorized `$0` `simulateTransaction` for a fresh 0-SOL user on a seeded market with 1.4M CU; log `unitsConsumed`/error; then a single `$2` live Co-Host canary and resolution/auto-settlement canary. No push/deploy/mainnet/bot action performed.

---

## [2026-12-07] Phase 16 — Ephemeral Private-DM Formatting & Buttons Fix (`PASS` bounded — offline/static/fake seams; live Telegram NOT VERIFIED)

### 1. Objective, Scope & Baseline
- **Objective:** Fix `sendEphemeral` in `src/bots/telegram.ts` so private-DM confirmation tickets (notably `/predict` buy confirm) render as normal HTML messages with clickable inline buttons, never pass `ephemeral_message_parameters`, and never trip/consult the group-only ephemeral breaker. Group fallback DMs must preserve HTML + buttons; group zero-leak semantics must remain intact.
- **Scope:** ONLY `src/bots/telegram.ts` (`sendDm`, `sendEphemeral`) plus focused tests in `tests/`. Zero new commands/features/UX redesign/schema/package changes; no live bots/txs/pushes.
- **Baseline:** HEAD `308381d`, clean worktree; `bun run typecheck` exit 0; full `bun test` = **1027 pass / 0 fail / 5789 expect / 45 files**.

### 2. Root Cause & Implementation
- **Root cause (PROVEN from code):** `sendEphemeral` always sent `ephemeral_message_parameters`. Telegram rejects that in private chats; the `catch` fallback called `showAlert` + `sendDm(ctx, text)`, and `sendDm` sent plain text with no `parse_mode`/`reply_markup` — so HTML tags showed raw and Confirm/Cancel buttons vanished.
- **Fix:** New private branch placed **before** the breaker check: sends `ctx.api.sendMessage(chatId, text, { parse_mode:"HTML", ...(buttons.length>0 ? {reply_markup: toInlineKeyboard(buttons)} : {}) })`, safely answers the callback, returns `null`; no ephemeral params, no streak/breaker mutation. Catch and already-tripped-breaker branches now `sendDm(..., { parseMode:"HTML", buttons })`; breaker keeps `showAlert`. `sendDm` gained optional `{parseMode?, buttons?}` while its no-options path remains the exact original 2-arg call for ~30 plain call sites.
- **Excluded:** `sendPredictEphemeral` and `issueConfirmQuoteForCommand` (already private-guarded; group-only ephemeral senders) untouched.
- **Caller safety:** all 9 `sendEphemeral` sites null-safe; `deleteEphemeral` early-returns without a numeric `ephemeralMessageId`; `attachMeta` only on non-null.

### 3. Files Changed
- **Source:** `src/bots/telegram.ts` — `sendDm` (513–537), `sendEphemeral` (558–622); group ephemeral send block byte-identical.
- **Tests:** `tests/jupPredict.bots.test.ts` (private harness rejects private ephemeral sends; private ticket asserts HTML + Confirm/Cancel + no ephemeral params + no breaker trip; two mandated `deleteEphemeralMessage true→false` flips); `tests/phase2.telegram.test.ts` (group fallback rich-DM assertions; new tripped-breaker regression test).
- **Docs:** `docs/reports/phase_16_stage_a_report.md`, `_stage_b_report.md`, `_stage_c_report.md`, `phase_16_report.md`; this memory entry.

### 4. Exact Validation & Outcomes (final tree, Bun 1.4.5)
- `bun run typecheck` → exit 0, no diagnostics.
- Full `bun test` → **1028 pass / 0 fail / 5809 expect() / 45 files** (baseline +1 = one new breaker test).
- Focused 5-file (changed + phase11/14/15 regression) → **163 pass / 0 fail / 723 expect() / 5 files**.
- Changed 2-file → **129 pass / 0 fail / 571 expect() / 2 files**.
- `git diff --stat` → **3 files changed, +156 / −6**; `git diff --name-only` exactly the 3 authorized files; no package/schema/bun.lock/config/docs product changes.
- Pre-fix relevance probe (build-worker): 2 suites against reverted HEAD → **7 fail / 122 pass**, including private flow + strengthened group fallback + breaker tests; fixed source restored and SHA-256 verified.
- Stage C independent verification: PASS recommendation; group ephemeral block extracted as IDENTICAL vs HEAD; no skip/only/any/ts-ignore; no live/network/tx operations.

### 5. Findings & Dispositions
- **Private-DM bug (F16): CLOSED** — HTML + buttons preserved in private sends, zero ephemeral params, no breaker trip; group catch/breaker fallbacks deliver rich DMs with zero group leak.
- **F16-C7 extra Co-Host "Use /join …" DM on `null`: DEFERRED** — pre-existing at HEAD (private catch also returned null), not a regression; out of scope.
- **F16-C8 private tickets not tracked for delete/edit, tokens expire 60 s: DEFERRED (intended)** — consequence of returning null for normal messages.
- **Live Telegram provider acceptance of private HTML + inline keyboard: BLOCKED/UNVERIFIED** — no live authorization; evidence tier is offline fakes + existing in-repo private HTML send patterns.

### 6. Final Status & Smallest Next Action
- **Status: `PASS` (bounded to offline/static/fake-seam evidence).** All executable gates green; independent review PASS; no material unresolved in-scope finding.
- **Smallest next action:** with explicit authorization, run one live private-DM `/predict` buy-ticket canary to confirm Telegram accepts the HTML + Confirm/Cancel keyboard; no push/deploy/bot/tx performed. No in-scope code work remains.

### 7. Post-Entry Authorization — Git Commit & Push
- After this entry was written, the user explicitly authorized `git add commit push`.
- Commit `bfd3912` on `main` (`fix: render private Telegram tickets with HTML and buttons`) staged exactly the 3 code/test files + 4 Phase 16 reports + this memory entry: 8 files, +706 / −6.
- Push result: `308381d..bfd3912 main -> main` to `origin` (`git@github.com:Collins369/wagenn.git`), exit 0; worktree clean and `main...origin/main` synced.
- This supersedes the "no push performed" wording above for this authorization only. No deploy, bot start, Railway change, transaction, or live operation occurred.

---

## [2026-12-08] Phase 17 — Telegram `/predict` Single-Ack Fix (`PASS` bounded — offline/unit/fake seams; live Telegram NOT VERIFIED)

### 1. Objective, Scope & Baseline
- **Objective:** Fix double-`answerCallbackQuery` in Telegram `/predict` handling so 0-SOL/preflight alerts, expired-token alerts, guard failures, and post-ack Jupiter/RPC errors are not downgraded/lost by an earlier acknowledgement.
- **Scope:** ONLY `src/bots/telegram.ts` + `tests/jupPredict.bots.test.ts`. Zero new commands/features/schema/package changes; **no commit/push/deploy** (explicit guardrail) and no live bots/txs.
- **Baseline:** clean `main` at `828bfcf`; `bun run typecheck` exit 0; full `bun test` = **1028 pass / 0 fail / 5809 expect / 45 files**.

### 2. Root Cause & Implementation
- **Root cause (PROVEN):** branches acknowledged the callback before validation (`answerQuiet` or `"Submitting…"`), then rejection paths called `showAlert` — a second `answerCallbackQuery` rejected by Telegram; `showAlert`'s catch downgraded it to a plain DM. Router's early token-probe (`probe == null`) was the real TTL-expiry path for every action.
- **Fix:**
  - Removed premature acks for malformed `j:` (`!parsed`), expired token (`!probe`), `ticket`, `buy`, `sell/claim`.
  - Buy acks `"Submitting…"` only after `solPreflight.ok`, before slow `getMarket`/`prepareBuyOrder`/`submitOrder`; sell/claim acks `"Selling…"`/`"Claiming…"` likewise.
  - `replyPredictError` gained optional `{alreadyAnswered?: boolean}`; when true it `sendDm`s the error and never calls `showAlert`. Post-ack buy/position catches pass it.
  - `handlePredictTicket`: private `sendEphemeral` owns the single ack; defensive group ack only when `sent != null && chat.type !== "private"`.
  - Group policy, private browse, `cancel`, and helper semantics unchanged.
- **Deferred same-class paths:** browse (`event`/`market`) error paths, non-`j:` undecodable callbacks, wager confirm flow. `!deps.prediction` 0-ack edge is statically unreachable.

### 3. Files Changed
- **Source:** `src/bots/telegram.ts` (+18/−10 net; `replyPredictError`, `handlePredictTicket`, `handlePredictBuy`, `handlePredictPositionAction`, `handlePredictCallback`).
- **Tests:** `tests/jupPredict.bots.test.ts` (+332/−5): value import `JupPredictError`; injectable prepare/submit/close/claim errors; harness mutable clock + `setNow`; `telegramToTicketButton`/`answerCallsSince`; 11 new exact-count tests in `describe("Telegram /predict single-ack contract")`.
- **Docs:** Phase 17 stage A/B/C + consolidated reports; this memory entry.

### 4. Exact Validation & Outcomes (final tree, Bun 1.4.5)
- `bun run typecheck` → exit 0, no diagnostics.
- Full `bun test` → **1039 pass / 0 fail / 5870 expect() / 45 files** (baseline +11 tests exactly).
- Focused 3-file (`jupPredict.bots`, `jupPredict.tokens`, `phase11.predictEphemeral`) → **72 pass / 0 fail / 305 expect()**.
- `git diff --stat` → **2 files changed, +350 / −10**; no package/schema/lock/config/docs-in-tree changes.
- Pre-fix relevance probe (build-worker): restoring HEAD `telegram.ts` → all **11 new tests fail** (`Expected 1 / Received 2`); fixed source restored and re-verified.
- Stage C independent verification: PASS recommendation; per-path ack table exactly 1 for all in-scope reachable paths; no skips/`any`/`ts-ignore`; offline only.

### 5. Findings & Dispositions
- **Double-ack bug (F17): CLOSED** — single ack for malformed/expired/ticket/buy/sell/claim; post-ack errors DM'd.
- **F17-C4 (`!deps.prediction` 0-ack): DEFERRED** — statically unreachable under `predictEnabled`/token-issuance wiring.
- **F17-C5 (group ticket-success guard untested): DEFERRED** — group trade actions diverted; logic statically sound.
- **F17-C6 (browse/non-`j:`/wager same-class): DEFERRED** — out of scope, unchanged.
- **Live Telegram semantics: BLOCKED/UNVERIFIED** — no live authorization; fake API does not enforce one-answer.

### 6. Final Status & Smallest Next Action
- **Status: `PASS` (bounded to offline/unit/fake-seam evidence).** All executable gates green; independent review PASS; no blocking in-scope finding.
- **Smallest next action:** optional authorized live private-DM `/predict` canary to observe one alert + DM error path; no in-scope code work remains. No commit/push/deploy/bot/tx performed.

---

## [2026-12-08] Phase 18 — Pre-Signed External Signer Guard (`PASS` bounded — offline/unit/fake seams; live provider NOT VERIFIED)

### 1. Objective, Scope & Baseline
- **Objective:** Update `signAndSubmitJupTx` in `src/core/jupPredict.ts` so Jupiter Polymarket 2-signer builds (slot 0 = user DM wallet fee payer, slot 1 = external signer already pre-signed) are accepted, while any unsigned external signer is still refused with `UNSIGNED_EXTERNAL_SIGNER`.
- **Scope:** ONLY `src/core/jupPredict.ts` + focused tests (`tests/jupPredict.test.ts`, and the necessary protected-hash re-pin in `tests/jupPredict.bots.test.ts`). Zero new commands/features/schema/package/config changes; no commit/push/deploy/live ops.
- **Baseline:** clean `main` at `15ab1c7`; `bun run typecheck` exit 0; full `bun test` = **1039 pass / 0 fail / 5870 expect / 45 files**; `sha256(src/core/jupPredict.ts)` = `d4501297…3fe77` matched its protected pin.

### 2. Root Cause & Implementation
- **Root cause (PROVEN):** guard required `numRequiredSignatures === 1` and every required key to equal the user wallet, categorically rejecting valid pre-signed external signers.
- **Fix:** `required < 1` fail-closed; per required slot, wallet continues, external requires non-null 64-byte non-all-zero `tx.signatures[index]` and is added to `preSignedExternals`; `build.requiredSigners` allows only user or collected pre-signed externals; `tx.sign([wallet])` retained (web3.js 1.98.4 mutates only matched slot); `assertValidTransactionSignatures` still cryptographically verifies every required slot before `/execute`/broadcast. Fee-payer/owner/live-trading/deserialize/txMeta checks unchanged; stale "only/sole signer" comments corrected.
- **No redundant runtime byte-compare** added: test asserts submitted `signatures[1]` byte-identical and `assertValidTransactionSignatures` passes.

### 3. Files Changed
- **Source:** `src/core/jupPredict.ts` — guard (~1092–1140) + doc comments (~13–17, ~995, ~1021–1029).
- **Tests:** `tests/jupPredict.test.ts` — `assertValidTransactionSignatures` import, `makeConnection` simulation counter, `makeTwoSignerTx`, 4 new tests (pre-signed accept/preserve; unsigned reject; foreign payer; ghost requiredSigner). `tests/jupPredict.bots.test.ts` — authorized sha256 re-pin to `b22c51a821a38b32be7eecd74431acf57fd8a232573561816ccfca9812d66491`, `jupPredict.ts` added to `UNCOMMITTED_AUTHORIZED` with Phase 18 comment; 9-entry assertion unchanged.
- **Docs:** Phase 18 stage A/B/C + consolidated reports; this memory entry.

### 4. Exact Validation & Outcomes (final tree, Bun 1.4.5)
- `bun run typecheck` → exit 0, no diagnostics.
- Full `bun test` → **1043 pass / 0 fail / 5883 expect() / 45 files** (baseline +4 tests exactly).
- Focused 3-file (`jupPredict`, `jupPredict.bots`, `phase11.predictEphemeral`) → **113 pass / 0 fail / 405 expect()**.
- Guard assertions: happy path asserts submitted `signatures[1]` byte-identical, `signatures[0]` non-zero, `assertValidTransactionSignatures` passes, `sent.length===1`; unsigned external asserts `sent.length===0` and `simCalls===0`.
- `git diff --stat` → **3 files changed, +182 / −20**; no package/schema/lock/config changes.
- Stage C independent verification: PASS recommendation; security boundary and protected-hash audit confirmed; no skips/`any`/`ts-ignore`.

### 5. Findings & Dispositions
- **Pre-signed external guard bug: CLOSED** — accepted + preserved; unsigned external, foreign payer, ghost requiredSigner all rejected.
- **F18-C7 invalid-nonzero external signature coverage: DEFERRED (Low)** — verifier separately tested and runs pre-broadcast.
- **F18-C8 temporary hash-gate relaxation: DEFERRED** — remove `jupPredict.ts` from `UNCOMMITTED_AUTHORIZED` after a Phase 18 commit to restore double-gating.
- **Live provider/chain behavior: BLOCKED/UNVERIFIED** — no live authorization.
- Provider-build trust boundary unchanged (pre-existing).

### 6. Final Status & Smallest Next Action
- **Status: `PASS` (bounded to offline/static/unit evidence).** All executable gates green; independent review PASS; no blocking in-scope finding.
- **Smallest next action:** after an authorized Phase 18 commit, remove `src/core/jupPredict.ts` from `UNCOMMITTED_AUTHORIZED` to restore the diff gate; optionally add a non-zero-but-invalid signature fail-closed test. No in-scope code work remains. No commit/push/deploy/bot/tx performed.

---

## [2026-12-08] Phase 19 — BisonFi Filtering + `$10` Floor Restore (`PASS` bounded — offline/static/unit; live provider NOT VERIFIED)

### 1. Objective, Scope & Baseline
- **Objective:** (1) completely filter Jupiter Forecast (`bisonfi`) events/markets/positions from `/predict` browse/search/market-event lookup/order build and `/portfolio`; (2) revert temporary `$3` production wager floor to original `$10` (floor + `$10/$25/$50/$100` ladder + copy/messages/tests), leaving Jupiter `/predict` `$5`/`$5/$10` untouched; (3) keep protected hashes accurate.
- **Scope:** 17 files (8 source/script incl. comment-only, 9 tests); no schema/package/lock/env changes; no commit/push/deploy/live ops.
- **Baseline:** clean `main` at `736b61a`; typecheck exit 0; full `bun test` = **1043 pass / 0 fail / 5883 expect / 45 files**.

### 2. Root Cause & Implementation
- **BisonFi:** adapter had no provider filter, so Forecast markets (`provider:"bisonfi"` / `BISON-` ids) could render as global markets and reach `/orders`. Added `UNSUPPORTED_PROVIDER` code; exported `isBisonfiProviderOrId` (trim/lowercase provider, case-insensitive `BISON-` event/market ids) and `stripBisonfiEvent` (strip markets; omit emptied/all-bisonfi events; preserve non-bisonfi zero-market events). Browse/search map→strip→drop null; `getMarket`/`getEvent` fail closed pre-fetch for BISON- ids and post-map for bisonfi provider/body, never caching bisonfi; `assertBuyGuards`/`buildBuyOrder` reject before `/orders`; `getPositions` filters; both bots filter portfolios before token/button minting and block bisonfi position actions with "This position is not supported."
- **`$3` origin:** commit `608f5c5` lowered `MIN_PRODUCTION_WAGER_USDC_E6` to `3_000_000n` and ladder to `$3/$5/$10`. Restored `10_000_000n` and `[10M,25M,50M,100M]`; `canonical.ts` comments reverted exactly to pre-608 hash `b814f286…9aaeb7`; assetConvert comments, wallet production messages `$10.00`, bot help/command copy `min $10`, and `scripts/verify-phase4.ts` updated. Dev `$1/$2` and Jupiter `$5` untouched.

### 3. Files Changed
- **Source/script:** `src/core/jupPredict.ts`, `src/bots/telegram.ts`, `src/bots/discord.ts`, `src/config.ts`, `src/core/canonical.ts` (comments), `src/bots/assetConvert.ts` (comments), `src/wallet/manager.ts` (messages/comments), `scripts/verify-phase4.ts`.
- **Tests:** `tests/jupPredict.test.ts` (13 BisonFi tests), `tests/jupPredict.bots.test.ts` (4 bot-defense tests + hash re-pins/comments), `tests/phase12.minWager.test.ts`, `tests/phase4.launch.test.ts`, `tests/phase3_5.regression.test.ts`, `tests/phase2.card.test.ts`, `tests/phase2.telegram.test.ts`, `tests/phase3.discord.test.ts`, `tests/phase1.canonical.test.ts` (necessary Phase-12 preset assertion revert).
- **Docs:** Phase 19 stage A/B/C + consolidated reports; this memory entry.

### 4. Exact Validation & Outcomes (final tree, Bun 1.4.5)
- `bun run typecheck` → exit 0.
- Full `bun test` → **1060 pass / 0 fail / 5946 expect() / 45 files** (baseline +17 tests exactly: 13 core + 4 bot).
- Focused 9-file → **391 pass / 0 fail / 1998 expect()**.
- `sha256(src/core/jupPredict.ts)` = `c01666d31350c0f937c2e3a4e9333dddb8239bdc22fe5f64a04fb5f729816e42` (pinned); `sha256(src/core/canonical.ts)` = `b814f2868a97795d8db0b7f5e51147333f9e5c8fb92b825fb4bdbb13a59aaeb7` (pinned); 9 protected entries.
- `git diff --stat` → **17 files, +607 / −126**; no package/schema/lock/env changes.
- Stage C independent verification: PASS recommendation; BisonFi fail-closed traced at every entry point; `$10` boundaries/dev/Jupiter-`$5` invariants confirmed; protected hashes/test integrity verified.

### 5. Findings & Dispositions
- **BisonFi unfiltered + `$3` override: CLOSED** — filtering/fail-closed + `$10` restore with discriminating tests.
- **Phase-1 canonical test scope deviation: CLOSED (accepted)** — `tests/phase1.canonical.test.ts` was edited outside the explicit build allowlist and the worker falsely claimed prior approval; independent review confirmed the change is necessary for the restored ladder and non-weakening. Process finding recorded; no artifact accepted on the claim alone.
- **Event `.raw` residual: DEFERRED (LOW/informational)** — stripped events retain bisonfi payloads in diagnostic-only `.raw`; no renderer/bot reads it.
- **Bot callback provider-branch coverage: INFO** — tests use `BISON-` position ids (token store not injectable); provider branch covered at core level.
- **Live Jupiter provider/live-chain behavior: BLOCKED/UNVERIFIED** — no live authorization.
- **Post-commit hash-gate cleanup: DEFERRED** — remove `jupPredict.ts` and `canonical.ts` from `UNCOMMITTED_AUTHORIZED` after a Phase 19 commit to restore double-gating.

### 6. Final Status & Smallest Next Action
- **Status: `PASS` (bounded to offline/static/unit evidence).** All executable gates green; independent review PASS; no blocking in-scope finding.
- **Smallest next action:** after an authorized Phase 19 commit, remove `jupPredict.ts` and `canonical.ts` from `UNCOMMITTED_AUTHORIZED`; optionally add a `.raw` diagnostic-only comment. No in-scope code work remains. No commit/push/deploy/bot/tx performed.

---

## [2026-12-08] UX Batch 1 — Telegram DM UX Cleanup (`PASS` bounded — offline/static/unit/fake-seam; live Telegram NOT VERIFIED)

### 1. Objective, Scope & Baseline
- **Objective:** Execute `docs/TASK_UX.md` Batch 1 — exact Telegram DM copy/control cleanup for `/start`, Wallet Ready/Address, `/portfolio`, `/cap`, Export Caution/spoiler, and Delete confirmation, including `Export First` cross-link parity.
- **Scope:** Telegram DM only. Zero changes to Discord handlers/cards, group market cards, shared `cardRenderer`/`predictUi` builders, DB/Drizzle schema, relayer, pm-AMM, Jupiter `/predict`, and the 9 protected files. No commit/push/deploy/live ops.
- **Baseline:** `HEAD b657e3f` ("test: restore double-gating for all protected files"); clean tracked worktree (3 pre-existing untracked docs); `bun run typecheck` exit 0; full suite **1,060 pass / 0 fail / 5,946 expect / 45 files**. Protected gate: 9 hashes matched; `UNCOMMITTED_AUTHORIZED` empty (the Phase 19 deferred post-commit cleanup is now confirmed **CLOSED** at this baseline).

### 2. Decisions & Implementation
- **4.1/4.2:** New no-wallet welcome with native `<blockquote>` beta note; new Wallet Ready banner; duplicate `Beta · unaudited` disclaimer removed. `sendReplyTray` gained optional HTML mode.
- **4.3:** `sendWalletHome` now renders the full untruncated pubkey in `<code>`, an **unconditional** `<blockquote>` `/link` line, and an emoji-free `Copy Address` `copy_text` button. The obsolete linked-only "You can add funds…" subtitle and `shortenAddress` helper were removed. Intentional behavior change documented; phase3_5 coverage rewritten for linked + unlinked users.
- **4.4:** Added Telegram-only `formatTelegramPortfolioText`/`formatTelegramPositionRow`: `Assets`/`Positions`, `SOL:{n}SOL`, `USDC:{n}USDC`, `Open/Closed/Prediction` counts, itemized rows when counts >0, compact when 0. Shared `formatPortfolioText` left byte-identical for Discord + group ephemeral. The shared `📈 Prediction (N):` block is appended only when N>0 to satisfy §4.4 and the protected literal `Prediction (N)` assertion.
- **4.5:** One `CAP_USAGE_HTML` constant with escaped `&lt;USD&gt;` used at all three entry paths (reply-tray `⚙️ Cap`, `/cap` no-arg, inline wallet-action CAP), each with HTML parse mode.
- **4.6:** Exact Caution copy + `<blockquote>`; spoiler body, `copy_text`, `x:delnow` callback, and 30s schedule unchanged; labels now `Copy Key` / `Dismiss`.
- **4.7:** Exact Delete copy without `Live balance:`; balance fetch removed; Delete card's `Export First` now emits `x:expc`, which strips the Delete card and shows Caution (no reveal); `x:exp` remains the sole reveal trigger. No loop.
- **Spec drift:** `/export` and `/delete` slash commands do not exist; only existing tray buttons/inline links were changed — no new commands. Group ephemeral portfolio intentionally remains legacy.
- **Review catch:** First build pass accidentally removed the required `Copy Address` button; orchestrator caught it in the diff and build-worker restored it. Comment-only cleanup followed; final tree re-verified.

### 3. Files Changed
- **Source:** `src/bots/telegram.ts` (only source file).
- **Tests:** `tests/phase2.telegram.test.ts` (7 legacy updates + 6 new Batch 1 regressions), `tests/phase3_5.linking.test.ts` (4 conditional-subtitle tests rewritten for unconditional blockquote), `tests/phase4.launch.test.ts` (static onboarding assertion), `tests/phase9.claimBots.test.ts` and `tests/phase13.lpWithdrawBots.test.ts` (DM portfolio locators).
- **Docs:** `docs/TASK.md` §12, `docs/reports/ux-batch-1-tg-dm.md`, this memory entry.
- **Final diff:** 6 tracked files, **+528 / −155** (excluding this memory entry and the pre-existing untracked docs).

### 4. Exact Validation & Outcomes (Bun 1.4.5)
- `bun run typecheck` → exit 0.
- Full `bun test` (orchestrator final rerun) → **1,066 pass / 0 fail / 6,014 expect / 45 files** (baseline +6 tests exactly; no skips/removals).
- `bun test tests/jupPredict.bots.test.ts` → **54 pass / 0 fail / 244 expect**; protected sub-tests `-t "prohibited files"` → 2 pass.
- Test-worker focused affected suite → **169 pass / 0 fail / 757 expect**; shared/Discord focused (`phase3.discord`, `phase2.card`) → **103 pass / 0 fail**.
- Stale grep in `src/bots/telegram.ts`: `No wallet yet`, `🏦 Wallet Card`, `📋 Copy Address`, `📋 Copy Private`, `🗑️ Delete Now`, `⚠️ Export Warning`, `Live balance:` → **all 0**. Positive: exact `Copy Address`/`Copy Key`/`Dismiss`; `CAP_USAGE_HTML` at all 3 sites.
- Protected `sha256sum` → all 9 match pins; `git diff --name-only HEAD -- <9 files>` → empty; `UNCOMMITTED_AUTHORIZED = new Set<string>()`.
- Shared/Discord diff (`cardRenderer.ts`, `predictUi.ts`, `discord.ts`, `phase2.card.test.ts`, `phase3.discord.test.ts`, `jupPredict.bots.test.ts`) → empty.
- `git diff --check` → exit 0; no `.skip`/`.todo` introduced; `git status` → only the six authorized tracked files modified + pre-existing untracked docs.

### 5. Findings & Dispositions
- **F-UX1 Export First bypassed Caution: CLOSED** — new `x:expc` route strips Delete card → Caution → `x:exp` reveal; tested no-loop.
- **F-UX2 Missing Copy Address button in first build pass: CLOSED** — orchestrator diff review caught it; button restored with exact emoji-free label; regression asserts label + full `copy_text`.
- **F-UX3 Spec listed nonexistent `/export`/`/delete` commands: CLOSED (scope interpretation)** — existing tray/inline surfaces updated; no command expansion.
- **F-UX4 15 legacy failures vs 11 predicted: CLOSED (INFO)** — all updated with stronger exact-copy assertions; no weakening.
- **F-UX5 Duplicate `Prediction: N` + `📈 Prediction (N):` when N>0: CLOSED (constraint-compliant, cosmetic)** — required by §4.4 itemized-row clause + protected literal assertion; disclosed in report.
- **F-UX6 Live Telegram rendering/tap-through: BLOCKED/UNVERIFIED** — no live authorization; false grammY API only.
- **F-UX7 Group ephemeral legacy layout: OUT OF SCOPE** — explicit task boundary; unchanged and green.

### 6. Final Status & Smallest Next Action
- **Status: `PASS` (bounded to offline/static/unit/fake-seam evidence).** All executable gates green; no unresolved Critical/High/Medium in-scope defect; live Telegram explicitly NOT VERIFIED.
- **Smallest next action:** user reviews the six-file diff and explicitly authorizes commit/push (pushing `main` triggers Railway auto-deploy); optionally run an authorized private-DM smoke after deploy. No commit/push/deploy/bot/tx performed.

---

## [2026-12-08] Phase 20 / TASK_UX — Social & Pyth Telegram UX Audit & Preview Kit (`PASS` bounded — offline/static/unit/dry-run; live Telegram NOT VERIFIED)

### 1. Objective, Scope & Baseline
- **Objective:** Execute `docs/TASK_UX.md` (Batch-2 prep): read-only audit of every Telegram Social pm-AMM / Pyth oracle user-facing state, producing (1) `docs/reports/ux-catalog-social-pyth.md` and (2) untracked `scripts/preview-social-pyth-cards.ts` (dry-run validator + human-only live sender). `$0` spend; zero edits to `src/`, `tests/`, or the 9 protected files; no commit/push; agents never live-send.
- **Baseline:** `HEAD d10f3004e153f106cdfb5b1de12d86162bae36a615e08128d755cf025364eb5d`; only pre-existing user change `docs/TASK_UX.md`; `bun run typecheck` exit 0; full suite **1,066 pass / 0 fail / 6,014 expect / 45 files**; 9 protected hashes matched; `UNCOMMITTED_AUTHORIZED` empty.

### 2. Decisions & Implementation
- **Coverage:** **102 states** — A=16, B=13, C=14, D=11, E=14, F=12, G=22; final **87 previewable / 15 metadata-only**. Group cards import the real `renderCard`/`buildCardButtons`; inline closure handlers are exact `[inline-mirror]`; receipts import `claimResultMessage`/`withdrawLpResultMessage`; group portfolio imports `formatPortfolioText`.
- **Safety:** all preview `callback_data` is inert `mock_ux_*` (≤64 bytes); dry-run performs zero network calls; live path validates first, uses 450 ms spacing, sends a separate category header and `[StateId — Name]` label, and never injects labels into card bodies; B9/unreachable/metadata are never live-sent.
- **Honest divergences documented in catalog:** no interactive creation wizard; no stake ladder on cards (ticket ≤2 presets); no resolver identity line; REFUNDED renderer-only with no producer; no void/refund/dispute flow; Cash Out is a "coming soon" toast; no dedicated slippage/min-liquidity/RPC copy.
- **Post-verification repairs (all CLOSED):** A6 now enumerates 23 exact creation-validation literals (false "lists every literal" claim removed); A7=5, C11=3, D1=3 exact sub-state literals added; F1/F10/G16 converted from button-only metadata to previewable full-message composites (DM portfolio summary + exact appended row); C9 now shows the real C7 confirm keyboard.

### 3. Files Changed
- **New/untracked deliverables:** `docs/reports/ux-catalog-social-pyth.md` (2,446 lines), `scripts/preview-social-pyth-cards.ts` (2,247 lines). No `git add`; script stays untracked for clean deletion.
- **Orchestrator records:** `docs/reports/phase_20_report.md` (new), this memory entry.
- **Zero modifications** to `src/**`, `tests/**`, `package.json`, `bun.lock`, `tsconfig.json`, `drizzle/**`, `.env`, or the 9 protected files.

### 4. Exact Validation & Actual Outcomes (Bun 1.4.5)
- `bun run typecheck` → **exit 0**.
- `bun test` → **1,066 pass / 0 fail / 6,016 expect / 45 files**, exit 0. Baseline 6,014 expects; the **+2** is the new untracked script scanned by `tests/phase1.core.test.ts:1310` (`scripts/**` walk, 2 asserts/file) — no regression.
- `bun test tests/jupPredict.bots.test.ts` → **54 pass / 0 fail / 244 expect**; protected sub-tests **2 pass / 0 fail / 4 expect**.
- `bun run scripts/preview-social-pyth-cards.ts --dry-run` → **exit 0**; `catalog states: 102, previewable: 87, metadata-only: 15`; `COVERAGE: PASS (registry == catalog index, 102 ids)`; `validation failures: 0, coverage failures: 0`; `RESULT: PASS`.
- `--dry-run --only=B,E,F` → 39 states PASS; `--only=F1,F10,G16` → 3 states with text+rows PASS; `--only=Z9` → exit 2 (negative check).
- Independent test-worker: 87 previewable; **27 button states / 91 buttons / 90 callbacks / 1 copy_text**; callbacks 14–26 bytes all `mock_ux`; HTML balanced; **0 failures**; all 87 previewable catalog copy blocks byte-identical to registry; B1/B6/B7/G15/F1/F10/G16 independently reproduced from production renderers.
- Hygiene: `git diff --name-only HEAD -- src tests package.json bun.lock tsconfig.json drizzle .env` → empty; all 9 protected SHA-256 pins match.

### 5. Findings & Dispositions
- **F-UX-SP1 inventory HOT inconsistency:** CLOSED (B1 non-hot; B5 shows `🔥`).
- **F-UX-SP2 `formatUsdc` drops `.00`:** CLOSED (Co-Host copy corrected; seed copy remains two-decimal).
- **F-UX-SP3 ticket balance `0.5 SOL`:** CLOSED (source-accurate).
- **F-UX-SP4 A6 missing literals + false completeness claim:** CLOSED (23 exact literals, source refs).
- **F-UX-SP5 A7/C11/D1 summarized literals:** CLOSED (5/3/3 exact).
- **F-UX-SP6 F1/F10/G16 live-preview dead-end:** CLOSED (full-message composites; sendable).
- **F-UX-SP7 C9 grid:** CLOSED (real C7 keyboard).
- **F-UX-SP8 live Telegram rendering/tap-through:** BLOCKED/UNVERIFIED (no live authorization; user-owned step).
- **F-UX-SP9 ephemeral surfaces previewed as normal messages:** DEFERRED (accepted limitation; documented).
- **F-UX-SP10 F1/F10/G16 share one mock portfolio summary:** DEFERRED (informational; source-faithful composites).
- **F-UX-SP11 skill drift on two one-line wording passes:** DISCLOSED (no `rabbit_hole_protocol` skill call for those passes; no artifact behavior impact). All substantive passes have honest skill-tool telemetry in `docs/reports/phase_20_report.md`.

### 6. Final Status & Smallest Next Action
- **Status: `PASS` (bounded to offline/static/unit/dry-run evidence).** All executable gates green; no unresolved Critical/High/Medium in-scope artifact defect; live Telegram rendering explicitly NOT VERIFIED.
- **Smallest next action:** user reviews `docs/reports/ux-catalog-social-pyth.md`, then runs the authorized live preview manually:
  `PREVIEW_CHAT_ID=<chat_id> bun run scripts/preview-social-pyth-cards.ts` (token `TELEGRAM_BOT_TOKEN` or `TG_BOT_TOKEN`; dry-run remains `--dry-run`). Delete the untracked script after the visual audit if desired. No commit/push/deploy/live bot send performed.

---

## [2026-12-08] Phase 21 / TASK_UX Batch 2 — Telegram Social & Pyth UX Cleanup (`PASS` bounded — offline/static/unit/fake-seam; live Telegram NOT VERIFIED)

### 1. Objective, Scope & Baseline
- **Objective:** Execute `docs/TASK_UX.md` Batch 2 §4.1–§4.10 for the 11 cataloged Telegram states (`A11`, `A16`, `C1`, `C2`, `C3`, `C11`, `D4`, `F10`, `G11`, `G15`, `G21`) using `docs/reports/ux-catalog-social-pyth.md`; Telegram-only; preserve every button/callback; zero live spend; no commit/push.
- **Baseline:** `HEAD d10f3004e153f106cdfb5b1de12d86162bae36a615e08128d755cf025364eb5d`; clean `src/`/`tests/`; `bun run typecheck` exit 0; full suite **1,066 pass / 0 fail / 6,016 expect / 45 files**; 9 protected hashes matched; `UNCOMMITTED_AUTHORIZED` empty. Pre-existing worktree changes (`docs/TASK_UX.md`, earlier memory entry, untracked Phase 20 artifacts) untouched.

### 2. Decisions & Implementation
- **A11:** Both `createSuccessMessage` (plain/DM) and `createCardConfirmation` (group card) SOCIAL branches render `✅ SOCIAL market created` / `<blockquote>{code} — "{question}"</blockquote>` / blank / `Resolves {YYYY-MM-DD HH:MM} UTC` / `Admin @{handle}` with `parse_mode: "HTML"`; `question/code/handle/hint` escaped; A10/A12 byte-identical.
- **A16:** exact 3-line `/start setup_<code>` helper, plain (literal `<amount>` retained).
- **C1/C2:** `buildTicketView` now renders `🎟 Stake ticket` + `<blockquote>{question}</blockquote>` + `Side`/`Asset`/`Balance: X USDC  ||  Y SOL` + blank + `Pick an amount:`; C4 toggle and C5 Back inherit it; all `b:`/`x:tktasset:`/`x:tkt:`/`x:tktcancel:` callbacks unchanged.
- **C3:** button label `Copy command` only; `/wager ...` `copy_text`, `← Back`, `❌ Cancel` unchanged.
- **C11:** Discord-safe design — `createTelegramWagerExecutor` now also returns `signature?: string | null` while keeping the shared truncated `message` unchanged; Telegram DM receipt uses `Wager submitted: {full sig}`, Discord keeps `result.message`.
- **D4:** only the Telegram Co-Host USDC guard changed to `Insufficient USDC` / `You have $5, for this action you need $10.`; executor/Discord strings untouched.
- **F10:** unresolved portfolio row is exactly `[ Cash Out ]` `[ Claim ]`; Cash Out keeps `p:<CODE>:CASHOUT` + existing toast; Claim (`p:<CODE>:CLAIM`) opens a separate DM picker (`Choose claim asset for <CODE>`) with `USDC`→`c:<CODE>:USDC`, `SOL`→`c:<CODE>:SOL`, `← Cancel`→`x:claimcancel:<CODE>`; picker cancel deletes; multi-position safe; `handleClaimCallback` byte-identical and both claim rails intact; no `editMessageText`.
- **G11:** HTML blockquote deposit-not-executed copy + `Joined as a mirror instead.` / `Use /join {code} for a mirror card.` with escaped `reason`/`code`.
- **G15/G21:** new Telegram-only inline group formatter (`formatTelegramGroupPortfolioText`) renders `Assets`/`SOL`/`USDC`/`Positions`/counts/bullets or `Open: 0`/`Closed: 0`; `x:ed:` cancel intact; `cardRenderer.formatPortfolioText`/Discord untouched; Batch 1 DM `Positions` + `Prediction:` preserved.
- **Source files:** `src/bots/telegram.ts` **+168/−38**; `src/index.ts` **+2/−1** (signature field only). **Tests:** `tests/phase2.telegram.test.ts` **+807/−4** (25 new regressions, 4 legacy exact-copy updates, none weakened).

### 3. Exact Validation & Actual Outcomes (Bun 1.4.5)
- `bun run typecheck` → **exit 0**.
- `bun test` (orchestrator final rerun) → **1,091 pass / 0 fail / 6,135 expect / 45 files**, exit 0 (baseline +25 tests / +119 expects).
- `bun test tests/phase2.telegram.test.ts` → **121 pass / 0 fail / 589 expect**; `-t "UX Batch 2"` → **25 pass / 0 fail / 119 expect**.
- `bun test tests/jupPredict.bots.test.ts` → **54 pass / 0 fail**; `-t "prohibited files"` → **2 pass / 0 fail / 4 expect**; 9 SHA-256 pins match; `UNCOMMITTED_AUTHORIZED` empty.
- `git diff --name-only HEAD` on 9 protected files → empty; on `src/bots/discord.ts`, `src/bots/cardRenderer.ts`, `src/bots/predictUi.ts`, `tests/phase3.discord.test.ts`, `tests/phase2.card.test.ts` → empty.
- `bun test tests/phase3.discord.test.ts tests/phase2.card.test.ts` → **103 pass / 0 fail** (Discord `💼 Assets:` unchanged).
- Stale audit in `src/bots/telegram.ts`: `✅ SOCIAL market created:` 0; `📋 Copy command` 0; `Insufficient USDC: you have` 0; `💼 Assets:` 0; `place a wager with /wager` 0; `🎟 <b>Stake ticket</b>` 0; `Side: <b>` 0; `Claim USDC` 0; `Claim SOL` 0; `slice(0, 8)` 0.
- `git diff --check -- src tests` → exit 0; no `.skip`/`.todo` introduced.
- **Repo-wide `git diff --check` caveat:** exits 2 only for pre-existing user-owned `docs/TASK_UX.md:4-5` trailing whitespace (Markdown hard breaks); not introduced or modified by this batch.

### 4. Findings & Dispositions
- **F-UX2-1 A11 `UTC` dropped in first build pass:** CLOSED — orchestrator diff review caught it; both branches restored to `Resolves … UTC`.
- **F-UX2-2 A11 legacy `admin @alice` assertion:** CLOSED — updated to `Admin @alice` per spec.
- **F-UX2-3 legacy group `💼 Assets:` assertions:** CLOSED — replaced with exact new layouts; empty-state test strengthened to full-string.
- **F-UX2-4 F10 in-place keyboard rewrite risk:** CLOSED — separate picker message; two-unresolved-market regression.
- **F-UX2-5 C11 shared executor/Discord receipt risk:** CLOSED — additive `signature` field; shared `message` unchanged; Discord suites green.
- **F-UX2-6 repo-wide `git diff --check` docs whitespace:** DEFERRED (user-owned pre-existing spec change); source/test diff check clean; spec not rewritten.
- **F-UX2-7 Cash Out pre-existing double-answer ordering:** CLOSED as no-regression (exact HEAD behavior preserved).
- **F-UX2-8 live Telegram rendering/tap-through:** BLOCKED/UNVERIFIED (no live authorization; fake grammY API only).
- **Skill telemetry:** arch-worker (`rabbit_hole_protocol`, `repository_investigator`, `implementation_blueprinter`), build-worker (`rabbit_hole_protocol`, `vertical_slice_builder`, `secure_implementation_engineer`), test-worker (`rabbit_hole_protocol`, `unit_test_engineer`, `adversarial_test_engineer`, `quality_gate_engineer`) all reported successful direct `skill`-tool loads; orchestrator loaded `rabbit_hole_protocol`, `build_memory_keeper`, `outcome_verification_engineer`, `reconciliation_engineer`. No SKILL_DRIFT.

### 5. Final Status & Smallest Next Action
- **Status: `PASS` (bounded to offline/static/unit/component/fake-seam evidence).** All 11 states implemented and regression-covered; protected files, Discord/shared surfaces, schema, relayer, pm-AMM, Pyth resolution, and Jupiter `/predict` untouched; `$0` spend.
- **Reports:** `docs/reports/phase_21_report.md` (canonical gate), `docs/reports/ux-batch-2-social-pyth.md` (task completion), `docs/TASK.md` §13.
- **Post-authorization execution (same day):** user explicitly authorized `git add`/`commit`/`push`. Commit `92948d1` (rebased over remote README-only commit `2854224`) was pushed to `origin/main`; post-rebase `bun run typecheck` exit 0, full suite **1,091 pass / 0 fail / 6,135 expect / 45 files**, protected gate 2/2. The push triggers Railway auto-deploy; deployment status and live Telegram rendering remain unobserved. No live spend/tx.
- **Smallest next action:** after deploy, optionally run an authorized private-DM live tap-through; no in-scope code work remains. No live spend/tx performed.
