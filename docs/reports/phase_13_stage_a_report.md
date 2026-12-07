# Phase 13 Stage A — Optional `/create` Pool Seeding + LP Auto-Settlement: Investigation & Spec

**Project:** Wagenn (`/home/xion/wagenn`)
**Date:** 2026-12-07
**Phase:** 13
**Stage:** A — read-only investigation and implementation specification
**Author of record:** Flash-Orchestrator, synthesized from `arch-worker` evidence (arch-worker did not write this file)
**Canonical sources:** `docs/wagenn_blueprint.md`, `docs/TASK.md`, `docs/wagenn_build_memory.md`, installed `@pm-amm/sdk@0.2.0`, official pm-AMM API reference.

## 1. Scope & Gate Status

**Objective:**
1. Optional upfront USDC pool seeding in `/create` for `PRICE_PYTH` and `SOCIAL`, using the existing `deps.depositLiquidity`/`executeDepositLiquidity` path, so new markets launch funded and tradable (`L_eff > 0`).
2. Automatic + DM fail-safe LP settlement after resolution so creator/Co-Host LP value is never stranded.

**Resolved user decisions:**
- **D1 — Corrected LP mechanism approved:** resolved markets reject `withdrawLiquidity` (`MarketAlreadyResolved`); implement **`claimLpResiduals` → `claimWinnings`** in one guarded transaction. Do not add/use `executeWithdrawLiquidity` for post-resolution settlement.
- **D2 — Seed range:** for now/testing, accept only **$2.00–$10.00 USDC seed**. Do **not** increase `MAX_SEED_USDC_E6` ($10) or user `maxTxUsdcE6`; the existing caps remain. `50` examples are rejected under defaults and are not the test range.
- **D3 — Relayer-paid ATA rent:** reuse the existing Phase 9 guarded claim path (relayer fee payer; `claimWinnings` atomically closes outcome ATAs). No separate `CloseAccount`; no new gas-sponsorship policy.

**Stage A gate status: PASS** (specification complete; implementation not yet run).

**Baseline (PROVEN):**
- HEAD `608f5c5d82583f35a9f6988331010e9da56abd7960c0469193930c9705e0aebf` (`main`), clean tree.
- Prohibited-file SHA-256:
  - `src/db/schema.ts` `908ff7a497e98a77a837405dd1ae8388ab2328e937940306b146a9738fe5c11b`
  - `package.json` `1765e3131180564658a834eddb7fe49de7496de25c627300598bc0888a7c9f59`
  - `bun.lock` `349552a1969942778d2f3d9a3025dd1537a79c6d626d22dfe68ee462953e8e52`
  - `src/core/jupPredict.ts` `d45012971240e024737602ea26211490da03614e52524fa90e72bd8c09b3fe77`
  - `src/workers/pythResolver.ts` `f6ae630e08c7dd77808d4065cc1ae673647d06075dfa8da4bb331e060b9c24a3`

## 2. Task Breakdown & Exact Files Changed

**Files changed by Stage A: NONE.**

**Planned Stage B file set:**
- `src/core/pythCreateSpec.ts` — optional leading `<pool>` for PRICE and SOCIAL; `poolUsdcE6`; `INVALID_POOL`; usage examples with $2–$10 seeds.
- `src/bots/authorityOps.ts` — pre-flight validation, create-then-seed, seed outcome, creator resolution for PRICE, `lp_positions` recording via existing deposit path.
- `src/index.ts` — shared `createLiquidityDepositor`/seed executor wiring; autoClaim LP service wiring.
- `src/bots/telegram.ts`, `src/bots/discord.ts` — seed success/failure card hints; DM LP withdraw button/handler; messages.
- `src/bots/cardRenderer.ts` — `c:<CODE>:LP` callback asset.
- `src/core/pmamm.ts` — `markLpPositionsWithdrawnForUser`; documentation that `withdrawLiquidity` is pre-resolution only; claim-residuals helpers if needed.
- `src/core/autoClaim.ts` — LP withdrawal service, separate in-flight map, participant query, auto-trigger after trader claims, USDC-delta receipt, per-user isolation.
- Tests: parser/create/seeding/card; LP core/auto/bots; existing Phase 9/10/11 regressions.
- Reports: `phase_13_stage_b_report.md`, `phase_13_stage_c_report.md`, `phase_13_report.md`; memory append at completion.

**Prohibited/untouched:** `src/db/schema.ts`, `package.json`, `bun.lock`, `src/core/jupPredict.ts`, `src/workers/pythResolver.ts`, `.env`, Railway. `pythResolver.ts` remains unchanged; auto-withdraw is triggered through existing `autoClaimResolvedMarket` hooks.

## 3. Grounded Findings / Decisions / Closed Defects

### A. Parser
- Current grammar: `classifyCreateSpec` (`pythCreateSpec.ts:566-576`), legacy `parseLegacyPythSpec` (`:352-397`), natural `parseNaturalPythSpec` (`:399-450`), SOCIAL (`:483-545`).
- Add a pure prefix matcher for an optional leading numeric pool (`$` optional, up to 6 decimals) **only** when the remainder starts with a recognized legacy/natural/SOCIAL head. `poolUsdcE6` is `null` for all pool-less forms, preserving existing behavior/canonical hashes.
- `5 PRICE_PYTH ...` = seeded legacy; `$5 XRP above ...` = seeded natural; `5 "Will ...?" 15m` = seeded SOCIAL. Malformed pool (`5.1234567`) → `INVALID_POOL`; `1INCH` remains a ticker, not a pool.
- Usage examples must use the approved $2–$10 range, not `50`.

### B. Pre-flight (before `createMarketWithAuthority`)
- Constants: `SAFETY_LIMITS.MIN_WAGER_USDC_E6 = 1_000_000n`; `DEV_SAFETY_CAPS.MAX_SEED_USDC_E6 = 10_000_000n`; `MAX_WAGER_USDC_E6 = 2_000_000n` is wager-only; user `maxTxUsdcE6` default 25M, `/cap` ceiling $1,000.
- **New pool-seed range:** `MIN_POOL_SEED_USDC_E6 = 2_000_000n`; max remains `MAX_SEED_USDC_E6 = 10_000_000n`. Enforce `$2 <= seed <= $10` for `/create <pool>` regardless of dev-cap mode, plus `seed <= user.maxTxUsdcE6`, plus live USDC ATA balance `>= seed`.
- Creator = operator's DM custodial `users` row resolved by platform identity. Missing wallet/encrypted keys, below $2, above $10, above user cap, or insufficient USDC → reject before any create/seed transaction, zero DB writes.
- `50` is intentionally not supported under current caps; tests use `$2/$5/$10` and prove `$1.99`, `$10.01`, and `50` reject before create.

### C. Create-then-seed ordering
- `authorityOps` resolves the creator for PRICE (as SOCIAL already does), parses `poolUsdcE6`, runs pre-flight, calls `createMarketWithAuthority`, gates on `sent === true && signature`, persists the market, then invokes injected `seedLiquidity` (`executeDepositLiquidity`) before returning.
- The bot’s Phase 11 `finishCreateSuccess` then refreshes/hydrates, loads the market, posts/pins the card with the live seeded pool. Seed failure still returns `ok:true` with a `seed` outcome; the card posts unseeded with a clear `/join <CODE> cohost <amount>` retry hint.
- Dedup hit with a pool: do not seed an existing market; return an `EXISTING_MARKET` seed outcome/hint.
- Seed execution is recorded in existing `lp_positions` via `executeDepositLiquidity`; no schema change.

### D. LP participant tracking (no schema change)
- `lp_positions` already records creator seed and Co-Host deposits (`schema.ts:196-227`); `executeDepositLiquidity` updates it and `markets.poolUsdcE6`.
- `group_syndications` has `adminUserId`/`adminWallet` (not `cohostUserId`/`cohostWallet`); `lpDepositedUsdcE6` is cumulative Co-Host accounting and is not decremented.
- Post-resolution participants = `lp_positions` rows with `withdrawn=false` joined to users with wallet + encrypted key fields. This covers creator + Co-Hosts.
- `loadMarket` derives live depth from active `lp_positions`; after settlement mark rows withdrawn and syndications dirty.

### E. CRITICAL mechanism correction (PROVEN)
- `client.ix.withdrawLiquidity` burns raw I80F48 shares and returns YES+NO; it is **rejected post-resolution** (`MarketAlreadyResolved`). Official pm-AMM docs: post-resolution path is `claim_lp_residuals` → `claim_winnings`; repo canary proves the same.
- There is no LP SPL mint/ATA; LP is the `LpPosition` PDA read via `client.fetchLpPosition`.
- `claimLpResiduals` mints `(cum − checkpoint) × shares`; `resolve_market` final accrual releases reserves; `claimWinnings` pays $1 per winning token, ignores its `amount` argument, and atomically closes outcome ATAs.
- **Implementation:** one guarded transaction with idempotent YES/NO ATA creates, `1_400_000` CU limit, `buildClaimLpResidualsInstruction` + `buildClaimWinningsInstruction`; measure USDC ATA delta for the receipt. `withdrawLiquidity` remains pre-resolution-only and is not used by autoClaim. No separate `CloseAccount`.
- Participation API: `withdrawUserMarketLiquidity({marketPda,userId,source:"auto"|"manual"})` with separate `inFlightLp` lock; zero/checkpoint-equal LP state → `NOTHING_TO_WITHDRAW` with zero decrypt/send; non-zero → guarded settlement; per-user isolation; best-effort DM receipt.
- `autoClaimResolvedMarket` runs trader `claimWinnings` first, then a separate LP participant loop in its own try/catch; LP failure never changes trader summary or throws.

### F. DM `/portfolio` fail-safe
- Add DM-only `💧 Withdraw LP <CODE>` with `c:<CODE>:LP` (14 bytes ≤64/≤100); server-derived identity; group/forged taps refused.
- Show for resolved markets where the user has a non-withdrawn `lp_positions` row; service returns `WITHDRAWN`, `NOTHING_TO_WITHDRAW`, `NOT_RESOLVED`, `LIVE_TRADING_DISABLED`, `USER_NOT_FOUND`, or retryable `RPC_ERROR`.
- After success mark `lp_positions.withdrawn=true`, decrement `markets.poolUsdcE6` by contributed USDC clamped at 0, mark syndications dirty.

## 4. Exact Verification Commands & Observed Outputs

Read-only commands run by `arch-worker`:

| Command | Observed outcome |
|---|---|
| `git rev-parse HEAD`; `git status --porcelain` | `608f5c5…`; empty. |
| `sha256sum` prohibited files | Matches §1. |
| `rg`/`sed` reads of pythCreateSpec, authorityOps, telegram/discord `/create`/`/join`, index, pmamm, autoClaim, schema, cardRenderer, tests | Evidence in §3. |
| `@pm-amm/sdk@0.2.0` types/source + official pm-AMM docs + canary scripts | Corrected post-resolution path; no LP ATA; `withdrawLiquidity` reverts post-resolution. |

**NOT run (prohibited this stage):** `bun test`, `bun run typecheck`, bot start, live Telegram/Discord, transactions, Railway. Typecheck/test baseline remains unverified until Stage B/C.

## 5. Sub-Agent Skill Execution Audit Table

| Skill | Loading mechanism | Result |
|---|---|---|
| `rabbit_hole_protocol` | `skill` tool, exact ID | SUCCESS |
| `repository_investigator` | `skill` tool, exact ID | SUCCESS |
| `implementation_blueprinter` | `skill` tool, exact ID | SUCCESS |
| `official_documentation_researcher` | `skill` tool, exact ID | SUCCESS |
| `concurrency_state_engineer` | `skill` tool denied twice; canonical disk fallback | SUCCESS via fallback; **SKILL_DRIFT** |

## 6. Residual Notes / Next Gate Prerequisites

1. **Stage B** implements the parser, pre-flight, create-then-seed, LP settlement, DM fail-safe, and tests; no schema/package/jupPredict/pythResolver changes.
2. **Seed policy:** $2–$10 only; existing `$10` max and user caps untouched. `50` examples are not supported under defaults.
3. **LP mechanism:** use `claimLpResiduals → claimWinnings`; `withdrawLiquidity` is pre-resolution-only and would revert after resolution.
4. **Relayer ATA rent:** reuse the Phase 9 guarded claim path; outcome ATAs created idempotently and atomically closed by `claimWinnings`; no separate `CloseAccount`.
5. **Known risk:** `executeDepositLiquidity` currently swallows a DB ledger write failure; verify the `lp_positions` row after seed and surface a warning; full reconciliation is a follow-up.
6. **No live chain/bot:** all verification must use fakes/`LIVE_TRADING_ENABLED=false`; no push/deploy/mainnet.
7. **Stage A verdict: PASS** — investigation/spec complete; corrected mechanism and seed policy explicitly approved.
