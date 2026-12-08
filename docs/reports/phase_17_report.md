# Phase 17 — Consolidated Report: Telegram `/predict` Single-Ack Fix

**Project:** `/home/xion/wagenn`
**Date:** 2026-12-08
**Baseline:** `main` at `828bfcf` (Phase 16 merged), clean worktree
**Scope:** Tiny bug fix only. No new commands, UX redesign, schema/package changes, live bots/transactions/pushes.
**Stages:** A (arch, read-only) → B (build) → C (independent test).

---

## 1. Verdict and Scope

### Overall status: `PASS` (bounded to offline/static/unit evidence)

Every in-scope Telegram `/predict` callback path now answers `answerCallbackQuery` exactly once:

- Preflight/guard/expiry/malformed rejections own the **first and only** alert.
- Buy/sell/claim acknowledge their progress toast **only after** the cheap preflight passes and **before** slow Jupiter calls.
- Post-ack Jupiter/RPC errors are delivered through `sendDm` via `replyPredictError(..., {alreadyAnswered:true})`, never a second `showAlert`.
- Private ticket success is acknowledged once by `sendEphemeral`; the defensive group ack is conditioned on `sent != null`.

Group-policy, private browse, and cancel branches plus all delivery helpers are unchanged.

Live Telegram rejection semantics remain **NOT VERIFIED** (no live authorization); evidence tier is unit/component with fakes.

---

## 2. Acceptance Matrix

| Acceptance criterion | Evidence | Status |
|---|---|---|
| 0-SOL buy: exactly one `show_alert` with preflight message, never preceded by `"Submitting…"` | new test; exact ack count 1; no `Submitting…` | **PASS** |
| Funded buy + `prepareBuyOrder`/`submitOrder` `JupPredictError`: one `"Submitting…"` ack, error delivered via DM | two new tests; 1 ack; DM contains error; `answers` excludes error | **PASS** |
| 0-SOL sell/claim: exactly one `show_alert`, no `"Selling…"/"Claiming…"` | two new tests; exact count 1 | **PASS** |
| Funded sell/claim build error: one progress ack, error DM, no second answer | two new tests; exact count 1; DM contains error | **PASS** |
| Expired buy/ticket tokens: exactly one expiry alert | two new tests; exact count 1 | **PASS** |
| Ticket guard: exactly one cap alert, no ticket | new test; exact count 1 | **PASS** |
| Ticket success: exactly one quiet ack + Confirm/Cancel ticket | new test; exact count 1 | **PASS** |
| Malformed `j:` callback: one alert (not two acks) | source change + full suite | **PASS** (static/full-suite) |
| Group policy / browse / cancel unchanged | diff shows no hunks in those blocks | **PASS** |
| No helper semantics changed | diff only touches listed functions/branches | **PASS** |
| Typecheck | `bun run typecheck` exit 0 | **PASS** |
| Full suite | 1039 pass / 0 fail / 5870 expect / 45 files | **PASS** |
| No prohibited changes | exactly 2 files; no package/schema/lock/config | **PASS** |
| Real Telegram behavior | no live authorization | **NOT VERIFIED** |

---

## 3. Investigation

**Root cause (PROVEN):** each branch acknowledged the callback before validation (`answerQuiet` or `"Submitting…"`), while every rejection path called `showAlert` — itself `answerCallbackQuery`. Telegram permits one answer per query, so the second was rejected; `showAlert`'s catch downgraded it to a plain DM. The modal alert was lost/downgraded.

**Complete premature-ack inventory:** P1 `!parsed`, P2 token-probe expiry, P3 group browse, P4 private browse, P5 ticket success, P6 ticket rejections, P7 buy, P8 sell/claim. Fixes applied to P1, P2, P5–P8; P3/P4 and other same-class flows outside `/predict` recorded as DEFERRED.

**Important discovery:** the router's early token-probe (`probe == null`) is the real TTL-expiry path for every action; fixing only the per-action `consume == null` branches would not have fixed expired-token alerts.

**Behavioral correction:** the second answer is not literally erased; the alert is downgraded to a DM. The fix restores the intended single alert and adds explicit DM delivery for genuinely post-ack errors.

---

## 4. Changes

```
 src/bots/telegram.ts          |  28 ++--
 tests/jupPredict.bots.test.ts | 332 +++++++++++++++++++++++++++++++++++++++++-
 2 files changed, 350 insertions(+), 10 deletions(-)
```

- **`replyPredictError`**: optional `{alreadyAnswered}`; when true, `sendDm` only (no `showAlert`); default unchanged.
- **`handlePredictTicket`**: defensive group-success `answerQuiet` only when `sent != null && ctx.chat?.type !== "private"`.
- **`handlePredictBuy`**: `"Submitting…"` ack after `solPreflight.ok`, before slow calls; catch uses `alreadyAnswered`.
- **`handlePredictPositionAction`**: `"Selling…"/"Claiming…"` ack after `solPreflight.ok`, before build/submit; catch uses `alreadyAnswered`.
- **`handlePredictCallback`**: removed premature acks for `!parsed`, `!probe`, `ticket`, `buy`, `sell/claim`; all other branches unchanged.
- **Tests**: value import `JupPredictError`; injectable prepare/submit/close/claim errors; harness `setNow`; `telegramToTicketButton`/`answerCallsSince` helpers; 11 exact-count single-ack tests.

---

## 5. Validation

| Command | Actual outcome | Exit |
|---|---|---|
| `bun run typecheck` (orchestrator + Stage C) | clean, no diagnostics | 0 |
| `bun test tests/jupPredict.bots.test.ts` (orchestrator) | 50 pass / 0 fail / 224 expect | 0 |
| Focused 3-file regression (Stage C) | 72 pass / 0 fail / 305 expect | 0 |
| Full `bun test` (Stage C) | **1039 pass / 0 fail / 5870 expect / 45 files** | 0 |
| Build-worker full run | 1039 pass / 0 fail / 5870 expect / 45 files | 0 |
| Pre-fix relevance (worker) | 11 new tests fail with `Expected 1 / Received 2` against HEAD source; fixed source restored | 1 (expected) |
| `git diff --stat` | 2 files, +350 / −10 | — |

Baseline 1028; delta exactly +11 tests.

---

## 6. Outcome Proof

- **Evidence tier:** unit/component with in-process fake Telegram API + fake prediction service/DB/Sol connection. The fake records every `answerCallbackQuery` without deduplicating, so exact-count assertions discriminate single-ack ownership.
- **Proven behavior:** each in-scope rejection path produces exactly one alert; funded success paths produce one progress ack and no second ack; post-ack errors are DM-delivered; ticket success produces one quiet ack and a Confirm/Cancel ticket.
- **Not proven:** real Telegram acceptance/rejection behavior and real Jupiter/RPC failure surfaces. No live operations authorized.

---

## 7. Independent Checks

Stage C `test-worker` independently:
- Verified the exact 2-file scope and absence of prohibited changes.
- Traced all in-scope ack paths into a per-path ownership table (exactly one user-visible ack; no un-acked reachable path).
- Confirmed `replyPredictError` alreadyAnswered never calls `showAlert`, ticket guard is send-success conditioned, and group/browse/cancel/helpers are unchanged.
- Audited test integrity: no skips/`any`/`ts-ignore`; no weakened assertions; clock initial value preserved; error fakes increment-then-throw; 11 tests are genuine discriminators.
- Ran typecheck + full + focused suites green and confirmed offline only.
- Recommended verdict: **PASS** bounded to the offline/unit fix.

---

## 8. Findings and Dispositions

| ID | Finding | Severity | Disposition |
|---|---|---|---|
| F17-A1..B5 | Premature double-ack on malformed/expired/ticket/buy/sell/claim paths | High (reported bug) | **CLOSED** by fix + 11 tests |
| F17-C4 | `if (!deps.prediction) return` would leave 0 acks; statically unreachable under current wiring | Low | **DEFERRED** |
| F17-C5 | Defensive group ticket-success guard not directly test-covered (trade actions diverted in groups) | Low | **DEFERRED** (static soundness verified) |
| F17-C6 | Browse error paths, non-`j:` callbacks, wager flow retain same-class double-acks | Low | **DEFERRED** (out of scope, unchanged) |
| F17-C7 | Real Telegram rejection semantics | — | **BLOCKED/UNVERIFIED** (no live authorization) |
| — | `sendDm` best-effort can still lose a post-ack error on rate-limit/block | Low | Recorded; accepted |

No unresolved Critical/High/Medium in-scope defect remains under the offline criteria.

---

## 9. Safety / Operations

- No commit, push, deploy, bot start, Railway change, transaction, or production data change performed.
- No secrets read/logged/written.
- Only `/home/xion/wagenn` was touched; exactly 2 code/test files plus mandated Phase 17 reports and memory record.

---

## 10. Memory and Continuation

- **Stage reports:** `docs/reports/phase_17_stage_a_report.md`, `_stage_b_report.md`, `_stage_c_report.md`; this consolidated report.
- **Durable memory:** `docs/wagenn_build_memory.md` Phase 17 entry.
- **Smallest next action (optional, requires authorization):** a live private-DM `/predict` canary to observe one alert + one DM error path; no in-scope code work remains.
