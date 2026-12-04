# Wagenn — Phase 1 Stage A Completion & Audit Report (Updated Post-Option 1)

**Project:** Wagenn (v2.2 — Mainnet-First, Locked)  
**Canonical Sources:** `docs/wagenn_blueprint.md` (v2.2), `docs/TASK.md`, `docs/wagenn_build_memory.md`  
**Date:** 2026-12-04  
**Author:** Neon (Orchestrator)  
**Mainnet Spend:** **`$0.00`** (strictly offline tests + read-only RPC + live Mainnet `connection.simulateTransaction()`; zero transactions signed or broadcast)

---

## 1. Scope & Gate Status

- **Phase 1 Stage A Objective:** Ground and implement the complete Phase 1 Core Mainnet Solana Engine — DM wallet AES-256-GCM custody (`src/wallet/crypto.ts`), relayer guard, idempotent ATA setup & dynamic rent (`src/wallet/manager.ts`), isolated authority signer (`src/wallet/authoritySigner.ts`), canonical hashing & integer fee splitter (`src/core/canonical.ts`), `< 0.2 ms` accrual-aware quote cache (`src/core/poolCache.ts`), live Jupiter Swap V2 `/build` adapter (`src/core/jupiter.ts`), `@pm-amm/sdk@0.2.0` `ix.*` execution engine (`src/core/pmamm.ts`), and full-lifecycle two-stage canary (`scripts/e2e-mainnet-canary.ts`) — while enforcing all **5 Mandatory Checks** and **6 Option 1 Canary Upgrades** at `$0` spend before requesting any live mainnet broadcast.
- **Explicitly Held / Out of Stage A Scope:** Stage B (`P1-T3`: `bun run e2e:canary --live --i-authorize-mainnet-spend`) remains **intentionally held** pending user `.env` configuration and explicit spend authorization. Phase 2+ modules (`src/bots/*`, `src/workers/*`, `src/web/*`) remain untouched.
- **Gate 1 Stage A Status (`$0` Simulation Gate):** **`PASS`** (all 5 Mandatory Checks, all 6 Option 1 requirements, all Section 7 guardrails, and all 7 discovered defects `F1`–`F6` + `R2` closed and independently verified on the final working tree).
- **Phase 1 Overall Status:** **`PARTIAL`** (Stage A = **`PASS`**; Stage B = **`BLOCKED / HELD`** awaiting user `.env` funding & explicit live authorization).

---

## 2. Task-by-Task Breakdown & Exact Files Created / Modified

### Workstream A — `arch-worker` (Read-Only Grounding, `R2` Root-Cause & Stage B Funding Audit)
| Task ID | Scope | Status | Files Modified |
|---|---|---|---|
| **`P1-A1`** | Ground `@pm-amm/sdk/dist/math.d.ts` (`i80f48ToNumber`, `estimateSwapOutput`, `capitalPhi`, `phi`, `priceFromReserves`), on-chain `Market` size (`443B`), and `L_eff(t)` formula | `PASS` | None (read-only) |
| **`P1-A2`** | Ground live Jupiter Swap V2 `/build` schema, ALT parity with on-chain tables, Helius `getPriorityFeeEstimate`, and top-level-only Relayer Program Whitelist | `PASS` | None (read-only) |
| **`P1-A3`** | Deliver Phase 1 module contracts (`src/wallet/*`, `src/core/*`, atomic Drizzle boundaries, idempotency guard, single reusable `$5` private test market canary design) | `PASS` | None (read-only) |
| **`P1-A4` (Check #1)** | Prove classic SPL Token (`165B` ATA, `82B` mint, zero Token-2022) and per-user PDA sizes (`CommitPosition` `106B`, `LpPosition` `145B`; `swap` creates NO PDA; PDAs have no close ix) | `PASS` | None (read-only) |
| **`P1-A5` (Check #2)** | Prove 1% creator fee streams on-chain per swap into `creator_usdc` (`owner == market.authority`); design hot-path `FEE_ROUTER_PUBKEY`-only isolation + `authoritySigner.ts` + `AUTHORITY_OPS_ENABLED` | `PASS` | None (read-only) |
| **`P1-A6` (Check #3)** | Measure live serialized v0 tx sizes: combined atomic SOL tx = `1,262–1,420B` (>1,232B) → lock **`TWO_TX_IDEMPOTENT`** for SOL and **`SINGLE_TX`** (`825B`) for USDC | `PASS` | None (read-only) |
| **`R2` Root-Cause** | Prove missing time-decay `accrue()` reserve scaling (`L(now)/L(lastAccrualTs)`) caused +443% buy / +53% sell overprediction; prove on-chain `min_output` compares **NET** USDC | `PASS` | None (read-only) |
| **Stage B Funding Audit** | Line-by-line audit of `--live`, key formats, and ATA initialization — uncovered incomplete `--live` scope that motivated Option 1 upgrade | `PASS` | None (read-only) |

### Workstream B — `build-worker` (Core Implementation, Root-Cause Fixes & Option 1 Upgrade)
| Task ID | Scope | Status | Files Created / Modified |
|---|---|---|---|
| **`P1-B1`** | Config Check #2 split (`AUTHORITY_OPS_ENABLED`); Bun-native AES-256-GCM crypto (Check #4); relayer manager (Check #1 dynamic rent 165/106/145B, Check #2 hot isolation, priority fee cap, whitelist, velocity, idempotency); isolated `authoritySigner.ts` (Check #2) | `PASS` | `src/config.ts` (mod), `.env.example` (mod), `src/wallet/crypto.ts` (new), `src/wallet/manager.ts` (new), `src/wallet/authoritySigner.ts` (new) |
| **`P1-B2`** | Canonical hashing, expiry sanity, wager floor, exact integer `30/10/20/40` fee splitter, presets/badges; `< 0.2 ms` `poolCache.ts` quote simulator | `PASS` | `src/core/canonical.ts` (new), `src/core/poolCache.ts` (new) |
| **`P1-B3`** | Direct live Mainnet Jupiter Swap V2 `/build` adapter + ALT hydration (Check #3); full `@pm-amm/sdk` `ix.*` engine (`SINGLE_TX` USDC + `TWO_TX_IDEMPOTENT` SOL with `pending:<uuid>` sentinel & `recoverPendingSolWagers`) + atomic Drizzle persistence | `PASS` | `src/core/jupiter.ts` (new), `src/core/pmamm.ts` (new) |
| **`P1-B4`** | Two-stage `scripts/e2e-mainnet-canary.ts` (`--dry-run` `$0` + hard-gated `--live`); Check #5 safe DB migration policy in `package.json` (retired `db:push`, added `db:migrate`, `db:check`, `e2e:canary`) | `PASS` | `scripts/e2e-mainnet-canary.ts` (new), `package.json` (mod) |
| **Fixes (`F1`, `F2`, `F3`, `R2`)** | Fix 10× creator fee (`PREDICT_CREATOR_FEE_BPS = 100n`), live Jupiter `solUsdE6` in canary & recovery, `lastAccrualTs` accrual reserve scaling + fee-first sell rounding (`60,720n` exact on-chain match), tighten dry-run buy & sell to **200 bps** | `PASS` | `src/core/canonical.ts`, `src/core/pmamm.ts`, `src/core/poolCache.ts`, `scripts/e2e-mainnet-canary.ts` |
| **Option 1 Upgrade + `F4`/`F5`/`F6` Fixes** | Add `buildIdempotentAtaInstruction` + `computeCanaryFundingRequirements` (including `ACCOUNT_SIZES.MINT=82`, `METAPLEX_METADATA=607` launch rent + dynamic User A USDC funding); upfront `checkRelayerBalance()` + W1/W2 preflight; `$5` reusable Commitment Vault (60s/300s, `launchVaultMarket` `payer=W1`, W2 `< 0.03 SOL`); auto-fund User A (`0.000 SOL`) & User B (`0.025 SOL`) from W1; full Gate 1 lifecycle in `--live`; `executeSolWager` post-Tx1 actual `post − pre` USDC delta | `PASS` | `src/wallet/manager.ts`, `src/core/pmamm.ts`, `scripts/e2e-mainnet-canary.ts` |

### Workstream C — `test-worker` (Independent Unit, Adversarial, 5-Check, Option 1 & `$0` Simulation Audits)
| Task ID | Scope | Status | Files Created / Modified |
|---|---|---|---|
| **Phase 0 Reconciliation** | Update 2 Phase 0 config assertions for the Check #2 `LIVE_TRADING_ENABLED` vs `AUTHORITY_OPS_ENABLED` split | `PASS` | `tests/phase0.test.ts` (mod) |
| **`P1-T1` + Option 1 & `F4`–`F6` Tests** | Author 115 independent Phase 1 unit, adversarial, 5-check, Option 1 (idempotent ATA + funding math), and `F1`–`F6`/`R2` regression tests | `PASS` | `tests/phase1.wallet.test.ts` (new, 54 tests), `tests/phase1.canonical.test.ts` (new, 21 tests), `tests/phase1.core.test.ts` (new, 40 tests) |
| **`P1-T2` Final Sweep** | Execute full independent Stage A sweep on final tree (`typecheck`, `bun test`, `e2e:canary --dry-run`, `--live` refusal, secret scan) | `PASS` | None |
| **`P1-T3` (Stage B)** | Live micro-stake `bun run e2e:canary --live --i-authorize-mainnet-spend` | **`HELD`** | Pending user `.env` funding & explicit spend authorization |

---

## 3. Grounded Findings, All 5 Mandatory Checks, Decisions & Closed Defects

### Mandatory 5-Check Verification Summary
| # | Mandatory Check | Status | Verified Facts & Implementation |
|---|---|---|---|
| **1** | **Non-ATA Rent & Token Program Grounding** | **`PASS`** | Classic SPL Token (`TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA`, 165B ATA, 82B mint) — **zero Token-2022 extensions**. `swap` initializes **no** per-user PDA (needs both YES & NO ATAs); `vaultCommit` initializes `CommitPosition` (`106B`, `1,188,720` lamports); `depositLiquidity` / `claimCommitter` initialize `LpPosition` (`145B`, `1,386,840` lamports); `launchVaultMarket` creates `2×82B` mints (`2,133,600`) + `2×607B` Metaplex metadata (`7,467,600`). Neither `CommitPosition` nor `LpPosition` has a close ix (rent locked, covered by `$0.15` floor); `CloseAccount` emits SPL-only reclaim for ATAs. Dynamic rent verified at `$64.59/SOL` (`300,000n` for 2 ATAs) and `$200/SOL` (`744,220n`). |
| **2** | **`FEE_ROUTER_PRIVATE_KEY` Blast-Radius Guard** | **`PASS`** | 1% creator fee streams directly per swap into `creator_usdc` (`owner == market.authority`); zero fee sweeps in Phase 1. Hot trade paths (`src/core/*`, `src/wallet/manager.ts`) never read `FEE_ROUTER_PRIVATE_KEY` or import `authoritySigner.ts` (reference `FEE_ROUTER_PUBKEY` only). Authority ops isolated in `src/wallet/authoritySigner.ts`, gated by `AUTHORITY_OPS_ENABLED=true`, asserting `Keypair(FEE_ROUTER_PRIVATE_KEY).publicKey === FEE_ROUTER_PUBKEY` and enforcing `DEV_SAFETY_CAPS`, SOL spend cap (`< 0.03 SOL`), top-level whitelist, dedicated rate limiter, `≤ 1,232B`, `simulateTransaction()`, and idempotency. |
| **3** | **Jupiter V2 `/build` + `@pm-amm/sdk` Tx Size & ALTs** | **`PASS`** | Combined atomic SOL tx measured `1,262–1,420B` (>1,232B). Implemented **`TWO_TX_IDEMPOTENT`** for SOL (`584–1,038B` Jupiter Tx1 + `749B` pm-AMM Tx2 reading actual `post − pre` USDC delta) and **`SINGLE_TX`** (`749B`) for USDC, with `pending:<uuid>` sentinel journaling & Tx2-only `recoverPendingSolWagers`. Top-level-only Relayer Program Whitelist verified. |
| **4** | **Bun-Native Crypto for Alpine (`oven/bun:1-alpine`)** | **`PASS`** | `src/wallet/crypto.ts` implements AES-256-GCM strictly via Bun-native `node:crypto` (`crypto` builtin) with `finally` buffer scrubbing (`buf.fill(0)`). Zero native C/Rust npm bindings in `package.json` or `src/wallet/crypto.ts`. |
| **5** | **Safe DB Migration Policy (Retire `db:push --force`)** | **`PASS`** | Retired `db:push` from `package.json`; configured `db:generate`, `db:migrate`, `db:check`. Zero `db:push` or `--force` push commands across `package.json`, `src/`, and `scripts/`. |

### All 7 Defects Caught & Closed at `$0` Spend
| ID | Defect | Severity | Caught By | Root Cause & Verified Fix | Disposition |
|---|---|---|---|---|---|
| **`F1`** | Creator fee 10× overstated (`$10` on `$100` vs `$1`) | **HIGH** | `test-worker` | `canonical.ts` used `CREATOR_FEE_SPLIT_BPS.CREATOR` (`1000` bps) instead of `100` bps. Added `PREDICT_CREATOR_FEE_BPS = 100n`. | **`CLOSED`** |
| **`F2`** | Canary hardcoded `$200/SOL` rent (`744,220n` vs `300,000n`) | **MED-HIGH** | Neon + `test-worker` | Removed `SOL_USD_E6_DEFAULT`; derived live `solUsdE6` from Jupiter `/build` (`~$64.59/SOL` → `300,000n`). | **`CLOSED`** |
| **`F3`** | `recoverPendingSolWagers` hardcoded `$200/SOL` | **MEDIUM** | `test-worker` | Replaced with injected `getSolUsdE6` + live Jupiter `/build` derivation; rejects `<= 0n`. | **`CLOSED`** |
| **`R2`** | Quotes off +443% (buy) / +53% (sell) on stale-accrual markets + 1 µUSDC sell rounding | **HIGH** | `build-worker` → `arch-worker` → `test-worker` | On-chain `swap` accrues first (`L(now)/L(lastAccrualTs)`) and compares `min_output` to **NET** USDC. Added `lastAccrualTs` accrual scaling + fee-first sell deduction (`60,720n` exact on-chain match); both buy & sell pass live sim at **200 bps**. | **`CLOSED`** |
| **`F4`** | W1 `minSolLamports` (`47.15M`) omitted `launchVaultMarket` mint + Metaplex rent (`9.60M`) | **HIGH** | `test-worker` (live on-chain 82B/607B check) | Added `ACCOUNT_SIZES.MINT = 82` & `METAPLEX_METADATA = 607`; queried dynamically and included `2×82B + 2×607B` (`9,601,200`) in `relayer.minSolLamports` (`56,750,280` min / `66,750,280` rec). | **`CLOSED`** |
| **`F5`** | User A funding fixed at `$1.50` (price-blind on SOL spike) | **MEDIUM** | `test-worker` | Dynamic `userAFundingUsdcE6 = 1_000_000n + userARentReimb + 200_000n` (`$1.50` at `$64/SOL`, `$1.94422` at `$200/SOL`). | **`CLOSED`** |
| **`F6`** | `executeSolWager` Tx 2 sized from optimistic `build.outAmount` | **MEDIUM** | `build-worker` / `test-worker` | Reads user pre-Tx1 & post-Tx1 USDC ATA balances; computes `actualReceived = post − pre`, subtracts dynamic rent, enforces `$1.00` floor before Tx 2. | **`CLOSED`** |

---

## 4. Exact Verification Commands Executed & Observed Outputs (Final Tree)

All final Stage A checks were independently executed by `test-worker` on Bun `1.4.5` against the final unmodified working tree (strictly **`$0` mainnet spend**):

| # | Command | Exit | Observed Output |
|---|---|---:|---|
| 1 | `PATH="$HOME/.bun/bin:$PATH" bun run typecheck` | **`0`** | `tsc --noEmit`, zero errors |
| 2 | `PATH="$HOME/.bun/bin:$PATH" bun test` | **`0`** | **149 pass / 0 fail**, 779 `expect()` calls across 4 files (`phase0`: 34, `phase1.wallet`: 54, `phase1.canonical`: 21, `phase1.core`: 40) |
| 3 | `PATH="$HOME/.bun/bin:$PATH" bun run e2e:canary --dry-run` | **`0`** | **20 PASS / 1 INFO / 0 FAIL** (`No transaction was signed or broadcast. $0 spend.`) |
| 4 | `PATH="$HOME/.bun/bin:$PATH" bun run e2e:canary --live` *(without `--i-authorize-mainnet-spend`)* | **`1`** | Refused immediately before config/network call |
| 5 | Secret-leak regex scan (`64-hex`, `api_key=`, `x-api-key`, `PRIVATE_KEY`, `postgres://`, long base58, `KEK`, `SECRET`, `JUPITER_API_KEY`) | **Clean** | **0 hits** across full dry-run & refusal logs; `.env` never read/printed |

### Observed Final Live `$0` Mainnet `--dry-run` Telemetry
- **Genesis Check:** `5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d` (Mainnet-Beta match)
- **Live SOL/USD (Jupiter V2 `/build`):** `64,590,050 µUSD/SOL` (`~$64.59`)
- **Live SIMD-0437 Dynamic Rents:** `82B = 1,066,800` · `106B = 1,188,720` · `145B = 1,386,840` · `165B = 1,488,440` · `288B = 2,113,280` · `443B = 2,900,680` · `607B = 3,733,800` lamports
- **W2 Authority Cap Check:** min `3,621,720` / rec `5,621,720` lamports `< 30,000,000` (`0.03 SOL` cap — **~8.3× below cap**)
- **Simulated Transactions (All `≤ 1,232B`):**
  - Idempotent USDC ATAs (W1/W2/User A/User B): **`568 B`** · simulation **OK**
  - `0.000 SOL` User A USDC swap (`feePayer = W1`): **`862 B`** · simulation **OK**
  - Jupiter Tx 1 (`SOL → USDC`): **`584 B`** · simulation **OK**
  - pm-AMM buy + sell + 2 ATAs + rent (`300,000n µUSDC`): **`749 B`** · buy & sell both pass @ **200 bps**
  - `initializeVault` + `$3 YES / $2 NO` (`60s / 300s`): **`593 B`** · simulation **OK**
  - `launchVaultMarket` (`payer = W1`): **`657 B`** (size verified ≤ 1,232B)
  - `resolveMarket` (`authority = W2`): **`350 B`** (size verified ≤ 1,232B)
  - `depositLiquidity`: **`459 B`** · simulation **OK**
  - `CloseAccount` rent reclaim: **`352 B`** · simulation **OK**
  - `claimWinnings + CloseAccount`: **`621 B`** size-verified (`INFO`: expected `InsufficientBalance` — no unclaimed winning shares exist in live state)

---

## 5. Sub-Agent Skill Execution Audit Table (Honest Telemetry)

| Agent | Session ID | Task IDs Executed | Loaded via `skill` tool | Read from canonical disk path | Missing / Skipped |
|---|---|---|---|---|---|
| **Neon** (Orchestrator) | Parent session | Phase 1 + 5-Check + Option 1 planning, delegation, reconciliation, Stage A verdict, build memory & reports | `rabbit_hole_protocol`, `build_memory_keeper` | None | None |
| **`arch-worker`** | `ses_dbea9928affem8VPTqL9pSaKeW` | `P1-A1`–`P1-A6`, `R2` root-cause, Stage B wallet audit | `rabbit_hole_protocol` | `repository_investigator`, `official_documentation_researcher`, `architecture_guardian`, `implementation_blueprinter`, `security_architect`, `root_cause_analyst` *(prior to mid-session skill catalog update)* | None |
| **`build-worker`** | `ses_dbe9dff27ffeUZZmpX1iBxo3ca` | `P1-B1`–`P1-B4`, `F1`/`F2`/`F3`/`R2` fixes, Option 1 upgrade, `F4`/`F5`/`F6` fixes | `rabbit_hole_protocol` (all turns); `vertical_slice_builder`, `provider_integration_builder`, `secure_implementation_engineer`, `concurrency_state_engineer` (Option 1 & `F4`–`F6` turns) | `secure_implementation_engineer`, `provider_integration_builder`, `concurrency_state_engineer`, `database_migration_guardian`, `vertical_slice_builder` *(initial `P1-B1`–`P1-B4` turn before catalog update)* | None |
| **`test-worker`** | `ses_dbe8ea5dfffe6W5BcOsf6pcrBj` | Phase 0 Check #2 update, `P1-T1`, `P1-T2`, `F1`–`F6`/`R2` verification, Option 1 audit | `rabbit_hole_protocol`, `unit_test_engineer`, `adversarial_test_engineer`, `security_validation_engineer`, `quality_gate_engineer`, `performance_test_engineer`, `code_review_engineer`, `outcome_verification_engineer` | None | None |

---

## 6. Residual Notes & Final Stage B 2-Wallet Funding Table

### Residual Notes (Honest Scope Boundaries)
1. **Live Execution Path (`--live`) Unrun:** Strictly `$0` spend enforced; `claimWinnings`, `withdrawLiquidity`/`claimLpResiduals`, and live `executeSolWager` two-tx runtime remain to be proven during Stage B (`P1-T3`).
2. **User B Dev-Cap Price Sensitivity (`LOW/MEDIUM`):** User B swaps `0.02 SOL`; at `~$64.59/SOL` that yields `~$1.29 USDC` (comfortably between the `$1.00` floor and `$2.00` `DEV_SAFETY_CAPS` ceiling). If SOL rose above `~$100/SOL`, `0.02 SOL` would exceed `$2.00` under `DEV_SAFETY_CAPS`.
3. **Low-Balance Cosmetic Alert (`F8`):** Funding W1 at `0.067 SOL` (recommended canary minimum) will emit the expected `< 0.25 SOL` relayer low-balance warning; funding W1 with `0.25 SOL` silences the alert and gives comfortable runway for Phases 2–3.
4. **DB Migration Baseline (`R3`):** Before running `bun run db:migrate` on any future schema change, baseline-record the Phase 0 pushed tables cleanly (never use `db:push --force`).
5. **Phase 3 Prerequisite (`A10`/`B2`):** `PYTH_API_KEY` will be required before Phase 3.

### Final 2-Wallet Funding Table for Stage B (`bun run e2e:canary --live`)
Because Option 1 creates all USDC ATAs idempotently and auto-funds ephemeral Users A & B from W1, **you only need to fund 2 wallets (`W1` + `W2`)** — **no manual `0.01 USDC` pre-sends required**:

| Wallet (`.env` Key) | Exact Minimum (Live Rents @ ~$64.60/SOL) | Recommended for Stage B (Clean Run + Headroom) | Recommended if Silencing `<0.25 SOL` Alert & Keeping Runway for Phases 2–3 | USDC Needed | Manual USDC ATA Setup? |
|---|---:|---:|---:|---:|---|
| **W1 — Relayer** (`RELAYER_PRIVATE_KEY`) | **0.0568 SOL** (`56,750,280` lamports — includes `launchVaultMarket` mints + Metaplex metadata) | **0.067 SOL** (`66,750,280` lamports) | **0.25 SOL** | **Min `$7.50` / Rec `$9.00` USDC** (`$5` vault seed + `$1` LP + `$1.50` User A + `$1.50` buffer) | **NO** (created idempotently by script) |
| **W2 — Fee-Router / Authority** (`FEE_ROUTER_PRIVATE_KEY` + `FEE_ROUTER_PUBKEY`) | **0.00363 SOL** (`3,621,720` lamports — `initializeVault` rent + fees; **8.3× below `0.03 SOL` cap**) | **0.006 SOL** (`5,621,720` lamports) | **0.01 SOL** *(strictly `< 0.03 SOL` cap)* | **`$0.00` USDC** | **NO** (created idempotently by script, paid by W1) |

### Stage B `.env` Checklist (When Ready)
- `WAGENN_MASTER_KEK_HEX` — 64-char hex (`openssl rand -hex 32`)
- `RELAYER_PRIVATE_KEY` — Base58 64-byte string OR Solana CLI JSON byte array `[...]`
- `FEE_ROUTER_PRIVATE_KEY` — Base58 64-byte string OR JSON byte array `[...]`
- `FEE_ROUTER_PUBKEY` — Canonical Base58 pubkey matching `FEE_ROUTER_PRIVATE_KEY`
- `LIVE_TRADING_ENABLED=true`, `AUTHORITY_OPS_ENABLED=true`, `DEV_SAFETY_CAPS=true`
- `PRIVATE_TEST_MARKET_PDA=` *(leave blank on first run — script creates ONE `$5` market and prints `PRIVATE_TEST_MARKET_PDA=<pda>` for Phases 2–3)*
- Explicit user go-ahead to execute `bun run e2e:canary --live --i-authorize-mainnet-spend`.
