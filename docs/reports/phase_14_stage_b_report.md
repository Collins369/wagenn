# Phase 14 Stage B — Multi-Co-Host Implementation Report

**Project:** Wagenn (`/home/xion/wagenn`)
**Date:** 2026-12-07
**Phase:** 14
**Stage:** B — implementation + focused tests
**Baseline:** HEAD `608f5c5d82583f35a9f6988331010e9da56abd7960c0469193930c9705e0aebf`, uncommitted Phase 13 changes preserved.
**Canonical inputs:** `docs/reports/phase_14_stage_a_report.md` (approved spec), `docs/wagenn_blueprint.md`, Phase 13 code/tests.

> **Resume note:** This build was interrupted once by a provider "Insufficient Balance" error *after* the source slices and `tests/phase14.cohostLedger.test.ts` were written. On resume the tree was inspected (not reverted, not duplicated). Already present and verified complete: reliable `executeDepositLiquidity` persistence + `ledgerPersisted`, `Co-hosts: N` model/render/broadcaster, persistent `[ 💧 Co-Host ]`, Telegram ephemeral panel/custom DM/Dismiss, Discord ephemeral panel/modal/Dismiss, and the four updated legacy test files. Newly completed this run: `phase14.cohostCard`, `phase14.cohostEphemeral.telegram`, `phase14.cohostEphemeral.discord`, `phase14.multiLpSettlement` tests and this report. No completed work was rewritten.

---

## 1. Scope & Gate Status

**Objective:** any user (including multiple users in the same/mirrored groups) can tap `[ 💧 Co-Host ]`, seed USDC through a private ephemeral card (presets + custom amount), cards display `Co-hosts: N`, and every co-host is reliably persisted and settled post-resolution via Phase 13’s `claimLpResiduals → claimWinnings`.

**Hard constraints honoured:**
- No post-resolution `withdrawLiquidity` (Phase 13 settlement path untouched functionally).
- Reused `lp_positions`; **no schema change**.
- No changes to `src/db/schema.ts`, `package.json`, `bun.lock`, `src/core/jupPredict.ts`, `src/workers/pythResolver.ts`, `.env`, or Railway.
- No new dependencies; tests use fakes/injected seams only.
- No live Solana tx, bot start, `e2e:canary`, deploy, or push.

**Gate status:** **PASS (Stage B scope)** — implementation complete; `bun run typecheck` clean; 5 Phase 14 test files (47 tests) green; affected Phase 2/3/3.5/9/11/13 regression suites green. Full `bun test` intentionally deferred to the test-worker. Overall task acceptance remains the orchestrator’s.

---

## 2. Task Breakdown & Exact Files Changed

**Phase 14 source changes (6 files):**

| File | Change |
|---|---|
| `src/core/pmamm.ts` | Extracted `persistLiquidityContribution`: `FOR UPDATE` row lock, bounded transient retry (3 attempts), monotonic per-call marker to prevent double-count on ambiguous commit, post-failure re-read verification, and syndication dirty-marking in the same transaction. `executeDepositLiquidity` now maps failure to `{executed:true, signature, ledgerPersisted:false, reason:"LEDGER_WRITE_FAILED"}` + loud secret-free `LIQUIDITY_LEDGER_WRITE_FAILED` error (never throws). Added `countActiveCohosts`, `ledgerPersisted?`, and injectable `createClient`/`sendGuarded`/`logger` seams. |
| `src/index.ts` | `createLiquidityDepositor` passes `logger: consoleLogger`, returns `ledgerPersisted`; `renderTargetCard` forwards `cohostCount`. |
| `src/workers/cardBroadcaster.ts` | `BroadcastTarget.cohostCount`; batched LP aggregate extended with `count(distinct user_id) filter (where withdrawn = false)::int`. No N+1. |
| `src/bots/cardRenderer.ts` | `MarketCardModel.cohostCount`; Telegram `└ Co-hosts: <b>N</b>`, Discord `└ Co-hosts: **N**` (default 0); persistent `[ 💧 Co-Host ]` on every non-terminal status; terminal suppression retained. |
| `src/bots/telegram.ts` | Private ephemeral Co-Host panel (`c:<CODE>`), presets filtered by `$2–$10`/user cap/live USDC, `x:chp`/`x:chc` callbacks, DM custom-amount state (`pendingCohostAmount`, 5-min TTL, import-isolated), full pre-flight, `hydrateMarket`/`refreshMarketState`/dirty-mark/receipt, receiver-bound Dismiss via `x:ped`. |
| `src/bots/discord.ts` | Ephemeral panel, presets `d:cohost:p:`, native modal `d:modal:cohost:<CODE>`, Dismiss `d:cohost:d`, full pre-flight/deposit/receipt. |

**Legacy test updates (4 files):** `tests/phase2.card.test.ts`, `tests/phase2.telegram.test.ts`, `tests/phase3.discord.test.ts`, `tests/phase3_5.regression.test.ts` — re-expressed old single-name/hidden-button assertions as `Co-hosts: N` / persistent `[ 💧 Co-Host ]`; not weakened.

**New tests (5 files):** `tests/phase14.cohostLedger.test.ts`, `tests/phase14.cohostCard.test.ts`, `tests/phase14.cohostEphemeral.telegram.test.ts`, `tests/phase14.cohostEphemeral.discord.test.ts`, `tests/phase14.multiLpSettlement.test.ts`.

**Reports:** this file.

**Phase 13 files still shown modified in `git status`** (`config.ts`, `autoClaim.ts`, `authorityOps.ts`, `pythCreateSpec.ts`, `jupPredict.bots.test.ts`, build memory, Phase 13 tests/reports) are pre-existing uncommitted Phase 13 work preserved as-is; Phase 14 did not edit them.

---

## 3. Grounded Findings / Decisions / Closed Defects

| ID | Finding | Confidence | Resolution | Disposition |
|---|---|---|---|---|
| F14-1 | `lp_positions` represents multiple distinct users and repeated same-user deposits (non-unique `(market_pda,user_id)` index; existing accumulate path). | PROVEN (Stage A) | Reused table; no schema change. | CLOSED |
| F14-2 | `executeDepositLiquidity` silently swallowed the ledger write after on-chain success, hiding a contributor from count/settlement/portfolio. | PROVEN | `persistLiquidityContribution` with lock/retry/verify; typed `LEDGER_WRITE_FAILED`; loud secret-free error; bots show private reconciliation warning. | CLOSED |
| F14-3 | Same-user concurrent deposits could lose the accumulate. | STRONGLY_SUPPORTED | Market row `for("update")` serialises deposits; one logical row per `(market,user)`. | CLOSED |
| F14-4 | Ambiguous commit (committed but ack lost) could double-count on retry. | STRONGLY_SUPPORTED | Single monotonic marker reused across attempts; retry detects the marker and no-ops; post-failure re-read verifies. | CLOSED |
| F14-5 | Cards showed a single `Co-host: <name>` and hid the button after the first co-host. | PROVEN | `Co-hosts: N` + persistent `[ 💧 Co-Host ]` on non-terminal cards; batched distinct count. | CLOSED |
| F14-6 | Any user could not self-serve co-hosting with amount choice. | PROVEN | Ephemeral panels (TG/Discord) with filtered presets + custom amount and full pre-flight. | CLOSED |
| F14-7 | Custom numeric text could be mistaken for key material in the import prompt. | PROVEN risk | Dedicated `pendingCohostAmount` state checked before `handleImportText`; mutually exclusive with `pendingImport`; non-numeric stays in the amount prompt. | CLOSED |
| F14-8 | Multi-LP settlement for 2nd/3rd/Nth co-hosts needed non-regression proof. | PROVEN (no code change) | Phase 13 `defaultListLpParticipants` uses `selectDistinct`; per-user try/catch; zero-residual short-circuit; `claimLpResiduals → claimWinnings` only. Added 3-co-host tests. | CLOSED |
| — | Exactly-once ledger across process restart still requires an idempotency column/schema change (out of scope). | — | Not attempted; retry+verify+alert reduces silent loss. | DEFERRED (Stage A) |

---

## 4. Exact Verification Commands & Observed Outputs

All commands run in `/home/xion/wagenn`.

| Command | Observed output |
|---|---|
| `bun run typecheck` | exit 0 (`tsc --noEmit`, no diagnostics). |
| `bun test tests/phase14.cohostLedger.test.ts tests/phase14.cohostCard.test.ts tests/phase14.cohostEphemeral.telegram.test.ts tests/phase14.cohostEphemeral.discord.test.ts tests/phase14.multiLpSettlement.test.ts` | **47 pass, 0 fail**, 205 expect() calls, 5 files. |
| Combined focused regression (5 Phase 14 + `phase2.card`, `phase3_5.regression`, `phase3.discord`, `phase2.telegram`, `phase11.predictEphemeral`, `phase13.lpWithdrawBots`, `phase13.poolSeedCard`, `phase13.lpWithdrawCore`, `phase13.lpWithdrawAuto`) | **303 pass, 0 fail**, 1596 expect() calls, 14 files. |
| `bun test tests/phase3.broadcaster.test.ts tests/phase9.autoClaim.test.ts tests/phase9.claimBots.test.ts tests/phase13.poolSeedCreate.test.ts tests/phase13.poolSeedSpec.test.ts` | **79 pass, 0 fail**, 367 expect() calls, 5 files. |
| `grep -rn "\.skip\|\.only\|as any\|@ts-ignore\|@ts-expect-error" tests/phase14.*.test.ts` | No matches (clean). |
| `sha256sum src/db/schema.ts package.json bun.lock src/core/jupPredict.ts src/workers/pythResolver.ts` | All five match the prohibited baselines (below). |
| `git status --porcelain` / `git diff --stat` | See §6; no `.env`/Railway/lock/schema changes. |

**Prohibited-file hashes (unchanged):**
```
908ff7a497e98a77a837405dd1ae8388ab2328e937940306b146a9738fe5c11b  src/db/schema.ts
1765e3131180564658a834eddb7fe49de7496de25c627300598bc0888a7c9f59  package.json
349552a1969942778d2f3d9a3025dd1537a79c6d626d22dfe68ee462953e8e52  bun.lock
d45012971240e024737602ea26211490da03614e52524fa90e72bd8c09b3fe77  src/core/jupPredict.ts
f6ae630e08c7dd77808d4065cc1ae673647d06075dfa8da4bb331e060b9c24a3  src/workers/pythResolver.ts
```

**Behavioural evidence (offline, fakes/injected seams — labelled as unit/component-tier, not live):**
- Ledger: one row per `(market,user)`, repeat accumulation (2+3 = 5), 3 distinct users → count 3 (repeat doesn’t inflate), transient retry (`attempts 2`), non-transient no-retry (`attempts 1`), ambiguous-commit verified without double count, dirty-marking, `executeDepositLiquidity` success `ledgerPersisted:true` and failure `ledgerPersisted:false` + `LEDGER_WRITE_FAILED` + exact meta keys `{amountUsdcE6,marketPda,signature,userId}`, no throw.
- Card: `Co-hosts: 3` TG/Discord, default 0; button shown on FUNDING/THIN/LIVE with count > 0; hidden terminal; broadcaster `listDirty` maps `cohostCount` from one batched aggregate (3 selects total for 2 markets).
- Telegram: panel presets/custom/Dismiss; preset deposit receipt; numeric custom consumed before import (no provisioning); non-numeric retry never imports; import override; same-user Dismiss deletes, other-user rejected; `< $2`/`> $10`/cap/insufficient/terminal → 0 deposits / 0 updates.
- Discord: panel; preset receipt; modal shown before defer, submit defers ephemeral then deposits; non-numeric modal reject; Dismiss collapses; range/cap/balance/terminal rejects spend nothing; custom ids ≤ 100.
- Multi-LP: 3 co-hosts settle (3 guarded sends, 3 decrypts, each `claimLpResiduals`+`claimWinnings`, ids `lp:<pda>:user-X`, no withdraw/CloseAccount); one `loadUser` throw isolates (2 settled, 1 failed); zero-residual pure read (0 decrypt/send for skipped); failed co-host manual retry settles once via the `c:<CODE>:LP` path; `withdrawLiquidity` trap count 0.

---

## 5. Sub-Agent Skill Execution Audit

| Skill | Loading mechanism | Result |
|---|---|---|
| `rabbit_hole_protocol` | `skill` tool, exact ID | SUCCESS |
| `vertical_slice_builder` | `skill` tool, exact ID | SUCCESS |
| `concurrency_state_engineer` | `skill` tool, exact ID | SUCCESS |
| `secure_implementation_engineer` | `skill` tool, exact ID | SUCCESS |
| `unit_test_engineer` | `skill` tool denied twice; canonical disk fallback (`skills/tests/unit_test_engineer.md`) | SUCCESS via fallback; **SKILL_DRIFT** |

---

## 6. Residual Notes / Next Gate Prerequisites

1. **Full suite** (`bun test`) is owned by the test-worker and was intentionally not run here; focused suites only.
2. **Live verification** (real Telegram/Discord ephemeral delivery, mainnet deposit) is out of scope and unauthorized; all evidence is offline/unit-tier.
3. **Exactly-once ledger across restart** remains DEFERRED (would need an idempotency column; no schema change authorized).
4. **Idempotency of concurrent co-host taps:** the depositor idempotency key is per-tap (`cohost:<user>:<uuid>`), so two rapid distinct taps are two distinct deposits (intended). The DB lock prevents lost accumulation; it does not deduplicate separate user intents.
5. `git status` shows pre-existing Phase 13 modified files; they were preserved, not touched by Phase 14.
6. Next gate: Stage C independent test/review, then `docs/wagenn_build_memory.md` append at completion (not updated here per instruction).

---

## Revision 2 — Stage C stale-guard fix

**Trigger:** Phase 14 Stage C (`docs/reports/phase_14_stage_c_report.md`, C-1) reported `996/998` with two failures in the Phase-13-era static-audit guard `tests/jupPredict.bots.test.ts`. Root cause: the guard had not been updated for Phase 14’s **authorized** edits to `src/core/pmamm.ts` (ledger reliability + `countActiveCohosts`) and `src/workers/cardBroadcaster.ts` (`cohostCount`). This is guard maintenance, not a functional defect.

**Change scope:** test-only. **One file** edited — `tests/jupPredict.bots.test.ts`. No source files, schema/package/lock, or prohibited files were touched.

**Exact guard changes:**
1. **Re-pinned** `PROTECTED_FILE_HASHES["src/core/pmamm.ts"]` → Phase 14 content `c35f17f7…` (was Phase 13 `6dc2afd5…`).
2. **Added** `PROTECTED_FILE_HASHES["src/workers/cardBroadcaster.ts"]` → `04c1bdb3…` so it stays hash-locked rather than merely unlisted.
3. **Added** `src/workers/cardBroadcaster.ts` to `UNCOMMITTED_AUTHORIZED`, and **removed** the now-redundant explicit `"src/workers/cardBroadcaster.ts"` argument from the `git diff --name-only HEAD` target list — this is what excludes it from the diff-vs-HEAD gate.
4. Updated the hash-map length assertion `toHaveLength(8)` → `toHaveLength(9)` (schema, package, bun.lock, pmamm, cardBroadcaster, pythResolver, autoClaim, canonical, jupPredict).
5. Updated the guard’s explanatory comments to record the Phase 14 authorization (mirroring the Phase 13 precedent). No assertions were weakened or removed.

**Proof the five prohibited files remain protected:** `DIFF_VS_HEAD_TARGETS = Object.keys(PROTECTED_FILE_HASHES) − UNCOMMITTED_AUTHORIZED = {src/db/schema.ts, package.json, bun.lock, src/workers/pythResolver.ts, src/core/jupPredict.ts}` — exactly the five prohibited files, still covered by **both** the byte-identical hash test and the diff-vs-HEAD gate. Excluded-from-diff files remain byte-locked by the hash test.

**Exact validation (this cycle):**
| Command | Result |
|---|---|
| `bun run typecheck` | `tsc --noEmit`, **exit 0**. |
| `bun test tests/jupPredict.bots.test.ts tests/phase14.cohostLedger.test.ts tests/phase14.cohostCard.test.ts tests/phase14.cohostEphemeral.telegram.test.ts tests/phase14.cohostEphemeral.discord.test.ts tests/phase14.multiLpSettlement.test.ts` | **77 pass / 0 fail**, 323 `expect()`, 6 files (30 jupPredict.bots + 47 Phase 14). |
| `bun test tests/jupPredict.bots.test.ts -t "prohibited files"` | **2 pass / 0 fail** (28 filtered) — both previously-red guards now green. |
| `sha256sum` five prohibited files | Unchanged (identical to §4). |
| `git diff --name-only` | Only `tests/jupPredict.bots.test.ts` differs from the prior cycle; no source changes. |
| `git status --porcelain` / `git diff --stat` | 16 modified + untracked tests/reports; no `.env`/schema/package/lock/railway changes. |

Full `bun test` was **not** run here (test-worker owns re-verification); no skips/`as any`/`@ts-ignore`/live network were introduced.

**Skill telemetry:** `rabbit_hole_protocol` — `skill` tool, exact ID, SUCCESS. `unit_test_engineer` — `skill` tool denied twice; canonical disk fallback (`skills/tests/unit_test_engineer.md`), SUCCESS via fallback; **SKILL_DRIFT**.

**Revision flags:** `SCHEMA_TOUCHED=NO` · `PACKAGE_JSON_TOUCHED=NO` · `JUP_PREDICT_TOUCHED=NO` · `PYTH_RESOLVER_TOUCHED=NO` · `MAINNET_BROADCAST=NO` · `BOTS_STARTED=NO` · `WITHDRAW_LIQUIDITY_POST_RESOLUTION_USED=NO` · `RAILWAY_TOUCHED=NO` · `GIT_PUSH=NO`.

**Revision verdict:** guard defect C-1 **CLOSED** (test-only re-pin; prohibited files still double-guarded; focused + guard tests green). `FIX_CYCLE_1: READY_FOR_STAGE_C_RERUN`.
