# Phase 10 Stage C — Independent Verification (Testing & Reconciliation)

**Project:** wagenn (`/home/xion/wagenn`)
**Date:** 2026-12-07
**Phase:** 10
**Stage:** C — independent verification of Stage B implementation
**Verifier:** test-worker (independent of the implementer; did not edit source/tests)
**Baseline:** HEAD `9fff8e9dfefd2cf9019890030f3f91733997b24f35519f59a6efcf2f8ecab36c`
**Inputs read:** `docs/reports/phase_10_stage_a_report.md`, `docs/reports/phase_10_stage_b_report.md`, full working-tree diff, full new `tests/phase10.socialCreate.test.ts`, and the affected `src/core`, `src/bots`, `src/index.ts` code.

> This report is verification evidence only. It does **not** declare overall task acceptance (orchestrator authority under `rabbit_hole_protocol`). It records only observed evidence; the implementer's narrative was treated as a claim to be checked, not as proof.

---

## 1. Scope & Gate Status

**Objective verified:** Phase 10 as specified in Stage A:
1. Fix the live `/predict` silent-group behavior + missing command-menu registration.
2. Add natural PRICE_PYTH `/create` grammar + end-to-end SOCIAL `/create`, preserving the legacy 5-token PRICE_PYTH form and the canonical `> now+300` expiry invariant.

**Acceptance criteria used for the matrix:**
- `bun run typecheck` clean.
- Full `bun test` 100 % pass, no regressions.
- Seven protected files byte-identical to Stage A baseline; `src/core/canonical.ts` empty diff; `schema.ts`/`package.json`/`bun.lock` untouched; no new deps; no `.env`/Railway/scripts/mainnet changes.
- `/predict` root-cause fix observable for private + group + ephemeral fallback + DM-failure; boot registration; `setMyCommands` 400 fallback; flag-off; composition wiring.
- Parser/SOCIAL grammar boundary behavior and dispatcher routing (independently probed).
- Test integrity (no hidden weakening that conceals the root cause; no `.skip/.only`/`as any`/`@ts-ignore`/lint-disable; no live calls).

### Gate status: **PARTIAL**

All executable and static gates are green and the Phase 10 feature behavior is independently confirmed. **Why not PASS:** the Stage B changes to `tests/jupPredict.bots.test.ts` weakened the automated protection for `src/workers/pythResolver.ts` (and, transitively, `src/core/autoClaim.ts` is not covered by any diff/hash guard), and the Stage B report justifies this with a “six-file SHA-256 guard” that **does not exist in the test tree**. The actual prohibited files are byte-identical to baseline (verified), so no unauthorized change slipped through this phase, but the task's explicit rule (“PASS only if … test integrity all pass”) is not satisfied. See Findings F3/F5 and the fix list in §6.

| Gate | Result |
|---|---|
| `bun run typecheck` | **PASS** (exit 0, no diagnostics) |
| Full `bun test` (no filter) | **PASS** (854 pass / 0 fail, 29/29 files, exit 0) |
| Focused Phase 10 tests | **PASS** (65 pass / 0 fail, 3 files) |
| Baseline hash / prohibited-file audit | **PASS** (7/7 hashes match; canonical diff empty; no extra paths) |
| `/predict` root-cause review | **PASS** (code + tests + independent source read) |
| `/create` parser/SOCIAL review | **PASS** (code + tests + independent adversarial probe) |
| Test integrity | **PARTIAL** (F3/F5: weakened resolver guard + false “six-file SHA-256” claim; F4: static-only composition test) |
| Live Telegram/Discord / mainnet / Railway | **NOT RUN** (prohibited by scope) |

---

## 2. Task Breakdown & Exact Files Verified

**Working tree at verification (`git status --porcelain`):**
```
 M src/bots/authorityOps.ts
 M src/bots/discord.ts
 M src/bots/telegram.ts
 M src/core/pythCreateSpec.ts
 M src/index.ts
 M tests/jupPredict.bots.test.ts
 M tests/phase2.telegram.test.ts
 M tests/phase3.discord.test.ts
 M tests/pythCreatePersist.test.ts
 M tests/pythCreateSpec.test.ts
?? docs/reports/phase_10_stage_a_report.md
?? docs/reports/phase_10_stage_b_report.md
?? tests/phase10.socialCreate.test.ts
```
`git diff --stat`: 10 files changed, 1849 insertions(+), 161 deletions(-). No files outside the expected set changed (`git status` filtered against the allowed set → NONE).

**Files inspected in full/context for this review:**
- `src/core/pythCreateSpec.ts` (parser, classifier, `truncateUtf8`, usage/error strings, legacy path).
- `src/bots/authorityOps.ts` (dispatcher, `createSocialMarketFromSpec`, existing PRICE path, `resolveSocialMarket`, syndication helper).
- `src/bots/telegram.ts` (`/predict` delivery, `registerCommands`/`start`, `setMyCommands` fallback, SOCIAL success/help).
- `src/bots/discord.ts` (SOCIAL success/usage, slash description, `includePredict` alignment/logging consumers).
- `src/index.ts` (`prediction` composition to both factories, `void telegram.start()`, `includePredict`).
- `src/core/canonical.ts` (read; unchanged), `src/db/schema.ts` (column contract check), `src/workers/pythResolver.ts` (`PRICE_PYTH` filter check).
- Tests: `tests/phase10.socialCreate.test.ts` (full), `tests/pythCreateSpec.test.ts`, `tests/jupPredict.bots.test.ts`, `tests/pythCreatePersist.test.ts`, `tests/phase2.telegram.test.ts`, `tests/phase3.discord.test.ts` (diffs).
- Independent probe: `/tmp/opencode/p10_probe.ts` (read-only, outside the repo).

---

## 3. Grounded Findings / Decisions / Closed Defects

### F1 — `/predict` root cause and fix — **CLOSED (PROVEN)**
Exact Stage A root cause confirmed by reading the final tree:
- Pre-fix semantics (baseline at HEAD) diverted non-private `/predict` to a DM and returned; `sendDm` swallowed delivery errors → zero in-chat output, zero error log. **Final tree** (`src/bots/telegram.ts` `handlePredictCommand`, ~L2487–2549) now: renders the result first, then for `private` chat replies in-chat; for group/supergroup it (a) attempts an ephemeral reply when the update carries `ephemeral_message_id`, else (b) posts a **zero-leak generic public hint** (`"Prediction browsing is in a private chat with me: /predict"`) **and** DMs the rendered result. Ephemeral and DM send failures log redacted warnings (`sendPredictRenderedEphemeral`, `sendPredictDm`) and never drop the group hint. Errors are caught by `sendPredictCommandError` (logs `telegram: prediction failed` with typed code; private→reply, group→hint+DM). No silent `catch`.
- **Registration:** `registerCommands`/`start` are exposed on the handle (`TelegramBotHandle`), `commandsRegistered=true` is set **only after** `setMyCommands` succeeds, an in-flight promise dedupes concurrent calls, failure leaves it retryable; success logs `info`, ephemeral-unsupported retry logs `warn`, both-fail logs `error`. On any rejection it retries once with `standardCommands` (identical minus `is_ephemeral`). Registration is invoked at boot for **both** modes via `void telegram.start()` (`src/index.ts:866–870`), and `bot.init` still calls it (idempotent). `start()` performs **only** `withPredictTimeout(registerCommands(), 10_000)` — it does **not** start polling. Polling is started separately and only under `config.tgMode === "polling"` (`src/index.ts:1279–1285`); webhook mode uses `webhookCallback` (`:1200–1212`) and never calls `telegram.bot.start()`. **No accidental polling in webhook mode.**
- **Menu:** `setMyCommands` includes `predict` only when `predictEnabled`.
- **Flag off:** `handlePredictCommand` replies the disabled text and returns before any parse; nothing falls into import parsing.
- **No secret in logs:** `describeTelegramError` → `sanitizeDescription` strips URLs and 20+ char base64-ish runs; logged fields are `update_id/name/error_code/method/description`. No token.

### F2 — `/create` natural PRICE_PYTH + SOCIAL + dispatcher — **CLOSED (PROVEN)**
Verified in code and by independent probe (`/tmp/opencode/p10_probe.ts`, 36/36 checks, all PASS):
- Legacy 5-token byte-compat: `PRICE_PYTH XRP ABOVE 0.50 2026-12-07` → expiry `2026-12-07T23:59:59Z`, question `Will XRP/USD be above $0.5 by 2026-12-07 23:59 UTC?`.
- Natural `in 15m` → `now+900`, question `… by YYYY-MM-DD HH:MM UTC?`; case-insensitive, optional `$`/`_`; `in 6m` accepted, `in 30d` accepted (`now+2592000` is ≤ horizon), `in 5m`/`in 4m` rejected with **exact** `Duration "…" is too short: minimum is 6m (expiry must be more than 5 minutes in the future).`, `in 31d` → `INVALID_EXPIRY`.
- `by <HH:MM> UTC` (today if future else tomorrow), `by <Day> <HH:MM> UTC` (next upcoming; passed-today rolls +7d), `by <YYYY-MM-DD> <HH:MM> UTC` (exact minute seconds; explicit past rejected). `nowSecs` injected end-to-end.
- SOCIAL: quote-led only (straight/single/curly), question verbatim, 1–200 code points (200 emoji accepted, 201 rejected), control/line-break rejected, duration-only, 6m–30d. Unquoted social-like → `SOCIAL_QUOTE_REQUIRED` hint.
- Classifier zero-ambiguity: quote-led→SOCIAL; `PRICE_PYTH`/`$ticker above|below`→PRICE_PYTH; ends-with-duration→INVALID_SOCIAL_LIKE; else INVALID. A quoted question ending in a duration stays SOCIAL (no collision) — probed.
- `CREATE_USAGE_TEXT` contains natural PRICE + legacy + SOCIAL examples; used by both bots.
- Dispatcher `createMarketFromSpec` routes exactly per classifier (unquoted social → hint; garbage → usage; SOCIAL → `createSocialMarketFromSpec`; PRICE → `createPythMarketFromSpec`).
- SOCIAL persistence: `createMarketWithAuthority` with `name=truncateUtf8(question,32)`, `initialPriceBps=5000`; persists **only** when `sent===true && signature`; simulation → `SIMULATED` with **zero writes**; `markets` row has `marketType:"SOCIAL"`, full question, `canonicalHash:null`, null Pyth/price/strike, expiry, resolver/creator metadata, `status:"FUNDING"`, `0n` target/pool; `onConflictDoNothing({target: markets.marketPda})`; empty `returning` → FAILED; insert throw → FAILED (“created on-chain but could not be recorded”). Syndication upsert sets `isDirty:true` with ORIGIN/MIRROR (`upsertPythSyndication`).
- Compatibility: `resolveSocialMarket` unchanged and resolves a persisted SOCIAL row + fires Phase 9 `onResolved`; `pythResolver` still filters `eq(markets.marketType,"PRICE_PYTH")`; PRICE canonical dedup path untouched.
- `src/core/canonical.ts` hash unchanged and diff empty; `>now+300` invariant preserved (5m remains rejected).

### F3 — **MEDIUM: `pythResolver.ts` test protection was weakened** (test integrity)
- **Observation (PROVEN):** The old static test “pythResolver diff is the additive Phase 9 hook only” asserted `git diff --numstat HEAD -- src/workers/pythResolver.ts` had `added>0, removed==0`. At the committed baseline that diff is **empty** (`git diff --numstat HEAD -- src/workers/pythResolver.ts` → empty; `added=Number("")=0`), so the old test would **fail** at HEAD. Replacing it was necessary.
- **Concern:** The replacement (`tests/jupPredict.bots.test.ts:1188–1198`) only asserts the source text contains `"Phase 9"` and `"onMarketResolved"`. It no longer detects arbitrary modification of `pythResolver.ts` (e.g. deleting the `PRICE_PYTH` filter or the loop body) as long as those two substrings remain. The “prohibited files are untouched vs HEAD” test (`:1145–1165`) covers only `src/db/schema.ts`, `package.json`, `bun.lock`, `src/core/pmamm.ts`, `src/workers/cardBroadcaster.ts`; **it does not include `pythResolver.ts` or `autoClaim.ts`.** The Phase-7 source guard (`:1167–1186`) covers `pythFeeds.ts` + `canonical.ts`.
- **Impact:** Future unauthorized edits to `pythResolver.ts`/`autoClaim.ts` would not be caught by the suite. Not a present defect (both files are byte-identical to baseline this phase). Does not conceal the `/predict` root cause.
- **Disposition:** Not a functional Phase 10 blocker; flagged for correction before final sign-off (see §6). Severity by impact/probability: Medium (money-sensitive file loses automated tamper detection).

### F4 — **LOW: composition/wiring test is static-only**
- The “src/index.ts composition” test (`tests/jupPredict.bots.test.ts:1188` region → `describe("src/index.ts composition…")`) reads `src/index.ts` as text and asserts `"prediction,"` appears between the `createTelegramBot(config` … `authorityOps:` slice and between `createDiscordBot(` … `claimWinnings: (request)` slice. It does **not** instantiate the factories at runtime or assert a shared `prediction` object reaches both.
- **Independent mitigation:** I verified the real wiring by reading `src/index.ts`: `prediction` built at `:634` from `config.JUP_PREDICT_ENABLED`, passed to `createTelegramBot` at `:655` and to `createDiscordBot` at `:1101`; Discord registration uses `includePredict: prediction !== undefined` (`:1181`). The wiring is correct; the test is a textual proxy, not a runtime composition test.

### F5 — **MEDIUM: Stage B report asserts a nonexistent “six-file SHA-256 guard”**
- Stage B §E.2/§7 claims “the six-file SHA-256 guard still protects `pythResolver.ts`” and a “six-file SHA-256 check.” **No such automated test exists.** Searches for baseline hex constants / `createHash` over protected files / file-hash assertions in `tests/` found none; the only executable guards are the `git diff --name-only HEAD` checks in F3. Reconciliation of report-vs-tree: **mismatch.** The seven baseline hashes in this Stage C report were computed manually via `sha256sum` (see §4), which is not an automated guard.

### F6 — Test additions/edits otherwise legitimate (**CLOSED**)
- `tests/pythCreatePersist.test.ts`: `NOW` moved from `1_700_000_000` (2023) to real `Math.floor(Date.now()/1000)` so the fake feed `publish_time` and the injected parser clock agree (the parser now honors `nowSecs`). Only 2 hunks: this change + a new natural-PRICE persistence/dedup test with `FIXED_NOW`; existing assertions unchanged. Non-flaky (dates are `futureDate(2)`; within horizon).
- `tests/jupPredict.bots.test.ts` “Phase 7 sources/tests are preserved” → now guards `pythFeeds.ts` + `canonical.ts` (authorized removal of `pythCreateSpec.ts`, which Phase 10 owns; `canonical.ts` newly protected). Legitimate.
- `tests/pythCreateSpec.test.ts`, `tests/phase2.telegram.test.ts`, `tests/phase3.discord.test.ts`: **pure additions** (no deletions/loosened assertions). Verified.
- No `.skip`, `.only`, `as any`, `@ts-ignore`, `@ts-nocheck`, `eslint-disable`, or `ts-expect-error` in any modified/new test or source file. The only `as never` is the pre-existing experimental `ephemeral_message_parameters` cast pattern already used elsewhere in the file.

---

## 4. Exact Verification Commands & Observed Outputs

Environment: `bun 1.4.5`, Linux, no network calls, no bot start, no transactions.

### 4.1 Typecheck
```
$ bun run typecheck
$ tsc --noEmit
TYPECHECK_EXIT=0        # no diagnostics
```

### 4.2 Focused Phase 10 tests
```
$ bun test tests/pythCreateSpec.test.ts tests/phase10.socialCreate.test.ts tests/jupPredict.bots.test.ts
 65 pass
 0 fail
 295 expect() calls
Ran 65 tests across 3 files. [758.00ms]
FOCUSED_EXIT=0
```

### 4.3 Full suite (no filter)
```
$ bun test
 854 pass
 0 fail
 4917 expect() calls
Ran 854 tests across 29 files. [4.40s]
FULL_EXIT=0
```
`ls tests/*.test.ts | wc -l` → `29` (the run executed every on-disk test file; no filter, no skipped-test line).

### 4.4 Baseline / prohibited-file hashes (`sha256sum`)
```
908ff7a497e98a77a837405dd1ae8388ab2328e937940306b146a9738fe5c11b  src/db/schema.ts
1765e3131180564658a834eddb7fe49de7496de25c627300598bc0888a7c9f59  package.json
349552a1969942778d2f3d9a3025dd1537a79c6d626d22dfe68ee462953e8e52  bun.lock
fe29340457097844fc133097f37d1d96c113291c33885708387fcc973cdfd083  src/core/pmamm.ts
f6ae630e08c7dd77808d4065cc1ae673647d06075dfa8da4bb331e060b9c24a3  src/workers/pythResolver.ts
787d71549ee218840d7f72361e331c1c6da317fa55aea94abe44863e6ee0679d  src/core/autoClaim.ts
b814f2868a97795d8db0b7f5e51147333f9e5c8fb92b825fb4bdbb13a59aaeb7  src/core/canonical.ts
```
All seven match Stage A baselines (canonical `b814f…` matches Stage B §5). `git diff -- src/core/canonical.ts` → empty. `git status --porcelain` for the six protected files + `.env` → empty.

### 4.5 Prohibited-path audit
- `git ls-files .env` → empty (untracked/gitignored; not read by me).
- `git status --porcelain` filtered against the allowed file set → **NONE** (no `scripts/`, `.env`, Railway, mainnet, or other changes).
- `package.json`/`bun.lock` hash unchanged ⇒ **no new dependencies**.
- `git diff --numstat HEAD -- src/workers/pythResolver.ts` → empty (confirms F3 baseline-stale reasoning).

### 4.6 Independent adversarial parser/classifier probe
`/tmp/opencode/p10_probe.ts` (imports the real module via absolute path; no repo edits, no network):
```
PROBE_RESULT: ALL_PASS      # 36/36 checks; PROBE_EXIT=0
```
Covered: legacy byte-compat, natural `in`/`by` forms, 5m/4m exact error, 6m/30d accepted, 31d rejected, past-date rejection, exact-minute seconds, weekday rollover, case/`$`/`_`, SOCIAL 200/201-code-point boundary, control-char/close-quote/unquoted errors, curly quotes, classifier non-collision, `truncateUtf8` byte boundary.

---

## 5. Sub-Agent Skill Execution Audit Table

| Skill | Loading mechanism | Result |
|---|---|---|
| `rabbit_hole_protocol` | OpenCode `skill` tool, exact ID | **SUCCESS** |
| `quality_gate_engineer` | OpenCode `skill` tool, exact ID | **SUCCESS** |
| `outcome_verification_engineer` | OpenCode `skill` tool, exact ID | **SUCCESS** |
| `reconciliation_engineer` | OpenCode `skill` tool, exact ID | **SUCCESS** |
| `code_review_engineer` | OpenCode `skill` tool, exact ID | **SUCCESS** |
| `adversarial_test_engineer` | OpenCode `skill` tool, exact ID | **SUCCESS** |
| `end_to_end_test_engineer` | OpenCode `skill` tool, exact ID | **SUCCESS** |
| `security_validation_engineer` | OpenCode `skill` tool, exact ID | **SUCCESS** |

**Loaded via `skill` tool:** all 8. **Read from canonical disk after denial:** none. **Missing/skipped:** none. **SKILL_DRIFT:** none for Stage C.

---

## 6. Residual Notes / Next-Gate Prerequisites

**Fix list to move test-integrity from PARTIAL to PASS (small, test-only):**
1. **(F3)** Restore automated protection for `src/workers/pythResolver.ts` and `src/core/autoClaim.ts` — either add both to the “prohibited files are untouched vs HEAD” guard in `tests/jupPredict.bots.test.ts` (or a byte-hash guard), **or** replace the two-substring check with a stronger structural assertion (e.g. still contains the `PRICE_PYTH` filter + Phase 9 hook and is byte-equal to a known-good hash). Owner: build-worker; requires OpenCode approval for test edits.
2. **(F5)** Correct `docs/reports/phase_10_stage_b_report.md` §E.2/§7 to remove the nonexistent “six-file SHA-256 guard” claim (or create the guard it describes). Owner: build-worker/orchestrator.
3. **(F4, optional)** Add a runtime composition assertion (or accept the static test as a documented limitation). The real wiring is independently confirmed in source.

**Evidence gaps / limitations (disclosed, not failures):**
- **Live trigger not verified:** Telegram privacy mode / admin status / actual `getMyCommands` output are unobservable offline. The code causes are fixed and covered by offline tests; the live end-user path remains `NOT VERIFIED` (authorization-bound).
- **No single E2E** from a real bot update through the real dispatcher to a real Postgres: coverage is split (dispatcher tested directly; bot rendering tested with a mocked `authorityOps.createMarket`; bot↔dispatcher seam relies on static `src/index.ts` wiring verification). Appropriate for the `$0`/fake-only constraint.
- SOCIAL dedup is intentionally absent (`canonicalHash:null`); a future SOCIAL hash needs a schema change (prohibited here).
- 6-minute practical minimum is deliberate; canonical `>now+300` guard unchanged.

**Flags (Phase 10 Stage C):**
- `SCHEMA_TOUCHED`: **NO**
- `PACKAGE_JSON_TOUCHED`: **NO**
- `PMMAM_TOUCHED`: **NO**
- `PYTH_RESOLVER_TOUCHED`: **NO** (sha256 matches baseline; note F3/F5 that its *test guard* was weakened)
- `AUTOCLAIM_TOUCHED`: **NO**
- `CANONICAL_TOUCHED`: **NO**
- `MAINNET_BROADCAST`: **NO**
- `BOTS_STARTED`: **NO**
- `RAILWAY_TOUCHED`: **NO**
- `GIT_PUSH`: **NO**

---

## STAGE_C_GATE: **PARTIAL**

Rationale: every executable/static gate passes and the Phase 10 `/predict` fix and `/create` grammar/SOCIAL behavior are independently confirmed with direct evidence and a 36-check adversarial probe. The gate is withheld from PASS only because test-integrity protection for `pythResolver.ts`/`autoClaim.ts` was weakened and the Stage B report cites a “six-file SHA-256 guard” that does not exist (F3/F5, Medium), plus a static-only composition test (F4, Low). No critical/high-severity functional defect was found; the fix list in §6 is small and test/report-only. Overall task acceptance remains the orchestrator’s decision.

---

# Revision 2 — post-F3/F4/F5 re-verification

**Date:** 2026-12-07 (second verification pass)
**Trigger:** build-worker fix cycle (`docs/reports/phase_10_stage_b_report.md` → “Revision 2 — Stage C F3/F4/F5 fixes”), driven by the PARTIAL verdict above.
**Verifier stance:** independent re-run on the actual fixed tree; build-worker narrative treated as claims only. No source/test edits by the verifier; only this report was updated.
**Baseline:** HEAD `9fff8e9dfefd2cf9019890030f3f91733997b24f35519f59a6efcf2f8ecab36c` (unchanged).

> The prior PARTIAL evidence (sections 1–6 above) is preserved unchanged for audit. This revision supersedes the earlier verdict line only; everything above remains the historical first-pass record.

## R1. Working tree at re-verification
`git status --porcelain`:
```
 M src/bots/authorityOps.ts
 M src/bots/discord.ts
 M src/bots/telegram.ts
 M src/core/pythCreateSpec.ts
 M src/index.ts
 M tests/jupPredict.bots.test.ts
 M tests/phase2.telegram.test.ts
 M tests/phase3.discord.test.ts
 M tests/pythCreatePersist.test.ts
 M tests/pythCreateSpec.test.ts
?? docs/reports/phase_10_stage_a_report.md
?? docs/reports/phase_10_stage_b_report.md
?? docs/reports/phase_10_stage_c_report.md
?? src/bots/predictionWiring.ts
?? tests/phase10.socialCreate.test.ts
```
`git diff --stat`: 10 files changed, **1944 insertions(+), 170 deletions(-)** (was 1849/161; +95/-9 from the F4 wiring helper + F3/F4 test additions). New since pass 1: `src/bots/predictionWiring.ts` (untracked). No files outside the expected set changed (`git status` filtered against the allowed set → `NONE`).

## R2. Quality gates (exact, this run)
| Command | Observed |
|---|---|
| `bun run typecheck` | `$ tsc --noEmit` → **exit 0**, no diagnostics |
| `bun test` (FULL, no filter) | **856 pass / 0 fail / 4932 expect() / 29 files / 6.21s / exit 0** (29 = every on-disk `tests/*.test.ts`) |
| `bun test tests/jupPredict.bots.test.ts tests/pythCreateSpec.test.ts tests/phase10.socialCreate.test.ts` | **67 pass / 0 fail / 306 expect() / 3 files / 1.55s / exit 0** |
| `bun test tests/jupPredict.bots.test.ts -t "byte-identical"` | **pass** (SHA-256 guard) |
| `bun test tests/jupPredict.bots.test.ts -t "no working-tree diff"` | **1 pass** (git-diff guard) |
| `bun test tests/jupPredict.bots.test.ts -t "prediction wiring composition"` | **3 pass / 0 fail / 19 expect()** |

Zero failures; no skipped-test line. Matches the build-worker’s claimed focused count (67/306/3) exactly.

## R3. F3 — prohibited-file guard restored — **CLOSED (PROVEN)**
`tests/jupPredict.bots.test.ts` now has:
- **`PROTECTED_FILE_HASHES`** (7 entries) + `test("prohibited files are byte-identical to the Stage A baseline (sha256)")` using `new Bun.CryptoHasher("sha256").update(bytes).digest("hex")` and a hardcoded Stage A hash per file. Asserts `Object.keys(...).length === 7` and `offenders === []`.
- **`test("prohibited files have no working-tree diff vs HEAD")`** running `git diff --name-only HEAD -- <7 paths> src/workers/cardBroadcaster.ts` and asserting empty output.
- The old weak two-substring `pythResolver` check is **removed** (`grep` finds no such guard; only legitimate `onMarketResolved` behavior tests in `phase9`/`phase3` remain).

Coverage confirmed: `src/db/schema.ts`, `package.json`, `bun.lock`, `src/core/pmamm.ts`, `src/workers/pythResolver.ts`, `src/core/autoClaim.ts`, `src/core/canonical.ts` (seven), plus `cardBroadcaster.ts` in the git-diff guard. `src/core/pythCreateSpec.ts` is intentionally **excluded/allowed** (comment states Phase 10 owns it); `pythFeeds.ts` keeps its Phase-7 git-diff guard.

**Independent hashes (this run, `sha256sum`) — all 7 match Stage A baseline:**
```
908ff7a4…11b  src/db/schema.ts
1765e313…f59  package.json
349552a1…e52  bun.lock
fe293404…083  src/core/pmamm.ts
f6ae630e…4a3  src/workers/pythResolver.ts
787d7154…679  src/core/autoClaim.ts
b814f286…eb7  src/core/canonical.ts
9e5eb01a…45b  src/workers/cardBroadcaster.ts (no diff vs HEAD)
96b2ba8c…ac1e src/core/pythCreateSpec.ts (DIFFERS — allowed)
```
`git diff --name-only HEAD -- <8 protected paths>` → empty. `git diff -- src/core/canonical.ts` → 0 lines.

**Fail-on-modification mechanism (PROVEN, non-destructive):** `/tmp/opencode/guard_probe.ts` read `src/core/autoClaim.ts` into memory, hashed on-disk bytes (== baseline `787d715…`), then hashed the same bytes **plus one appended byte in memory only**. Result: tampered hash `885f2374…` ≠ baseline → the `actual !== expected` guard would **FAIL**; repo re-hash confirmed untouched. Because the guard is exact SHA-256 equality, any content byte change (committed or uncommitted) is detected; the complementary `git diff HEAD` guard catches working-tree edits. No source edit was performed.

## R4. F5 — report accuracy — **CLOSED with Low residual note**
`docs/reports/phase_10_stage_b_report.md` Revision 2 §F5 accurately states: “The guard now exists (seven files, SHA-256 content check). This section supersedes the earlier §E.2 / §7 wording: the protection is the **seven-file** SHA-256 content guard + working-tree `git diff` guard … not a nonexistent/unspecified check.” This matches the actual test tree I inspected.

**Residual (Low, documentation hygiene only):** the literal phrase **“six-file SHA-256 guard”** still appears verbatim in the *superseded* earlier text — §E.2 (line 79: “…the six-file SHA-256 guard still protects `pythResolver.ts`.”) and §7 item 4 (line 126: “…independently re-run the six-file SHA-256 check…”). Revision 2 explicitly and correctly supersedes both, and the substantive defect (a guard that did not exist) is resolved — a real seven-file SHA-256 guard now exists. Append-only supersession is the reconciliation-correct practice (editing historical narrative would erase audit trail). Optional one-line inline edit to §E.2/§7 would remove the last literal occurrence; it is documentation-only and does not change the guard or behavior.

## R5. F4 — runtime composition test — **CLOSED (PROVEN)**
- **Helper** `src/bots/predictionWiring.ts`: `buildPredictionWiring({enabled, prediction})` returns `{ prediction }` only when `enabled && prediction`, else `{}` (no key). Imports only `type JupPredictBotPort` from the existing local `../core/jupPredict` — **no new external dependency**, no side effects.
- **`src/index.ts`:** `const prediction = config.JUP_PREDICT_ENABLED ? createJupPredictService(...) : undefined` (L635) → `const predictionWiring = buildPredictionWiring({ enabled: config.JUP_PREDICT_ENABLED, prediction })` (L649) → `...predictionWiring` spread into **both** `createTelegramBot` (L661) and `createDiscordBot` (L1107); Discord `includePredict: prediction !== undefined` (L1187). **Production equivalence:** enabled → `{prediction: instance}` (identical to prior inline key); disabled → `{}` vs prior `prediction: undefined` — both yield `deps.prediction === undefined`, so no behavior change. `package.json`/`bun.lock` unchanged (sha256 match) ⇒ no new deps.
- **Runtime test** (`describe("prediction wiring composition (Phase 10)")`, 3 pass):
  - *enabled:* `buildPredictionWiring({enabled:true, prediction:service}).prediction === service`; Telegram factory `/predict` → shared `calls.trending === 1`; Discord `predict` → `calls.trending === 2` and both reply with the live result ⇒ the **same instance** is used by both factories (genuine shared-counter runtime proof).
  - *disabled:* `buildPredictionWiring({enabled:false, prediction:service})` → `wiring.prediction === undefined`, `"prediction" in wiring === false`; both factories render the disabled path and `calls.trending === 0` (service never invoked).
  - *static backstop:* asserts `src/index.ts` contains `buildPredictionWiring`, `enabled: config.JUP_PREDICT_ENABLED`, and `...predictionWiring` inside both factory call slices. Documented limitation: a full `start()` runtime test would bind DB/RPC/HTTP/Solana, so the index→helper edge is static while the helper→factory edge is real runtime. No server/bot/DB/RPC/network started.

## R6. Regression / integrity audit
- Parser/SOCIAL and `/predict` behavior still green: full suite 856/0 and focused 67/0 (includes `pythCreateSpec`, `phase10.socialCreate`, `jupPredict.bots`). Independent parser probe from pass 1 remains applicable (module unchanged this revision: `pythCreateSpec.ts` hash `96b2ba8c…`).
- **No new test weakening:** `grep` for `.skip(`/`.only(`/`test.skip`/`describe.skip`/`xit(`/`xdescribe(` in `tests/` → none; `as any`/`@ts-ignore`/`@ts-nocheck`/`eslint-disable`/`ts-expect-error` in changed/new test+src → none. No live network/transactions (the `mainnet` strings are only `MINIMAL_ENV` fixtures with `api_key=test-key`; `harness.start()` is the registration-only Telegram handle method).
- `.env` untracked/gitignored (not read); no `scripts/`, Railway, mainnet, bot-start, or push changes.

## R7. Findings ledger (this revision)
| ID | Finding | Severity | Disposition |
|---|---|---|---|
| F3 | Prohibited-file guard for `pythResolver.ts`/`autoClaim.ts` weakened; no SHA guard | Medium | **CLOSED** — seven-file SHA-256 guard + git-diff guard; fail-on-modification proven |
| F4 | Composition test static-only | Low | **CLOSED** — runtime shared-instance helper→factory test; index→helper edge static by documented necessity |
| F5 | Report cited nonexistent “six-file SHA-256 guard” | Medium | **CLOSED** — guard now exists; Revision 2 accurately describes seven-file SHA guard |
| R1 | Superseded “six-file” wording still literal in §E.2/§7 | Low | **DEFERRED (doc-only)** — explicitly superseded by Revision 2; optional inline edit recommended; no effect on guard/behavior |

## R8. Skill telemetry (re-verification turn)
All 8 required skills re-loaded via the OpenCode `skill` tool, exact IDs, **SUCCESS**: `rabbit_hole_protocol`, `quality_gate_engineer`, `outcome_verification_engineer`, `reconciliation_engineer`, `code_review_engineer`, `adversarial_test_engineer`, `end_to_end_test_engineer`, `security_validation_engineer`. No disk fallback, no denial, **SKILL_DRIFT: none**.

## R9. Flags (re-verification)
`SCHEMA_TOUCHED` NO · `PACKAGE_JSON_TOUCHED` NO · `PMMAM_TOUCHED` NO · `PYTH_RESOLVER_TOUCHED` NO · `AUTOCLAIM_TOUCHED` NO · `CANONICAL_TOUCHED` NO · `MAINNET_BROADCAST` NO · `BOTS_STARTED` NO · `RAILWAY_TOUCHED` NO · `GIT_PUSH` NO.

## STAGE_C_GATE (Revision 2): **PASS**

Rationale: on the actual fixed tree, `bun run typecheck` is clean, the full suite is 856 pass / 0 fail (29 files), the seven protected files are byte-identical to baseline with an empty `canonical.ts` diff, and F3/F4/F5 are independently verified: the prohibited-file guard is now a substantive SHA-256 + `git diff HEAD` guard (fail-on-modification proven non-destructively with no repo edit), the composition test is a real runtime shared-instance test (helper→both factories), and the Stage B Revision 2 accurately describes the seven-file guard with the sole Low residual being the superseded “six-file” phrasing still present in the historical §E.2/§7. No High/Critical finding remains; the lone residual is documentation-only and does not affect the guard or Phase 10 behavior. This supersedes the earlier PARTIAL verdict line above. Overall task acceptance remains the orchestrator’s authority.
