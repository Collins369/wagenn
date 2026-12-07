# Phase 12 Stage A — Lower PREDICT pm-AMM Minimum Wager $10 → $3: Audit + Specification

**Project:** Wagenn (`/home/xion/wagenn`)
**Date:** 2026-12-07
**Phase:** 12
**Stage:** A — read-only repo-wide audit and implementation specification
**Author of record:** Flash-Orchestrator, synthesized from `arch-worker` evidence (arch-worker did not write this file)
**Canonical sources:** `docs/wagenn_blueprint.md`, `docs/TASK.md`, `docs/wagenn_build_memory.md`

## 1. Scope & Gate Status

**Objective:** Lower the PREDICT pm-AMM production minimum wager from **$10.00 (`10_000_000n` micro-USDC)** to **$3.00 (`3_000_000n`)**, and the SOL-wager USD-equivalent minimum to **$3.00**, consistently across core validation, Relayer/anti-drain checks (where enforced), Telegram/Discord bots, card quick-bet UI, `/help`, and Telegram `setMyCommands`—while keeping Jupiter Prediction `/predict` at Jupiter’s mandatory **$5.00 (`5_000_000n`)**.

**Resolved user decisions:**
- **D1 — Enforce `$3` in core production (Option B approved).** Add a production-only `$3` hard floor to `assertWagerSpendCaps` for USDC and SOL USD-equivalent; keep the dev `$1` absolute floor and `$2 DEV_SAFETY_CAPS` cap exactly as-is. Do not relax `DEV_SAFETY_CAPS` or `max_tx_usdc_e6`.
- **D2 — Leave the beta disclosure unchanged.** `"micro-stakes ($10–$100) recommended"` is a recommended band, not the minimum; do not churn `/metrics`/help expectations for it.

**Stage A gate status: PASS** (read-only specification; no implementation or tests run).

**Baseline (PROVEN):**
- HEAD `64a7f39ee9cdb490ca53ece1634a5a70ea0b7869a0d0d3c90c9d9749ec0291fd` (`main`).
- Working tree carries the user’s uncommitted **Phase 11** changes (modified: memory, Telegram/Discord, index, helius listener, four test files; untracked: Phase 11 reports, `src/bots/syndicationCard.ts`, `tests/phase11.*`). **Preserved; no writes in Stage A.**
- Prohibited-file SHA-256 baseline:
  - `src/db/schema.ts` `908ff7a497e98a77a837405dd1ae8388ab2328e937940306b146a9738fe5c11b`
  - `package.json` `1765e3131180564658a834eddb7fe49de7496de25c627300598bc0888a7c9f59`
  - `bun.lock` `349552a1969942778d2f3d9a3025dd1537a79c6d626d22dfe68ee462953e8e52`
  - `src/core/jupPredict.ts` `d45012971240e024737602ea26211490da03614e52524fa90e72bd8c09b3fe77`
  - `src/workers/pythResolver.ts` `f6ae630e08c7dd77808d4065cc1ae673647d06075dfa8da4bb331e060b9c24a3`
  - `src/core/autoClaim.ts` `787d71549ee218840d7f72361e331c1c6da317fa55aea94abe44863e6ee0679d`

## 2. Task Breakdown & Exact Files Changed

**Files changed by Stage A: NONE.**

**Planned Stage B file set:**
- `src/config.ts` — `MIN_PRODUCTION_WAGER_USDC_E6` 10M→3M; `PRODUCTION_USDC_PRESETS_E6` → `[3M, 5M, 10M]`; comments.
- `src/bots/assetConvert.ts` — derive `PRODUCTION_SOL_USD_TARGETS_E6` from `PRODUCTION_USDC_PRESETS_E6`; `minWagerFloorUsdcE6(false)` returns `MIN_PRODUCTION_WAGER_USDC_E6`; comments.
- `src/wallet/manager.ts` — `assertWagerSpendCaps` production-only `$3` floor for USDC and SOL USD-equivalent (D1 Option B); keep `$1` dev floor and `$2` dev cap; no `max_tx_usdc_e6` relaxation.
- `src/core/pmamm.ts` — audit only; if any production wager path bypasses `assertWagerSpendCaps`, route through the production floor without changing the `$1` dev floor. (Not prohibited, but minimal changes only.)
- `src/core/canonical.ts` — comments only (quick-bet presets already use the config constants).
- `src/bots/telegram.ts` — SOL “$10” string, `/help` `(min $10)`, `setMyCommands` description.
- `src/bots/discord.ts` — SOL “$10” string, slash description, `/help`.
- Tests: `tests/phase4.launch.test.ts`, `tests/phase3_5.regression.test.ts`, `tests/phase2.card.test.ts`, `tests/phase1.canonical.test.ts`; add production-boundary tests for core/bots/SOL; keep Jupiter `$5` tests.
- Reports: `phase_12_stage_b_report.md`, `phase_12_stage_c_report.md`, `phase_12_report.md`; memory append at completion.

**Prohibited/untouched:** `src/db/schema.ts`, `package.json`, `bun.lock`, `src/core/jupPredict.ts`, `src/workers/pythResolver.ts`, `src/core/autoClaim.ts`, `.env`, Railway. `DEV_SAFETY_CAPS` values and user `max_tx_usdc_e6` enforcement are unchanged.

## 3. Grounded Findings / Decisions / Closed Defects

### A. Where the `$10` actually lives (PROVEN)
- `MIN_PRODUCTION_WAGER_USDC_E6 = 10_000_000n` (`config.ts:126`) and `PRODUCTION_USDC_PRESETS_E6 = [10M,25M,50M,100M]` (`config.ts:132-137`) are the production ticket minimum/ladder.
- `minWagerFloorUsdcE6(devSafetyCaps)` (`assetConvert.ts:121-125`) hardcodes `$10` for production and `$1` for dev.
- Bots consume it: `telegram.ts:4096-4100,4121-4126`; `discord.ts:2046-2048,2063-2068`.
- **Core does not hold `$10`:** `assertWagerSpendCaps` (`manager.ts:1874-1920`), `pmamm.ts:489,1124,1280`, `canonical.ts:96` enforce the absolute `SAFETY_LIMITS.MIN_WAGER_USDC_E6 = 1_000_000n` ($1.00). The blueprint/TASK document `$1.00`/`0.01 SOL` as the canonical floor.
- **Disposition: CLOSED** — `$10` is a UI-tier production ticket minimum; `$3` is the new production floor, with the dev `$1` floor preserved.

### B. `DEV_SAFETY_CAPS` interaction (PROVEN)
- `MAX_WAGER_USDC_E6 = 2_000_000n` ($2.00), `MAX_WAGER_LAMPORTS_E9 = 30_000_000n`, default `devSafetyCaps=true`.
- Dev mode: floor `$1`, cap `$2`; `$3` is rejected by the **cap**, not the minimum.
- Production mode: floor `$3` (after change), cap = user `maxTxUsdcE6` ($25 default).
- **Conflict:** `DEV_SAFETY_CAPS_CONFLICT: YES`, mode-scoped. No relaxation. Boundary tests for `$3` must use `DEV_SAFETY_CAPS=false`; the existing `$2.01` dev-cap rejection remains.

### C. Jupiter `/predict` independence (PROVEN)
- `JUP_PREDICT_MIN_ORDER_USDC_E6 = 5_000_000n` (`jupPredict.ts:40`), enforced at `jupPredict.ts:753-771`; `/predict` presets are `$5/$10`.
- **Disposition: CLOSED** — untouched; `$3.00`/`$4.99` still reject, `$5.00` accepts.

### D. Decisions
1. **D1 approved:** core production `$3` floor in `assertWagerSpendCaps` for USDC and SOL USD-equivalent; dev `$1`/`$2` unchanged.
2. **Preset ladder:** `[3_000_000n, 5_000_000n, 10_000_000n]` ($3/$5/$10), 25% pool-cap filtered, `$3` floor fallback.
3. **D2 approved:** leave beta disclosure `$10–$100` unchanged.
4. **Do not change decoy `10_000_000n` values:** `MAX_SEED_USDC_E6` ($10 seed cap), `MIN_WAGER_LAMPORTS` (0.01 SOL), SOL dev presets `[10M,20M,30M]` lamports, `BASE_QUICK_BET_PRESETS`, metadata fee, ms-expiry check.
5. **Do not touch Jupiter `jupPredict.ts` or `predictUi.ts` `$5/$10` presets.**

### E. Risks / edge cases
- `assertWagerSpendCaps` is a safety-critical function; the production-only floor must not alter dev behavior or the `$2` cap.
- SOL conversion: compare `usdcEquivalentE6` to the production floor with `<` (accept exactly `$3`), after the 0.01 SOL absolute floor.
- Thin-pool fallback may push the `$3` floor even on sub-$3 pools; pre-existing `$10` behavior.
- Telegram confirm-time SOL refloor is `1n` in prod (`telegram.ts:2211-2218`); first-pass validation still enforces `$3` USD-equivalent. Optional hardening only.
- Static `cardRenderer` SOL dev presets `0.01/0.02/0.03 SOL` are below `$3` at ~$56 SOL, but live card default is USDC; live SOL presets come from `computeSolPresets` (fixed via the shared preset constant).
- No schema/dependency changes.

## 4. Exact Verification Commands & Observed Outputs

Read-only commands run by `arch-worker`:

| Command | Observed outcome |
|---|---|
| `pwd`; `git rev-parse HEAD`; `git rev-parse --abbrev-ref HEAD` | `/home/xion/wagenn`; `64a7f39…0291fd`; `main`. |
| `git status --porcelain`; `git log --oneline -5` | Phase 11 tree preserved; HEAD `64a7f39`. |
| `sha256sum` six prohibited files | Matches §1. |
| `rg`/`sed` reads of config, canonical, pmamm, assetConvert, telegram, discord, cardRenderer, predictUi, manager, web server, jupPredict, tests | Evidence in §3. |

**NOT run (prohibited this stage):** `bun test`, `bun run typecheck`, bot start, live Telegram/Discord, transactions, Railway. Typecheck/test baseline remains unverified until Stage B/C.

## 5. Sub-Agent Skill Execution Audit Table

| Skill | Loading mechanism | Result |
|---|---|---|
| `rabbit_hole_protocol` | `skill` tool, exact ID | SUCCESS |
| `repository_investigator` | `skill` tool, exact ID | SUCCESS |
| `implementation_blueprinter` | `skill` tool, exact ID | SUCCESS |
| `scope_and_requirements_architect` | `skill` tool, exact ID | SUCCESS |

**Loaded via `skill` tool:** all four. **Denied:** none. **Disk fallback:** none.
**Missing/skipped:** none. **SKILL_DRIFT:** none.

## 6. Residual Notes / Next Gate Prerequisites

1. **Stage B** applies the config/preset/SOL-floor/core-production-floor/bot-copy changes, updates the four affected test files, adds `$2.99`/`$3.00`/`$5.00` USDC and SOL USD-equivalent boundary tests, and keeps the Jupiter `$5` tests.
2. **`DEV_SAFETY_CAPS` stays `$2` dev cap; `$3` is production-only.** Test `$3` acceptance with `DEV_SAFETY_CAPS=false`; keep `$2.01` dev-cap rejection with caps ON.
3. **Do not regress** Jupiter `/predict` `$5`, Co-Host/`MAX_SEED` `$10`, user `max_tx_usdc_e6`, Phase 11 group UX, or Phase 9 auto-claim.
4. **Stage A verdict: PASS** — the production/UI vs core `$1` discrepancy is proven and reconciled; Option B core enforcement plus Option A ticket/preset/copy is fully specified; no files changed and no live action taken.
