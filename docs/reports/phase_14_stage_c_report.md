# Phase 14 Stage C — Independent Verification & Test Report

**Project:** Wagenn (`/home/xion/wagenn`)
**Date:** 2026-12-07
**Phase/Stage:** 14 / C — independent test & verification (test-worker)
**Baseline HEAD:** `608f5c5d82583f35a9f6988331010e9da56abd7960c0469193930c9705e0aebf`
**Toolchain:** Bun `1.4.5` (a7733435c), TypeScript `5.9.3`
**Verifier:** test-worker (independent of the Stage B implementer). No source/test edits were made; this is the only file written.

---

## 1. Scope & Gate Status

**Objective verified:** any user (including multiple users in the same/mirrored group) can tap `[ 💧 Co-Host ]`, seed USDC through a private ephemeral card (presets + custom amount), cards display `Co-hosts: N`, and every co-host is reliably persisted and settled post-resolution via Phase 13's `claimLpResiduals → claimWinnings` (no post-resolution `withdrawLiquidity`).

**Gate criteria (all required):**
1. `bun run typecheck` clean.
2. Full `bun test` 100% pass, zero regressions (Phase 9–13 included).
3. Five prohibited-file hashes unchanged; no schema/package/dep/mainnet/railway/bot changes.
4. Ledger reliability, card/UI, ephemeral UX, and multi-LP settlement reviewed and grounded.
5. Test integrity (no skips/`as any`/`@ts-ignore`/live network).

### `STAGE_C_GATE: FAIL`

**Reason:** the full suite is **not** 100% green. `bun test` reports **996 pass / 2 fail (998 tests, 43 files, 5620 expect())**, exit 1. Both failures are pre-existing static-audit guards in `tests/jupPredict.bots.test.ts` that Phase 14 broke but did not re-pin:
- `prohibited files are byte-identical to the Stage A baseline (sha256)` — `src/core/pmamm.ts` is now `c35f17f7…`, pinned value is the Phase 13 `6dc2afd5…`.
- `prohibited files have no working-tree diff vs HEAD` — `src/workers/cardBroadcaster.ts` now shows a working-tree diff (Phase 14 added `cohostCount`).

This is a **guard-maintenance defect**, not a functional defect in the Phase 14 feature code (typecheck clean; all 47 new Phase 14 tests and all Phase 9–13 regression suites pass). It is nevertheless a hard failure of the "100% pass, zero regressions" gate and must be repaired before the orchestrator can accept. Exact fix in §6.

**Reconciliation anchor:** the Phase 13 build-memory entry records `951 pass / 0 fail / 38 files` at the end of Phase 13. Phase 14 adds exactly 47 tests (951 + 47 = 998) and flips **2** pre-existing static-audit assertions to red. This independently confirms the two failures are **introduced by Phase 14**, not pre-existing.

---

## 2. Task Breakdown & Exact Files Verified

**Artifact inspected:** the live, uncommitted working tree at HEAD `608f5c5` (no commit/stash between Stage B and this verification). Reports Stage A/B read first; the implementer's claims were not trusted.

**Phase 14 source files reviewed (diff + full context):**
| File | `git diff --stat` | Verified behaviours |
|---|---|---|
| `src/core/pmamm.ts` | +432/−? | `persistLiquidityContribution` (`FOR UPDATE` market+LP rows, bounded 3-attempt transient retry, monotonic per-call marker, ambiguous-commit verify), `countActiveCohosts`, `ledgerPersisted`/`LEDGER_WRITE_FAILED` mapping, secret-free structured log, syndication dirty-mark. |
| `src/index.ts` | rewritten region | `createLiquidityDepositor` returns `ledgerPersisted`; `cohostCount` forwarded into `renderTargetCard` model; relayer scrub in `finally`. |
| `src/workers/cardBroadcaster.ts` | +7/−0 | Batched LP query extended to `count(distinct user_id) filter (where withdrawn=false)::int`; `BroadcastTarget.cohostCount`; no N+1. |
| `src/bots/cardRenderer.ts` | +51/−? | `MarketCardModel.cohostCount`; `Co-hosts: N` (TG `<b>N</b>`, Discord `**N**`, default 0); persistent `[ 💧 Co-Host ]` on all non-terminal; terminal hidden. |
| `src/bots/telegram.ts` | +608/−? | `c:<CODE>` ephemeral panel; `x:chp`/`x:chc`/`x:ped`; presets filtered `$2–$10`/cap/balance; custom `pendingCohostAmount` DM state consumed before `handleImportText`; receiver-bound Dismiss; full pre-flight. |
| `src/bots/discord.ts` | +578/−? | ephemeral panel; `d:cohost:p/c/d`; native `ModalBuilder` custom amount; modal submit; full pre-flight; custom ids ≤100. |

**Multi-LP settlement reviewed:** `src/core/autoClaim.ts` (`defaultListLpParticipants`, `withdrawUserMarketLiquidity`/`executeLpWithdraw`, `autoClaimResolvedMarket`, `inFlightLp`). Note: `autoClaim.ts` hash still equals the Phase 13 pinned `c6e7e4b7…` → unchanged by Phase 14.

**Tests inspected:** five `tests/phase14.*` files plus four updated legacy files (`phase2.card`, `phase2.telegram`, `phase3.discord`, `phase3_5.regression`) and the failing `tests/jupPredict.bots.test.ts`.

**Prohibited/unchanged confirmed:** `src/db/schema.ts`, `package.json`, `bun.lock`, `src/core/jupPredict.ts`, `src/workers/pythResolver.ts`, `.env`, Railway config, `scripts/*`.

---

## 3. Grounded Findings / Decisions / Closed Defects

| ID | Severity | Finding | Evidence | Disposition |
|---|---|---|---|---|
| C-1 | **High (gate-blocking)** | Full suite not 100%: 2 static-audit guards fail because Phase 14 changed `src/core/pmamm.ts` and `src/workers/cardBroadcaster.ts` without re-pinning/extending `tests/jupPredict.bots.test.ts`. | full `bun test` exit 1; isolated `-t "prohibited files"` → 2 fail; actual pmamm `c35f17f7…` vs pinned `6dc2afd5…`; `git diff --name-only HEAD -- src/workers/cardBroadcaster.ts` → non-empty. | **OPEN — fix owned by implementer** (test-only re-pin; see §6). |
| C-2 | Low | `count(distinct user_id) filter (where …)::int` SQL is only exercised through a fake DB; not run against a real Postgres. Cast-after-FILTER is plausibly valid but unverified in this environment. | source inspection `cardBroadcaster.ts`; no live DB available. | NOT VERIFIED (coverage gap). |
| C-3 | Low | Row-lock/concurrency and `defaultListLpParticipants`'s real `selectDistinct` query are statically correct but **not behaviorally tested**: ledger test's fake `for("update")` is a no-op; multi-LP test injects `listLpParticipants` directly. | `phase14.cohostLedger.test.ts:148-193`; `phase14.multiLpSettlement.test.ts:169-174`. | ACCEPTED coverage gap (recommend a Postgres-backed integration test in a later gate). |
| C-4 | Low | Marker-based idempotency relies on `Date.now()` ms equality; across a process restart/multi-instance a new deposit landing in the same ms as a persisted `updatedAt` for the same `(market,user)` would be silently skipped (under-count). Stage A deferred "exactly-once across restart". | `pmamm.ts:518-524,630-635`. | DEFERRED (pre-existing Stage A decision); note under-count failure mode in addition to double-count. |
| C-5 | Low | No DB-level UNIQUE on `(market_pda,user_id)`; "one logical row" depends on the `markets FOR UPDATE` lock. If the market row is absent (no lock), concurrent first deposits for the same user could duplicate. | `schema.ts` non-unique index; `pmamm.ts:609-626`. | Accepted (market row normally exists); residual only. |

**Closed / passing (independently grounded):**
- **Ledger reliability (F14-2/F14-3/F14-4):** `persistLiquidityContribution` locks market+LP rows `FOR UPDATE`, retries transient codes (`40001/40P01/55P03/…`), reuses one marker to no-op an ambiguous commit, and re-reads to verify after failure. `executeDepositLiquidity` maps failure to `{executed:true, ledgerPersisted:false, reason:"LEDGER_WRITE_FAILED"}` with a secret-free `LIQUIDITY_LEDGER_WRITE_FAILED` log and never throws. Tests assert the **failure** path (attempts, no retry on non-transient, loud meta keys `{amountUsdcE6,marketPda,signature,userId}`, no `"secret"` substring), not just success.
- **Pass-through:** `index.ts` `createLiquidityDepositor` returns the depositor result verbatim; TG (`telegram.ts:2467`) and Discord (`discord.ts:3573`) show "ledger reconciliation pending — contact support" on `ledgerPersisted === false`.
- **`Co-hosts: N`:** TG `└ Co-hosts: <b>N</b>` and Discord `└ Co-hosts: **N**`, clamped ≥0, default 0; rendered regardless of terminal state.
- **Persistent `[ 💧 Co-Host ]`:** shown on `FUNDING`/`THIN`/`LIVE` even with `cohostCount>0` on both `buildCardButtons` and `buildDiscordCardButtons`; hidden on `LOCKED`/`RESOLVED`/`REFUNDED`. Stale `c:<CODE>` callbacks fail closed (TG panel refuses terminal; Discord `handleCohostButton` refuses terminal after ephemeral defer).
- **Broadcaster:** one batched aggregate computes distinct active count (`cardBroadcaster.ts` diff), mapped per market with no per-row query; `index.ts:193` forwards `cohostCount`.
- **Ephemeral TG:** `c:<CODE>` → private ephemeral panel (presets `$2/$5/$10`, custom, Dismiss); presets filtered by `$2–$10`/user cap/live balance; custom amount armed in a distinct `pendingCohostAmount` state cleared-from-import (`clearImportPrompt`) and consumed before `handleImportText` (`telegram.ts:5625-5628`); non-numeric stays in the amount prompt; `x:ped` receiver-bound (other user rejected). Pre-flight rejects before any deposit/DB write.
- **Ephemeral Discord:** modal shown **before** any defer (`d:cohost:c` → `showModal`, 0 defer calls); modal submit defers ephemeral then deposits; Dismiss collapses; all custom ids ≤100; pre-flight rejects spend nothing.
- **Multi-LP settlement:** `defaultListLpParticipants` uses `selectDistinct` over `lp_positions` (withdrawn=false, key material present); `autoClaimResolvedMarket` runs per-user LP loop in isolated try/catch; `executeLpWithdraw` uses only `claimLpResiduals` + `claimWinnings`, zero-shares/checkpoint-equal → pure read (0 decrypt/send), USDC-delta receipt; `inFlightLp` coalesces auto+manual; **no `withdrawLiquidity`/`CloseAccount`**. Tests assert 3 co-hosts settle, one throw isolates, zero residual pure read, retry, and `withdrawLiquidity` trap count 0.

---

## 4. Exact Verification Commands & Observed Outputs

All run in `/home/xion/wagenn` with Bun 1.4.5. No live/bot/mainnet/railway actions.

| Command | Observed output |
|---|---|
| `git rev-parse HEAD` | `608f5c5d82583f35a9f6988331010e9da56abd7960c0469193930c9705e0aebf` |
| `bun run typecheck` | `tsc --noEmit`, **exit 0**, no diagnostics. |
| `bun test` (FULL, no filter) | **996 pass / 2 fail**, 5620 `expect()` calls, **998 tests across 43 files**, ~2.89s, **exit 1**. Failures both in `tests/jupPredict.bots.test.ts` (see below). |
| `bun test tests/phase14.cohostLedger.test.ts tests/phase14.cohostCard.test.ts tests/phase14.cohostEphemeral.telegram.test.ts tests/phase14.cohostEphemeral.discord.test.ts tests/phase14.multiLpSettlement.test.ts` | **47 pass / 0 fail**, 205 `expect()`, 5 files, 921ms, exit 0. |
| Phase 9–13 focused regression (13 files: `phase9.*`, `phase10.*`, `phase11.*`, `phase12.*`, `phase13.*`) | **124 pass / 0 fail**, 622 `expect()`, 13 files, 1.83s, exit 0. |
| `bun test tests/jupPredict.bots.test.ts -t "prohibited files"` | **0 pass / 2 fail**, 28 filtered out, exit 1. |
| `sha256sum src/db/schema.ts package.json bun.lock src/core/jupPredict.ts src/workers/pythResolver.ts` | All five match Stage A baselines (below). |
| `git diff --name-only HEAD -- src/workers/cardBroadcaster.ts` | `src/workers/cardBroadcaster.ts` |
| `git status --porcelain` / `git diff --stat` | 16 modified + 5 new `tests/phase14.*` untracked; no `.env`/`scripts/`/railway/schema/package/lock changes. |

**Failing assertions (verbatim):**
```
(fail) static audits > prohibited files are byte-identical to the Stage A baseline (sha256)
  expected 6dc2afd5af5afee39bc6d1fd7183da1506712bf2ca71fbe015a62b1cb5621eb1 (src/core/pmamm.ts)
  actual   c35f17f73a96f581e1edf3abfa5f06f91f7889f3330efd4380a207abdacc8b7d
(fail) static audits > prohibited files have no working-tree diff vs HEAD
  Expected: ""  Received: "src/workers/cardBroadcaster.ts"
```

**Prohibited-file hashes (all unchanged — re-confirmed at verification time):**
```
908ff7a497e98a77a837405dd1ae8388ab2328e937940306b146a9738fe5c11b  src/db/schema.ts
1765e3131180564658a834eddb7fe49de7496de25c627300598bc0888a7c9f59  package.json
349552a1969942778d2f3d9a3025dd1537a79c6d626d22dfe68ee462953e8e52  bun.lock
d45012971240e024737602ea26211490da03614e52524fa90e72bd8c09b3fe77  src/core/jupPredict.ts
f6ae630e08c7dd77808d4065cc1ae673647d06075dfa8da4bb331e060b9c24a3  src/workers/pythResolver.ts
```
`src/core/pmamm.ts` (`c35f17f7…`) and `src/workers/cardBroadcaster.ts` are **authorized Phase 14 edits**, not prohibited files; the failure is solely that the Phase 13 static-audit guard does not yet reflect the Phase 14 authorization.

**Test integrity sweep:**
- `grep -nE "\.skip|\.only|\.todo|as any|@ts-ignore|@ts-expect-error|eslint-disable|@ts-nocheck" tests/phase14.*.test.ts` → **NONE**.
- `grep -rnE "\.(only|skip)\(" tests/` → **NONE** globally (no test silently filtered).
- "mainnet" occurrences in phase14 tests are inert env fixtures (`HELIUS_RPC_URL … test-key`); no `fetch(` and no live network/tx.

---

## 5. Sub-Agent Skill Execution Audit Table

| Skill | Mechanism | Result |
|---|---|---|
| `rabbit_hole_protocol` | `skill` tool, exact ID | **SUCCESS** |
| `quality_gate_engineer` | `skill` tool, exact ID | **SUCCESS** |
| `outcome_verification_engineer` | `skill` tool, exact ID | **SUCCESS** |
| `reconciliation_engineer` | `skill` tool, exact ID | **SUCCESS** |
| `code_review_engineer` | `skill` tool, exact ID | **SUCCESS** |
| `adversarial_test_engineer` | `skill` tool, exact ID | **SUCCESS** |
| `security_validation_engineer` | `skill` tool, exact ID | **SUCCESS** |
| `end_to_end_test_engineer` | `skill` tool, exact ID | **SUCCESS** |

All eight loaded through the OpenCode `skill` tool with exact IDs on first attempt; **no denial, no disk fallback, no SKILL_DRIFT**.

---

## 6. Residual Notes / Next Gate Prerequisites

**Blocking fix required before re-verification (implementer-owned, test-only):**
1. `tests/jupPredict.bots.test.ts` — re-pin `PROTECTED_FILE_HASHES["src/core/pmamm.ts"]` to the Phase 14 authorized content `c35f17f73a96f581e1edf3abfa5f06f91f7889f3330efd4380a207abdacc8b7d` (mirrors how Phase 13 re-pinned it), **or** move `pmamm.ts` out of the byte-lock if it is now a Phase-14-authorizable file.
2. `tests/jupPredict.bots.test.ts` — add `src/workers/cardBroadcaster.ts` to `UNCOMMITTED_AUTHORIZED` (exclude from the diff-vs-HEAD gate) and, preferably, pin its Phase 14 hash `04c1bdb330ac9daba306354f3cd143d61aec8e6949d9ad91cf18b3a5dab1a1f8` in the hash test, so it remains guarded rather than merely unlisted.
3. Re-run `bun test` and confirm **998 pass / 0 fail / 43 files**, then this Stage C gate can be re-evaluated.

**Non-blocking residuals / coverage gaps:**
- C-2: `count(distinct …) filter (…)::int` and the ledger `FOR UPDATE` path are not exercised against a real Postgres; recommend a DB-backed integration test.
- C-3: `defaultListLpParticipants` multi-user query is injected (not executed) in the multi-LP test; 2nd/3rd distinct co-host discovery is proven statically, not behaviourally.
- C-4: marker idempotency across restart/multi-instance can under-count in a same-ms collision; still DEFERRED per Stage A. Exactly-once across restart remains unproven.
- C-5: no DB UNIQUE `(market_pda,user_id)`; correctness depends on the market-row lock.
- Live delivery/mainnet/telegram-discord ephemeral runtime are **NOT VERIFIED** (out of scope, unauthorized).

**Flags:** `SCHEMA_TOUCHED=NO` · `PACKAGE_JSON_TOUCHED=NO` · `JUP_PREDICT_TOUCHED=NO` · `PYTH_RESOLVER_TOUCHED=NO` · `MAINNET_BROADCAST=NO` · `BOTS_STARTED=NO` · `WITHDRAW_LIQUIDITY_POST_RESOLUTION_USED=NO` · `RAILWAY_TOUCHED=NO` · `GIT_PUSH=NO`.

**Final status (Revision 1):** `STAGE_C_GATE: FAIL` (sole blocker C-1: two Phase 13 static-audit assertions broken by Phase 14's authorized `pmamm.ts`/`cardBroadcaster.ts` edits and not re-pinned; all functional Phase 14 evidence is green and bounded to offline/fake-seam tier). Overall task acceptance remains the orchestrator's authority.

> The FAIL above is **historical and preserved**. Revision 2 below re-verifies the fixed tree after the build-worker guard repair.

---

# Revision 2 — post-guard re-verification (2026-12-07)

**Trigger:** build-worker reported repairing the C-1 static-audit guard. Re-verified independently against the actual working tree; the narrative was not trusted.

**Tree state:** HEAD `608f5c5d82583f35a9f6988331010e9da56abd7960c0469193930c9705e0aebf`. Only intended difference vs Revision 1 is `tests/jupPredict.bots.test.ts` (41→55 changed lines); `src/core/pmamm.ts` and `src/workers/cardBroadcaster.ts` hashes are byte-identical to Revision 1 (`c35f17f7…`, `04c1bdb3…`) → **no source changes this cycle**.

## R2.1 Gates (actual fixed tree, Bun 1.4.5)
| Command | Observed output |
|---|---|
| `bun run typecheck` | `tsc --noEmit`, **exit 0**, no diagnostics. |
| `bun test` (FULL, no filter) | **998 pass / 0 fail**, 5620 `expect()`, **43 files**, ~2.37s, **exit 0**. |
| `bun test tests/jupPredict.bots.test.ts tests/phase14.cohostLedger.test.ts tests/phase14.cohostCard.test.ts tests/phase14.cohostEphemeral.telegram.test.ts tests/phase14.cohostEphemeral.discord.test.ts tests/phase14.multiLpSettlement.test.ts` | **77 pass / 0 fail**, 323 `expect()`, 6 files, 1070ms, exit 0. (Includes the two previously failing static audits — now green.) |

Full-suite delta vs Revision 1: **996→998 pass, 2→0 fail**, same 43 files / 5620 expect(). The two previously red `static audits` are green; all 47 Phase 14 tests and Phase 9–13 regressions still pass.

## R2.2 Guard closure evidence (`tests/jupPredict.bots.test.ts`)
- `PROTECTED_FILE_HASHES["src/core/pmamm.ts"]` = `c35f17f73a96f581e1edf3abfa5f06f91f7889f3330efd4380a207abdacc8b7d` → **matches actual**.
- `PROTECTED_FILE_HASHES["src/workers/cardBroadcaster.ts"]` = `04c1bdb330ac9daba306354f3cd143d61aec8e6949d9ad91cf18b3a5dab1a1f8` → **matches actual**; also added to `UNCOMMITTED_AUTHORIZED`.
- Explicit `"src/workers/cardBroadcaster.ts"` argument removed from the diff-vs-HEAD spawn (line removed in diff).
- `expect(Object.keys(PROTECTED_FILE_HASHES)).toHaveLength(9)` present (line 1304) — 5 prohibited + `pmamm`, `cardBroadcaster`, `autoClaim`, `canonical`.
- `DIFF_VS_HEAD_TARGETS` = all 9 keys minus `{canonical, pmamm, autoClaim, cardBroadcaster}` = exactly the **five prohibited files** (`schema.ts`, `package.json`, `bun.lock`, `pythResolver.ts`, `jupPredict.ts`), so the five remain in **both** hash and diff gates.
- No assertion removed/weakened: the hash test still computes real sha256 and asserts `offenders === []`; the diff test still asserts exit 0 + empty stdout. Only the length constant (7→9) and the authorized-set membership were updated (necessary, mirrors the Phase 13 re-pin pattern).

**Five prohibited hashes re-confirmed (unchanged):** schema.ts `908ff7a4…`, package.json `1765e313…`, bun.lock `349552a1…`, jupPredict.ts `d4501297…`, pythResolver.ts `f6ae630e…`. No `.env`/Railway/`scripts/`/schema/package/lock changes in `git status`.

## R2.3 Substantive Phase 14 spot re-check
Source is byte-identical to the Revision 1 tree, where these were already verified; re-confirmed by the 47 green Phase 14 tests:
- Ledger reliability (`FOR UPDATE`, transient retry, ambiguous-commit verify, `LEDGER_WRITE_FAILED` + loud secret-free log, never throws) — unchanged `pmamm.ts` hash; failure-path tests green.
- `Co-hosts: N` (TG/Discord, default 0) and persistent `[ 💧 Co-Host ]` on non-terminal, hidden terminal — green.
- Ephemeral presets/custom/Dismiss + import isolation (numeric before `handleImportText`, mutual exclusion, receiver-bound `x:ped`) and pre-flight zero-send/zero-DB — green.
- Multi-LP settlement (`claimLpResiduals → claimWinnings`, per-user isolation, zero-residual pure read, `c:<CODE>:LP` retry, `withdrawLiquidity` trap count 0) — green.
- Test integrity: `grep -nE "\.skip|\.only|\.todo|as any|@ts-ignore|@ts-expect-error|eslint-disable|@ts-nocheck"` over `tests/jupPredict.bots.test.ts` + `tests/phase14.*` → **NONE**; global `grep -rnE "\.(only|skip)\(" tests/` → **NONE**; no live network/tx.

## R2.4 Findings disposition
| ID | Status after R2 |
|---|---|
| C-1 (full-suite static-audit regression) | **CLOSED** — both assertions green on the fixed tree; full suite 998/0. |
| C-2 (real-Postgres SQL/`FOR UPDATE` not exercised) | Unchanged residual (coverage gap). |
| C-3 (multi-LP participant query injected, not executed) | Unchanged residual. |
| C-4 (marker idempotency same-ms under-count across restart) | DEFERRED (Stage A). |
| C-5 (no DB UNIQUE on `(market_pda,user_id)`) | Accepted residual. |
| Live delivery / mainnet / bot runtime | NOT VERIFIED (out of scope, unauthorized). |

## R2.5 Skill telemetry (this turn)
All eight loaded via the `skill` tool on first attempt, exact IDs: `rabbit_hole_protocol`, `quality_gate_engineer`, `outcome_verification_engineer`, `reconciliation_engineer`, `code_review_engineer`, `adversarial_test_engineer`, `security_validation_engineer`, `end_to_end_test_engineer`. No denial, no canonical-disk fallback, **no SKILL_DRIFT**.

## R2.6 Flags
`SCHEMA_TOUCHED=NO` · `PACKAGE_JSON_TOUCHED=NO` · `JUP_PREDICT_TOUCHED=NO` · `PYTH_RESOLVER_TOUCHED=NO` · `MAINNET_BROADCAST=NO` · `BOTS_STARTED=NO` · `WITHDRAW_LIQUIDITY_POST_RESOLUTION_USED=NO` · `RAILWAY_TOUCHED=NO` · `GIT_PUSH=NO`.

## R2.7 Final Stage C gate (Revision 2)
**`STAGE_C_GATE: PASS`** — typecheck clean; full suite **998 pass / 0 fail / 43 files / 5620 expect()**, exit 0; the C-1 guard defect is closed (prohibited files remain double-gated, authorized Phase 14 files re-pinned); ledger/card/ephemeral/multi-LP review and test-integrity checks pass; no prohibited-file/schema/package/mainnet/railway/bot actions. Bounded to offline/fake-seam evidence tier; live delivery/mainnet remain NOT VERIFIED. **Overall task acceptance is the orchestrator's authority — this worker does not declare overall task PASS.**
