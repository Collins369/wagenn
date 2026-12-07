# Phase 12 Stage B — Lower PREDICT pm-AMM Minimum Wager $10 → $3: Implementation

**Project:** Wagenn (`/home/xion/wagenn`)
**Date:** 2026-12-07
**Phase:** 12
**Stage:** B — implementation + focused verification (no commit, no deploy, no live action)
**Author:** build-worker
**Canonical inputs:** `docs/reports/phase_12_stage_a_report.md` (approved audit/spec, decision D1/D2); `docs/wagenn_blueprint.md`, `docs/TASK.md`, `docs/wagenn_build_memory.md`.

## 1. Scope & Gate Status

**Objective:** Lower the PREDICT pm-AMM production minimum wager from **$10.00 (`10_000_000n`)** to **$3.00 (`3_000_000n`)**, and the SOL-wager USD-equivalent minimum to **$3.00**, consistently across core validation (`assertWagerSpendCaps`, USDC + SOL USD-equivalent), the single-source config constants, the shared bot floor/preset derivation, Telegram/Discord copy (`/help`, `/wager` description, `setMyCommands`, slash description), while keeping Jupiter Prediction `/predict` at Jupiter’s mandatory **$5.00**.

**Resolved user decisions honored:** **D1** — production-only `$3` core floor (Option B); **D2** — beta disclosure `$10–$100 recommended` unchanged.

**Stage B status: PASS (implementation complete; focused checks green).** No overall task acceptance is claimed here — independent Stage C validation and any commit/deploy remain with the orchestrator.

**Baseline (PROVEN, unchanged):** HEAD `64a7f39ee9cdb490ca53ece1634a5a70ea0b7869a0d0d3c90c9d9749ec0291fd` (`main`) with the pre-existing uncommitted Phase 11 tree preserved. All six prohibited-file SHA-256 values still match the Stage A baseline (§4).

## 2. Task Breakdown & Exact Files Changed

**Changed by this stage (Phase 12):**

| File | Change |
|---|---|
| `src/config.ts` | `MIN_PRODUCTION_WAGER_USDC_E6` `10_000_000n`→`3_000_000n`; `PRODUCTION_USDC_PRESETS_E6` `[10M,25M,50M,100M]`→`[3M,5M,10M]`; comments `$3.00` / `$3/$5/$10`. |
| `src/bots/assetConvert.ts` | Imports `MIN_PRODUCTION_WAGER_USDC_E6` + `PRODUCTION_USDC_PRESETS_E6`; removed duplicate `PRODUCTION_SOL_USD_TARGETS_E6` (now derived from the shared preset); `minWagerFloorUsdcE6(false)`→`MIN_PRODUCTION_WAGER_USDC_E6`; comments `$3/$5/$10`; **added shared `validateWagerFloor`** (behavior-preserving extraction, see §3). |
| `src/wallet/manager.ts` | `assertWagerSpendCaps`: production-only `$3.00` floor for USDC (`amountRaw`) and SOL (`usdcEquivalentE6`, `<` not `<=`); dev `$1.00` floor + `$2.00` cap and user `max_tx_usdc_e6` untouched; new `$3.00` production messages. |
| `src/core/canonical.ts` | Doc comments only: `$10/$25/$50/$100`→`$3/$5/$10` around quick-bet presets. No logic change. |
| `src/bots/telegram.ts` | SOL "worth at least $10"→$3 via shared validator; `/help` `(min $10)`→`(min $3)`; `setMyCommands` `"Place a wager (min $10)"`→`(min $3)`; wager floor block routed through `validateWagerFloor`. |
| `src/bots/discord.ts` | Slash description `"Place a wager (min $10)"`→`(min $3)`; `/help` `(min $10)`→`(min $3)`; wager floor block routed through `validateWagerFloor`. |
| `scripts/verify-phase4.ts` | Phase-4 launch verification ladder/floor assertions re-pinned to `$3/$5/$10` / `3_000_000n` (would otherwise fail). |
| `tests/phase4.launch.test.ts` | Production ladder/floor `[3M,5M,10M]`, `MIN_PRODUCTION_WAGER_USDC_E6===3M`, preset labels `$3/$5/$10`, thin-pool fallback `$3`; header comment. |
| `tests/phase3_5.regression.test.ts` | Floor `3M`; `200M→[3M,5M,10M]`; `4M→[{label:"$3",3M}]`; `computeSolPresets(false)` USD targets `[3M,5M,10M]`. |
| `tests/phase2.card.test.ts` | `200M→[3M,5M,10M]`; `4M→[{label:"$3",3M}]`. |
| `tests/phase1.canonical.test.ts` | Uncapped quick-bet expectations `$25/$50`→`$5/$10`. |
| `tests/jupPredict.test.ts` | Added explicit Jupiter regression: `$3.00`/`$4.99` reject, `$5.00` accepts, constant `===5_000_000n`. |
| `tests/phase2.telegram.test.ts` | Added `setMyCommands` `(min $3)` description assertion + `/help` `(min $3)` test. |
| `tests/phase3.discord.test.ts` | Added slash description `(min $3)` assertion + `/help` `(min $3)` dispatch test. |
| `tests/jupPredict.bots.test.ts` | Re-pinned the Phase-11 static audit: `canonical.ts` hash updated to the Phase-12 comment-only content; `canonical.ts` excluded from the pre-commit "diff vs HEAD" gate (still byte-locked by hash). |
| `tests/phase12.minWager.test.ts` | **New** boundary suite (§3/E). |

**Preserved, not authored here (pre-existing Phase 11 uncommitted):** `docs/wagenn_build_memory.md`, `src/index.ts`, `src/workers/heliusListener.ts`, `tests/phase2.workers.test.ts`, `src/bots/syndicationCard.ts`, `tests/phase11.*`, and Phase 11 report files. `git diff --stat` therefore mixes Phase 11 + Phase 12; the authoritative Phase 12 diffset is the files listed above.

**Prohibited/untouched (hashes verified §4):** `src/db/schema.ts`, `package.json`, `bun.lock`, `src/core/jupPredict.ts`, `src/workers/pythResolver.ts`, `src/core/autoClaim.ts`, `.env`, Railway. No new dependencies. `DEV_SAFETY_CAPS` values and `max_tx_usdc_e6` enforcement unchanged.

## 3. Grounded Findings / Decisions / Closed Defects

### A. Production vs dev floor (CLOSED)
`assertWagerSpendCaps` now enforces a **production-only** `$3.00` floor:
- USDC: after the `$1.00` absolute floor, `if (!config.devSafetyCaps && amountRaw < 3_000_000n)` throws `USDC wager below the $3.00 production minimum`.
- SOL: after the `0.01 SOL` absolute floor and conversion, `if (!config.devSafetyCaps && inputAsset==="SOL" && usdcEquivalentE6 < 3_000_000n)` throws a `$3.00 production minimum` message. Exactly `$3.00` is accepted because the comparison is `<`.
- Dev (`DEV_SAFETY_CAPS=true`) is unchanged: `$1.00` floor; `$3` is rejected by the **`$2.00` cap**, not the production floor; `$1–$2` remains valid. The `$2.00` cap and the user `max_tx_usdc_e6` checks are byte-for-byte unchanged.

### B. Core enforcement — pmamm / relayer audit (CLOSED)
- All three wager `planPmammSwap` call sites set `enforceWagerCaps: true` (`pmamm.ts:1031,1337,1604`), and `executeSolWager` calls `assertWagerSpendCaps` before Tx1 (`pmamm.ts:1190`). No production wager path bypasses the guard → **manager-only enforcement is sufficient; `pmamm.ts` was not modified** (also keeps its Phase-11 protected hash intact).
- No relayer/anti-drain module holds an independent `$10` wager minimum; relayer logic lives in `manager.ts` and uses `MAX_SEED_USDC_E6` ($10 seed cap, unchanged decoy). **No anti-drain change was needed.**
- `assertPreTx1SolWagerFloor` still defaults to the `$1` absolute floor; because `assertWagerSpendCaps` ($3 SOL) runs first in `executeSolWager`, it is not a bypass. Left unchanged per the `$1` absolute-floor instruction.

### C. Jupiter `/predict` unchanged (CLOSED)
`src/core/jupPredict.ts` and `src/bots/predictUi.ts` untouched. `JUP_PREDICT_MIN_ORDER_USDC_E6 === 5_000_000n`; explicit regression proves `$3.00`/`$4.99` reject (`MIN_ORDER`) and `$5.00` accepts. `/predict` `$5/$10` presets unaffected.

### D. Presets / copy (CLOSED)
- Single source: production USDC ladder and SOL USD targets now both derive from `PRODUCTION_USDC_PRESETS_E6` = `$3/$5/$10`; `minWagerFloorUsdcE6(false)` = `3_000_000n`.
- Copy: both bots’ SOL "at least $10" → `$3`; `/help` and wager descriptions → `(min $3)`; `setMyCommands` + slash description → `(min $3)`. USDC floor messages now render `$3` (via `minWagerFloorUsdcE6` / `formatUsdc`/`$${n/1e6}`).
- Decoys preserved: `MAX_SEED_USDC_E6` ($10), `MIN_WAGER_LAMPORTS` (0.01 SOL), SOL dev presets `[10M,20M,30M]` lamports, `BASE_QUICK_BET_PRESETS`, metadata fee, ms-expiry. Beta disclosure `$10–$100 recommended` (D2) unchanged.

### E. New boundary suite (`tests/phase12.minWager.test.ts`)
Covers: config constants + decoys; production USDC `2_999_999n` reject / `3_000_000n` / `5_000_000n` accept with **zero fake sends on rejection**; production SOL USD-equivalent below/at/above `$3`; dev-cap coexistence (`$3` rejected by `$2` cap, `$1` passes, `MAX_WAGER_USDC_E6` unchanged); user `max_tx_usdc_e6` ceiling; shared Telegram/Discord `validateWagerFloor` (USDC `$2.99/$3/$5`; SOL below/at/above `$3` at injected `$200/SOL`; dev caps; missing price allows); Discord slash `(min $3)`. Jupiter `$5` regression lives in `tests/jupPredict.test.ts`.

### F. Deviations / decisions (disclosed)
1. **Shared validator extraction.** The two bots had duplicated, near-identical inline wager floor/cap logic that is not exported, so it could not be unit-tested as the contract requires. I extracted the identical logic into `validateWagerFloor` in `assetConvert.ts` (the existing “shared for BOTH platforms” module) and routed both bots through it. Messages/order/semantics are preserved (USDC floor → dev cap → per-tx cap; SOL dev floor → dev cap → prod USD-equivalent; missing SOL price allowed). This enables real Telegram+Discord validation tests without brittle full-bot harnesses.
2. **Phase-11 static-audit re-pin.** `tests/jupPredict.bots.test.ts` (Phase-11) byte-locks `src/core/canonical.ts`, which Phase 12’s approved plan intentionally edits (comments only). The canonical hash was re-pinned to the new content and canonical excluded from the pre-commit *diff-vs-HEAD* gate (it is still byte-locked by the hash test). All other protected hashes and the `length===7` assertion are intact. Surface to orchestrator as a cross-phase test-maintenance item.

## 4. Exact Verification Commands & Observed Outputs

All commands run in `/home/xion/wagenn`. No network, no signing, no bot start, no deploy, no `git push`.

| Command | Observed outcome |
|---|---|
| `git rev-parse HEAD` | `64a7f39ee9cdb490ca53ece1634a5a70ea0b7869a0d0d3c90c9d9749ec0291fd` (`main`). |
| `sha256sum src/db/schema.ts package.json bun.lock src/core/jupPredict.ts src/workers/pythResolver.ts src/core/autoClaim.ts` | All six match Stage A baseline (schema `908ff7a4…`, package.json `1765e313…`, bun.lock `349552a1…`, jupPredict `d4501297…`, pythResolver `f6ae630e…`, autoClaim `787d7154…`). **UNCHANGED.** |
| `bun run typecheck` | **EXIT 0**, `$ tsc --noEmit`, no diagnostics. |
| `bun test tests/phase12.minWager.test.ts tests/phase4.launch.test.ts tests/phase3_5.regression.test.ts tests/phase2.card.test.ts tests/phase1.canonical.test.ts tests/phase1.wallet.test.ts tests/jupPredict.test.ts` | **EXIT 0** — **249 pass / 0 fail**, 1443 expect calls, 7 files. |
| `bun test tests/phase2.telegram.test.ts tests/phase3.discord.test.ts tests/jupPredict.bots.test.ts tests/phase11.predictEphemeral.test.ts tests/phase11.createCard.test.ts` | **EXIT 0** — **192 pass / 0 fail**, 812 expect calls, 5 files. |
| `bun test tests/phase0.test.ts tests/phase1.core.test.ts` | **EXIT 0** — **83 pass / 0 fail**, 408 expect calls, 2 files. |
| `git status --porcelain` / `git diff --stat` | Phase 11 tree preserved; Phase 12 edits present as tabulated in §2. |
| Source/test `$10` sweep | Remaining `$10` = seed cap, beta `$10–$100`, Jupiter `predictUi` `$10`, Co-Host `$10` dev cap, canonical/config `$3/$5/$10` comments. No stale PREDICT `min $10`/`at least $10`. |

**Total focused tests: 524 pass / 0 fail** across 14 files. Full `bun test` deliberately not run (test-worker owns it).

## 5. Sub-Agent Skill Execution Audit Table

| Skill | Loading mechanism | Result |
|---|---|---|
| `rabbit_hole_protocol` | `skill` tool, exact ID | **SUCCESS** |
| `vertical_slice_builder` | `skill` tool, exact ID | **SUCCESS** |
| `secure_implementation_engineer` | `skill` tool, exact ID | **SUCCESS** |
| `unit_test_engineer` | `skill` tool denied ×2 → canonical disk fallback (`skills/tests/unit_test_engineer.md`) | **SUCCESS via disk fallback — SKILL_DRIFT** |
| `scope_and_requirements_architect` | `skill` tool denied ×2 → canonical disk fallback (`skills/arch/scope_and_requirements_architect.md`) | **SUCCESS via disk fallback — SKILL_DRIFT** |

**Loaded via `skill` tool:** 3. **Denied then disk-fallback:** 2 (`unit_test_engineer`, `scope_and_requirements_architect`). **Missing/skipped:** none. **SKILL_DRIFT:** YES for the two disk-fallback skills (honest disclosure: `skill` tool returned `permission.rejected` on both the initial and single retry attempt).

## 6. Residual Notes / Next Gate Prerequisites

1. **Stage C (independent)** must run the full suite, separately re-verify the six prohibited hashes, and adjudicate the two disclosed deviations (§3.F): the shared `validateWagerFloor` extraction and the Phase-11 static-audit re-pin for `canonical.ts`.
2. **No commit/deploy/broadcast** was performed. `package.json`/`bun.lock` untouched → no dependency drift.
3. **Do not regress:** Jupiter `/predict` `$5`, Co-Host/`MAX_SEED` `$10`, user `max_tx_usdc_e6`, Phase 11 group `/predict`/`/create`, Phase 9 auto-claim. Confirmed by the 524 focused tests, but Stage C owns the full-suite claim.
4. **Docs:** `docs/wagenn_build_memory.md` intentionally **not** updated (deferred to phase completion per contract); `docs/reports/phase_12_stage_a_report.md` unmodified.
5. **Stage B verdict: PASS**, bounded to the approved implementation scope.

## Flags

`SCHEMA_TOUCHED:NO` · `PACKAGE_JSON_TOUCHED:NO` · `JUP_PREDICT_TOUCHED:NO` · `PYTH_RESOLVER_TOUCHED:NO` · `AUTOCLAIM_TOUCHED:NO` · `DEV_SAFETY_CAPS_CHANGED:NO` · `MAX_TX_CAP_CHANGED:NO` · `MAINNET_BROADCAST:NO` · `BOTS_STARTED:NO` · `RAILWAY_TOUCHED:NO` · `GIT_PUSH:NO`.
