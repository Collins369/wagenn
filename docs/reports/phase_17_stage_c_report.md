# Phase 17 Stage C — Independent Verification Report (`/predict` single-ack fix)

**Project:** `/home/xion/wagenn`
**Date:** 2026-12-08
**Phase:** 17 — Stage C (independent verification)
**Worker:** `test-worker`
**Baseline:** `main` at `828bfcf`; the two Stage B files modified in the working tree
**Nature:** Read-only independent verification. No source/test edits, no reverts, no commit/push/deploy, no bot/chain/DB/network operations. The worker wrote no files; this report is the orchestrator's artifact.

---

## 1. Scope & Gate Status

**Verified claim:** Every in-scope Telegram `/predict` callback path answers `answerCallbackQuery` exactly once, with acks placed after cheap rejections and before slow Jupiter calls; post-ack failures are delivered via private DM rather than a rejected second answer; group-policy/private-browse/cancel branches and helper semantics are unchanged.

**Gate summary**

| Gate | Result | Evidence |
|---|---|---|
| Exact change set | **PASS** | Only `src/bots/telegram.ts` + `tests/jupPredict.bots.test.ts` modified; no staged changes; only Stage A/B reports untracked; no prohibited file changes |
| Source semantics | **PASS** | All premature router acks removed; `replyPredictError(alreadyAnswered)` never calls `showAlert`; ack placements after preflight; ticket guard `sent != null && non-private`; helpers untouched; group/browse/cancel byte-identical |
| Ack ownership | **PASS** | Per-path table confirms exactly 1 user-visible ack for malformed/expired/ticket/buy/sell/claim success and failure paths |
| Test integrity | **PASS** | 11 additive discriminator tests; no `.skip/.only/as any/@ts-ignore`; no existing assertion weakened; clock initial value preserved; fake does not dedupe answers |
| Typecheck | **PASS** | exit 0, clean |
| Full suite | **PASS** | **1039 pass / 0 fail / 5870 expect / 45 files**, exit 0 |
| Focused regression | **PASS** | **72 pass / 0 fail / 305 expect / 3 files**, exit 0 |
| Regression delta | **PASS** | 1039 − 11 = 1028 baseline; 45 files; no skips |
| Live-operation audit | **PASS** | Offline fakes only; no network/DB/tx calls |

### `STAGE_C_GATE: PASS` (independent recommendation: PASS, bounded to offline/unit evidence)

---

## 2. Task Breakdown & Exact Files Verified

**Worker-modified files: none.**

**Verified change set:**
```
 src/bots/telegram.ts          |  28 ++--
 tests/jupPredict.bots.test.ts | 332 +++++++++++++++++++++++++++++++++++++++++-
 2 files changed, 350 insertions(+), 10 deletions(-)
```

**Verified final state:**
```
 M src/bots/telegram.ts
 M tests/jupPredict.bots.test.ts
?? docs/reports/phase_17_stage_a_report.md
?? docs/reports/phase_17_stage_b_report.md
```

---

## 3. Grounded Findings / Decisions / Closed Defects

### Ack-ownership verification (independently traced)

| Path | Single ack site | Count |
|---|---|---|
| malformed `j:` (`!parsed`) | `showAlert` “action no longer available” | 1 |
| expired token (`!probe`) | `showAlert` “quote expired” | 1 |
| ticket — consume null | `showAlert` “selection expired” | 1 |
| ticket — no wallet / getMarket throw / guard fail | `showAlert` / `replyPredictError` (default) | 1 |
| ticket — success private | `sendEphemeral` internal ack; group guard false | 1 |
| ticket — success group (defensive) | `answerQuiet` only when `sent != null` | 1 |
| ticket — group send failure | `sendEphemeral` → `showAlert`; guard false | 1 |
| buy — token null / no wallet / preflight reject | `showAlert` | 1 |
| buy — preflight ok → success | `"Submitting…"`; success reply has no ack | 1 |
| buy — preflight ok → error | `"Submitting…"` + `sendDm` (alreadyAnswered) | 1 |
| sell/claim — token/kalshi/position/wallet/preflight rejects | `showAlert` | 1 |
| sell/claim — preflight ok → success | `"Selling…"/"Claiming…"`; success reply no ack | 1 |
| sell/claim — preflight ok → error | ack + `sendDm` | 1 |

No double-ack or un-acked **reachable in-scope** path found.

### Findings
- **F17-C1 (CLOSED):** early router acks removed for malformed/expired/ticket/buy/sell/claim; single-ack ownership now lives with the executing path.
- **F17-C2 (CLOSED):** post-ack errors use `replyPredictError(..., {alreadyAnswered:true})` → `sendDm`; no second `showAlert`.
- **F17-C3 (CLOSED):** 11 new tests are genuine discriminators; pre-fix yields 2 acks (and 0 DM for post-ack errors).
- **F17-C4 (DEFERRED, Low):** `if (!deps.prediction) return` would leave 0 acks, but is statically unreachable under the current `predictEnabled`/token-issuance wiring; previously masked by the router early-ack.
- **F17-C5 (DEFERRED, Low):** group ticket-success guard is statically sound but not directly test-covered (trade actions are diverted in groups); no behavioral regression.
- **F17-C6 (DEFERRED, out of scope):** browse (`event`/`market`) error paths, non-`j:` undecodable callbacks, and wager confirm flow retain same-class double-acks; unchanged by this fix.
- **F17-C7 (UNVERIFIED, external):** real Telegram rejection semantics not measured live; evidence tier is unit/component with fakes.

No blocking findings.

---

## 4. Exact Verification Commands & Observed Outputs

Environment: Bun `1.4.5 (a7733435c)`, linux x64, `/home/xion/wagenn`.

### 4.1 Typecheck
```
$ bun run typecheck
$ tsc --noEmit
(no output)  exit 0
```

### 4.2 Full suite (no filter)
```
$ bun test
 1039 pass
 0 fail
 5870 expect() calls
Ran 1039 tests across 45 files.
exit 0
```
Baseline 1028; delta **+11 tests** exactly the new single-ack block. No skip/todo.

### 4.3 Focused regression
```
$ bun test tests/jupPredict.bots.test.ts tests/jupPredict.tokens.test.ts tests/phase11.predictEphemeral.test.ts
 72 pass
 0 fail
 305 expect() calls
Ran 72 tests across 3 files.
exit 0
```

### 4.4 Orchestrator corroboration (before Stage C)
```
$ bun run typecheck                          → exit 0
$ bun test tests/jupPredict.bots.test.ts     → 50 pass / 0 fail / 224 expect
$ git diff --stat                           → 2 files, +350 / −10
```

### 4.5 Offline audit
No `fetch`/HTTP/RPC/DB/transaction/bot-network calls in changed source/test additions; tests use fake DB, fake Sol connection, and fake prediction port.

---

## 5. Sub-Agent Skill Execution Audit Table

| Skill | Required? | Loading mechanism (actual) | Result | Drift |
|---|---|---|---|---|
| `rabbit_hole_protocol` | Yes | OpenCode `skill` tool, exact ID | Loaded & applied | None |
| `quality_gate_engineer` | Yes | OpenCode `skill` tool, exact ID | Loaded & applied | None |
| `outcome_verification_engineer` | Yes | OpenCode `skill` tool, exact ID | Loaded & applied | None |
| `code_review_engineer` | Yes | OpenCode `skill` tool, exact ID | Loaded & applied | None |

All four loaded via the `skill` tool; no denials, no disk fallback, no fabricated tool claims, no SKILL_DRIFT.

---

## 6. Residual Notes / Next Gate Prerequisites

- Final acceptance is the orchestrator's authority; this report supplies a bounded PASS recommendation.
- Deferred same-class paths (F17-C4..C6) are unchanged and explicitly out of this task's scope.
- Live Telegram behavior remains unverified; optional authorized canary would be the only higher-tier evidence.
- No commit/push/deploy/live operation was performed or authorized.
