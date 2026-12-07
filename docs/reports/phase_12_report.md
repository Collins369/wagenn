# Phase 12 — PREDICT pm-AMM Minimum $10 → $3: Final Orchestrator Report

**Project:** Wagenn (`/home/xion/wagenn`)
**Date:** 2026-12-07
**Phase:** 12
**Author of record:** Flash-Orchestrator
**Evidence basis:** `arch-worker` repo-wide read-only audit; `build-worker` implementation; `test-worker` independent Stage C verification; orchestrator final hash/diff reconciliation.
**Persisted stage reports:** `docs/reports/phase_12_stage_a_report.md`, `phase_12_stage_b_report.md`, `phase_12_stage_c_report.md`.

## 1. Scope & Gate Status

**Objective:** Lower the PREDICT pm-AMM production minimum wager from **$10.00 (`10_000_000n`)** to **$3.00 (`3_000_000n`)**, including SOL USD-equivalent, across core validation, Relayer/anti-drain checks where present, Telegram/Discord bots, card quick-bet presets, `/help`, and Telegram `setMyCommands`—while keeping Jupiter Prediction `/predict` at **$5.00 (`5_000_000n`)** and leaving `DEV_SAFETY_CAPS`/`max_tx_usdc_e6` enforcement untouched.

**Overall status: `PASS` (bounded to local/static/fake-seam verification).** Stage C gate is **PASS**: typecheck, 897/897 tests, `$3` production/core/bot/SOL boundaries, dev-cap coexistence, stale-`$10` audit, Jupiter `$5` regression, and prohibited hashes are independently verified. No live chain/bot/deploy tier was exercised.

**Resolved decisions:**
- **D1 approved:** enforce `$3` as a **production-only** core floor in `assertWagerSpendCaps` for USDC and SOL USD-equivalent; dev keeps the `$1` absolute floor and `$2` `DEV_SAFETY_CAPS` cap.
- **D2 approved:** leave the beta disclosure `"micro-stakes ($10–$100) recommended"` unchanged; it is a recommended band, not the minimum.
- **Premise correction:** the `$10` was a production ticket/UI minimum, not a core constant. Core had always enforced the documented `$1` absolute floor. `$3` is now the production floor; dev remains `$1`/`$2`.

## 2. Exact Files Updated for `$3`

**Core/config:**
- `src/config.ts` — `MIN_PRODUCTION_WAGER_USDC_E6 = 3_000_000n`; `PRODUCTION_USDC_PRESETS_E6 = [3_000_000n, 5_000_000n, 10_000_000n]`; comments updated. Decoys unchanged (`MAX_SEED_USDC_E6=10M`, `MIN_WAGER_LAMPORTS=0.01 SOL`, dev caps).
- `src/wallet/manager.ts` — `assertWagerSpendCaps` production-only `$3` USDC and SOL USD-equivalent floors; exact `$3` accepted; dev `$1` floor/`$2` cap and user `max_tx_usdc_e6` unchanged.
- `src/bots/assetConvert.ts` — shared config constants; removed duplicate `$10` floor/SOL targets; `minWagerFloorUsdcE6(false)=3M`, `(true)=1M`; shared `validateWagerFloor`.
- `src/core/canonical.ts` — comments only (`$3/$5/$10`); logic already constant-driven.
- `src/core/pmamm.ts` — audited; no production wager path bypasses `assertWagerSpendCaps`; no change.
- Relayer/anti-drain — audited; no `$10` wager minimum exists there; no change.

**Bots:**
- `src/bots/telegram.ts` — SOL `$10`→`$3` string, `/help` `(min $3)`, `setMyCommands` `"Place a wager (min $3)"`, USDC floor via shared validator.
- `src/bots/discord.ts` — SOL `$10`→`$3` string, slash description `(min $3)`, `/help` `(min $3)`, shared validator.
- Quick-bet presets derive `$3/$5/$10` from the shared config; Jupiter `/predict` `$5/$10` presets untouched.

**Scripts/tests:**
- `scripts/verify-phase4.ts` — verifier expectations updated for `[3M,5M,10M]`.
- `tests/phase4.launch.test.ts`, `tests/phase3_5.regression.test.ts`, `tests/phase2.card.test.ts`, `tests/phase1.canonical.test.ts` — updated ladder/floor/preset expectations.
- `tests/jupPredict.test.ts` — `$3/$4.99` reject, `$5` accept; `JUP_PREDICT_MIN_ORDER_USDC_E6=5_000_000n`.
- `tests/jupPredict.bots.test.ts` — static-audit re-pin for the intentional canonical comment change; protected-file hash guard remains.
- `tests/phase2.telegram.test.ts`, `tests/phase3.discord.test.ts` — `(min $3)` help/slash/setMyCommands assertions.
- New `tests/phase12.minWager.test.ts` — production `$2.99` reject/`$3`/`$5` accept, SOL USD-equivalent, dev `$2` cap coexistence, user cap, Jupiter `$5` boundary.
- Docs: `phase_12_stage_a_report.md`, `phase_12_stage_b_report.md`, `phase_12_stage_c_report.md`, this report; memory entry.

**Prohibited/untouched:** `src/db/schema.ts`, `package.json`, `bun.lock`, `src/core/jupPredict.ts`, `src/workers/pythResolver.ts`, `src/core/autoClaim.ts`, `.env`, Railway.

## 3. Boundary Behavior Verified

- Production (`DEV_SAFETY_CAPS=false`): USDC `2_999_999n` rejected, `3_000_000n` and `5_000_000n` accepted.
- Production SOL: USD-equivalent below `$3` rejected, exactly `$3` and above accepted; 0.01 SOL absolute floor unchanged.
- Dev (`DEV_SAFETY_CAPS=true`): `$3` is rejected by the unchanged `$2` cap (not the production floor); `$1` passes; `$2.01` rejects; `MAX_WAGER_USDC_E6` remains `2_000_000n`.
- User `max_tx_usdc_e6` ceiling remains enforced.
- Rejection occurs before transaction build/send; tests assert zero sends.
- Jupiter `/predict`: `$3.00` and `$4.99` rejected, `$5.00` accepted; `jupPredict.ts` hash unchanged.
- Stale `"min $10"`/`"at least $10"` grep over `src/`/`scripts/` → **no matches**. Remaining `$10` references are legitimate: `MAX_SEED` $10 seed cap, beta `$10–$100` disclosure (D2), Co-Host/dev caps, and Jupiter `$5/$10` presets.

## 4. Verification Commands & Observed Outputs

All commands run from `/home/xion/wagenn` by the independent `test-worker` (Bun 1.4.5):

| Command | Exit | Observed output |
|---|---:|---|
| `bun run typecheck` | 0 | No diagnostics. |
| `bun test` (full, no filter) | 0 | **897 pass, 0 fail**, 5,118 expect() calls, **32 files**, **2.45s**. |
| Focused 8-file `$3`/preset/bot/Jupiter suite | 0 | **319 pass, 0 fail**, 1,673 expect() calls, 8 files, 1.14s. |
| Phase 11 regression | 0 | **68 pass, 0 fail**, 250 expect() calls. |
| Prohibited hashes/diffs | 0 | All six match Stage A; `pmamm.ts`/`predictUi.ts` no diff; `canonical.ts` comments-only; no new deps. |
| Stale `$10` grep | 1 (no matches) | No PREDICT `min $10`/`at least $10` remains. |

## 5. Sub-Agent Skill Execution Audit Table

| Worker / skill | Mechanism | Result |
|---|---|---|
| arch-worker — `rabbit_hole_protocol`, `repository_investigator`, `implementation_blueprinter`, `scope_and_requirements_architect` | `skill` tool | SUCCESS; no SKILL_DRIFT |
| build-worker — `rabbit_hole_protocol`, `vertical_slice_builder`, `secure_implementation_engineer` | `skill` tool | SUCCESS |
| build-worker — `unit_test_engineer`, `scope_and_requirements_architect` | `skill` tool denied twice; canonical disk fallback | SUCCESS via fallback; **SKILL_DRIFT** |
| test-worker — `rabbit_hole_protocol`, `quality_gate_engineer`, `outcome_verification_engineer`, `reconciliation_engineer`, `code_review_engineer`, `adversarial_test_engineer`, `security_validation_engineer` | `skill` tool | SUCCESS; no SKILL_DRIFT |
| orchestrator — `rabbit_hole_protocol`, `build_memory_keeper` | `skill` tool | SUCCESS |

## 6. Residual Notes / Next Gate Prerequisites

1. **Live `$3` wager (`NOT VERIFIED`, authorization):** no mainnet transaction/live bot was run; verification is local/static/fake-seam. A controlled production smoke can confirm `$3` USDC and SOL-equivalent wagers.
2. **`DEV_SAFETY_CAPS` remains `$2`:** `$3` is intentionally production-only; dev-mode `$3` rejection is by the cap, not the minimum. Do not relax it.
3. **Confirm-time SOL refloor** at `telegram.ts:2116` remains `1n` in production — pre-existing, not a bypass; `$3` is enforced before send by `validateWagerFloor` and `assertWagerSpendCaps`.
4. **Beta disclosure** remains `$10–$100` by explicit decision; not a minimum.
5. **No push/deploy/mainnet/bot:** Phase 11 + Phase 12 changes remain uncommitted; HEAD `64a7f39`.

## 7. Final Verdict

**Overall Phase 12 status: `PASS` (bounded to local/static/fake-seam verification).** PREDICT production minimum and SOL USD-equivalent are `$3.00` across config, core spend caps, bots, presets, help, and slash/command descriptions; Jupiter `/predict` remains strictly `$5.00`; `DEV_SAFETY_CAPS` and user caps are unchanged. Typecheck, 897/897 tests, boundary probes, stale-string audit, and prohibited-file integrity are independently verified. No push, deploy, bot start, or mainnet spend was performed.
