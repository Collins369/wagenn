# Phase 16 Stage B — Implementation Report (`sendEphemeral` private-DM fix)

**Project:** `/home/xion/wagenn`
**Date:** 2026-12-07
**Phase:** 16 — Stage B (implementation + focused tests)
**Worker:** `build-worker`
**Baseline:** HEAD `308381d292c8a7d8dbe5cbc026947e962746c5e3e39289d2e12b4c727be60a4a`
**Nature:** Implementation. No commit/push/deploy/bot/chain/DB/network operation.

---

## 1. Scope & Gate Status

**Objective:** Make `sendEphemeral` deliver normal HTML messages with inline keyboards in private DMs, and preserve HTML + buttons in both group fallback paths, without changing group ephemeral zero-leak behavior.

**Gate summary**

| Gate | Result | Evidence |
|---|---|---|
| Scope discipline | **PASS** | Exactly 3 authorized files modified; no schema/package/lock/config/docs change |
| Private branch correctness | **PASS** | Branch inserted before breaker; no `ephemeral_message_parameters`; HTML + conditional `reply_markup`; safe answer; `return null` |
| Group fallback enrichment | **PASS** | Catch + tripped-breaker branches both DM `{ parseMode:"HTML", buttons }`; breaker keeps `showAlert` |
| Backward compatibility | **PASS** | `sendDm` plain path remains the identical 2-arg call for all pre-existing call sites |
| Group ephemeral block unchanged | **PASS** | `git diff` shows no change to the ephemeral send/streak block |
| Typecheck | **PASS** | `bun run typecheck` exit 0 (orchestrator re-ran) |
| Focused tests | **PASS** | `jupPredict.bots.test.ts` + `phase2.telegram.test.ts` = 129 pass / 0 fail / 571 expect (orchestrator re-ran) |
| Full suite (build-worker) | **PASS (worker-reported)** | 1028 pass / 0 fail / 5809 expect / 45 files, exit 0 — independent re-run is Stage C |
| Assertion integrity | **PASS** | Only the two blueprint-mandated `deleteEphemeralMessage true→false` changes; all other assertions strengthened/none weakened |

### `STAGE_B_GATE: PASS` (implementation/focused evidence; overall acceptance pending Stage C)

---

## 2. Task Breakdown & Exact Files Changed

```
 src/bots/telegram.ts          | 43 +++++++++++++++++++--
 tests/jupPredict.bots.test.ts | 32 ++++++++++++++--
 tests/phase2.telegram.test.ts | 87 +++++++++++++++++++++++++++++++++++++++++++
 3 files changed, 156 insertions(+), 6 deletions(-)
```

**`src/bots/telegram.ts`**
- `sendDm` (513–537): optional `{ parseMode?: "HTML"; buttons?: CardButton[][] }`; the no-options path executes the exact original 2-arg `ctx.api.sendMessage(userId, text)`; the options path adds `parse_mode` only when requested and `reply_markup` only when `buttons.length > 0`; try/catch remains best-effort with no public fallback.
- `sendEphemeral` (558–622): private branch inserted **before** `ephemeralBreakerTripped`; sends to `chatId` with `parse_mode:"HTML"` and conditional `toInlineKeyboard(buttons)`, never passes `ephemeral_message_parameters`, never touches streak/breaker, safely answers the callback, returns `null`.
- Tripped-breaker branch: keeps `showAlert`, now also `sendDm(ctx, text, { parseMode:"HTML", buttons })`.
- Catch branch: streak/breaker logic and `showAlert` unchanged; DM upgraded to `sendDm(ctx, text, { parseMode:"HTML", buttons })`.
- Group ephemeral send block (including `ephemeral_message_parameters`) is byte-identical to HEAD per diff.

**`tests/jupPredict.bots.test.ts`**
- Harness now rejects `sendMessage` carrying `ephemeral_message_parameters` when `chat_id === 700` with a 400 "ephemeral messages are not supported in this chat" — models Telegram private-chat behavior; group fake behavior unchanged.
- Private event→ticket→confirm test asserts: `chat_id === 700`, no ephemeral params, `parse_mode === "HTML"`, exactly two `j:` Confirm/Cancel actions, no "breaker tripped" warning; `deleteEphemeralMessage` expectation changed to `false`; exactly-once execution and second-tap no-op retained.
- Private cancel test retitled and now asserts no ephemeral delete; `prepare/submit === 0` retained.

**`tests/phase2.telegram.test.ts`**
- Existing group failed-ephemeral zero-leak test now also asserts the fallback DM contains `parse_mode:"HTML"` and a `["✅ Confirm","❌ Cancel"]` inline row with callback data.
- New breaker test: two group `b:` failures trip the breaker; a third callback records zero ephemeral attempts, zero group sends, exactly one HTML DM with Confirm/Cancel actions, and an answered callback.

---

## 3. Grounded Findings / Decisions / Closed Defects

- **F16-B1 (CLOSED):** Private DM path no longer emits `ephemeral_message_parameters`; resolves the reported raw-HTML/buttonless ticket fallback. Root cause per Stage A F16-A1.
- **F16-B2 (CLOSED):** Group catch fallback DM preserves HTML + buttons, so a rejected ephemeral no longer degrades the interactive ticket.
- **F16-B3 (CLOSED):** Tripped-breaker branch now delivers the interactive DM instead of only `showAlert`.
- **F16-B4 (CLOSED):** Private path cannot trip/consult the group-only breaker; regression test asserts no "breaker tripped" warning.
- **Decision:** Keep the existing `toInlineKeyboard`/`CardButton` types and the exact 2-arg plain `sendDm` call to guarantee untouched behavior at ~30 other call sites.
- **Decision:** Do not touch `sendPredictEphemeral` or `issueConfirmQuoteForCommand` (already private-guarded and out of scope).

---

## 4. Exact Verification Commands & Observed Outputs

**Orchestrator (reconciled on the actual working tree):**
```
$ bun run typecheck
$ tsc --noEmit
TYPECHECK_EXIT=0

$ bun test tests/jupPredict.bots.test.ts tests/phase2.telegram.test.ts
 129 pass
 0 fail
 571 expect() calls
Ran 129 tests across 2 files. [1202.00ms]
```

**Build-worker (reported):**
```
$ bun run typecheck                                  → exit 0
$ bun test tests/jupPredict.bots.test.ts             → 39 pass / 0 fail / 163 expect / 1 file
$ bun test phase2 + phase11.predictEphemeral + phase14.cohostEphemeral + phase15.logging
                                                     → 124 pass / 0 fail / 560 expect / 4 files
$ bun test                                           → 1028 pass / 0 fail / 5809 expect / 45 files
$ git diff --stat                                    → 3 files, +156 / −6
$ git status --short                                 → M telegram.ts, M jupPredict.bots.test.ts,
                                                        M phase2.telegram.test.ts,
                                                        ?? docs/reports/phase_16_stage_a_report.md
```
Pre-fix relevance probe (worker-reported, not independently reproduced by the orchestrator):
```
2 suites against reverted HEAD source → 7 fail / 122 pass, including the two private flow tests,
the strengthened group fallback test, and the new breaker test; fixed source restored and
SHA-256 verified identical (e7f6c355…42fb22).
```

---

## 5. Sub-Agent Skill Execution Audit Table

| Skill | Required? | Loading mechanism (actual) | Result | Drift |
|---|---|---|---|---|
| `rabbit_hole_protocol` | Yes | OpenCode `skill` tool, exact ID | Loaded | None |
| `vertical_slice_builder` | Yes | OpenCode `skill` tool, exact ID | Loaded | None |
| `unit_test_engineer` | Yes | `skill` tool **denied** (`permission.rejected`); canonical file read from `/home/xion/opencode/skillset/engineer/skills/tests/unit_test_engineer.md` | Applied via disk fallback | None (disclosed; not claimed via tool) |

No fabricated `(via skill tool)` claims.

---

## 6. Residual Notes / Next Gate Prerequisites

- **Next gate:** Stage C — independent `test-worker` verification: typecheck, full `bun test`, diff/name-only audit, assertion-integrity review, and regression-failure logic review.
- Residuals carried from Stage A remain out of scope: real-Telegram double-DM edge when `showAlert` itself throws; private dismiss nonces not stored (safe "expired" alert); normal DM messages are not ephemeral-deletable; transient "too old" still counts toward the pre-existing breaker; provider behavior live-UNVERIFIED.
- No commit/push/deploy/live operations authorized or performed.
