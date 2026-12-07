# Phase 16 — Consolidated Report: `sendEphemeral` Private-DM HTML/Button Fix

**Project:** `/home/xion/wagenn`
**Date:** 2026-12-07
**Baseline:** HEAD `308381d292c8a7d8dbe5cbc026947e962746c5e3e39289d2e12b4c727be60a4a` (clean worktree)
**Scope:** Tiny 1-function bug fix. No new commands, no UX redesign, no schema/package changes, no live bots/transactions/pushes.
**Stages:** A (arch, read-only) → B (build) → C (independent test).

---

## 1. Verdict and Scope

### Overall status: `PASS` (bounded to offline/static/fake-seam evidence)

The private-Telegram `/predict` buy confirmation ticket no longer attempts `ephemeral_message_parameters`. It is delivered as a normal HTML DM with clickable Confirm/Cancel inline buttons, without consulting or tripping the group-only ephemeral breaker. Group ephemeral zero-leak behavior is preserved, and both group fallback paths now preserve HTML + buttons in the private DM.

Live Telegram acceptance of the private send shape remains **NOT VERIFIED** (no live authorization); it is corroborated by three existing in-repo private HTML+keyboard send paths (`sendPredictRendered`, `sendCreateConfirmation`, `issueConfirmQuoteForCommand`).

---

## 2. Acceptance Matrix

| Acceptance criterion | Evidence | Status |
|---|---|---|
| Private DM `/predict` ticket sends `parse_mode:"HTML"` + Confirm/Cancel `reply_markup` | `jupPredict.bots.test.ts` private flow asserts HTML, two `j:` actions, `chat_id===700` | **PASS** |
| Private DM ticket sends zero `ephemeral_message_parameters` | `ticket.payload.ephemeral_message_parameters` asserted `undefined`; harness rejects private ephemeral sends | **PASS** |
| Private DM does not trip the ephemeral breaker | Private branch before breaker; no streak/breaker mutation; test asserts no "breaker tripped" warning | **PASS** |
| Private DM returns `null` so `deleteEphemeral` is not called on a normal message | `deleteEphemeralMessage === false` asserted in private confirm and cancel tests; `deleteEphemeral` early-return traced | **PASS** |
| Group catch fallback DM preserves HTML + buttons, no group leak | Strengthened `phase2` test asserts zero public sends + rich DM Confirm/Cancel | **PASS** |
| Tripped-breaker group fallback delivers rich DM (not only `showAlert`), no group leak | New `phase2` test: two failures trip breaker; third short-circuits ephemeral, zero group sends, one HTML DM with buttons, callback answered | **PASS** |
| Existing group ephemeral/zero-leak tests remain intact | Group ephemeral send block byte-identical; phase11/14/15 focused suites green | **PASS** |
| Typecheck | `bun run typecheck` → exit 0 | **PASS** |
| Full test suite | `bun test` → 1028 pass / 0 fail / 5809 expect / 45 files | **PASS** |
| No scope/prohibited changes | `git diff --name-only` = exactly 3 authorized files; no schema/package/lock/config/docs changes | **PASS** |
| Real Telegram/live acceptance | No live authorization; fakes only | **NOT VERIFIED** |

---

## 3. Investigation

**Root cause (PROVEN from code):** `sendEphemeral` unconditionally passed `ephemeral_message_parameters`. In a private chat Telegram rejects that; the `catch` fallback called `showAlert` + `sendDm(ctx, text)`, and `sendDm` sent plain text with no `parse_mode` and no `reply_markup`. Result: `/predict` confirmation tickets rendered as raw HTML without clickable Confirm/Cancel.

**Provider premise (STRONGLY_SUPPORTED):** Not measured live; corroborated by the user report and three in-repo private branches that deliberately avoid ephemeral parameters.

**Blast radius:** `/predict` ticket (`telegram.ts:3353` pre-fix) is directly DM-reachable; 8 other `sendEphemeral` sites are reachable via forwarded cards. Group ephemeral/flake behavior is covered by `phase11.predictEphemeral`, `phase2.telegram`, `phase14.cohostEphemeral`, `phase15.logging`.

---

## 4. Changes

```
 src/bots/telegram.ts          | 43 +++++++++++++++++++--
 tests/jupPredict.bots.test.ts | 32 ++++++++++++++--
 tests/phase2.telegram.test.ts | 87 +++++++++++++++++++++++++++++++++++++++++++
 3 files changed, 156 insertions(+), 6 deletions(-)
```

- **`sendDm`**: optional `{ parseMode?: "HTML"; buttons?: CardButton[][] }`; no-options path remains the exact original 2-arg `sendMessage`; options path adds HTML and/or `reply_markup` only when present.
- **`sendEphemeral`**:
  - Private branch **before** the breaker check: normal `sendMessage(chatId, text, { parse_mode:"HTML", ...conditional keyboard })`, safe `answerCallbackQuery().catch(() => {})`, `return null`; no ephemeral params; no streak/breaker touch.
  - Tripped-breaker branch: keeps `showAlert`, adds `sendDm(..., { parseMode:"HTML", buttons })`.
  - Catch branch: keeps streak/breaker + `showAlert`, upgrades the DM to HTML + buttons.
  - Group ephemeral send block unchanged.
- **Tests**: private harness now rejects private ephemeral sends like Telegram; private ticket assertions added; two mandated `deleteEphemeralMessage true→false` expectations; group fallback assertions strengthened; new breaker regression test.

---

## 5. Validation

| Command | Actual outcome | Exit |
|---|---|---|
| `bun run typecheck` (orchestrator + Stage C) | no diagnostics | 0 |
| `bun test tests/jupPredict.bots.test.ts tests/phase2.telegram.test.ts` (orchestrator) | 129 pass / 0 fail / 571 expect / 2 files | 0 |
| `bun test` full (Stage C) | **1028 pass / 0 fail / 5809 expect / 45 files** | 0 |
| Focused 5-file regression (Stage C) | **163 pass / 0 fail / 723 expect** | 0 |
| Build-worker full run | 1028 pass / 0 fail / 5809 expect / 45 files | 0 |
| Build-worker pre-fix relevance probe | 7 fail / 122 pass against reverted HEAD; fixed source restored + checksum-verified | 1 (expected) |
| `git diff --stat` | 3 files, +156 / −6 | — |

Baseline was 1027 pass / 0 fail / 45 files; delta is exactly +1 test (new breaker test).

---

## 6. Outcome Proof

- **Evidence tier reached:** unit/component behavior with in-process fake Telegram API, plus static diff/caller tracing. The fake models Telegram's private ephemeral rejection.
- **Observable behavior proven in tests:** a private `/predict` ticket is a normal HTML message with exactly two `j:` Confirm/Cancel buttons; confirm executes exactly once; second tap is a no-op; cancel prepares/submits nothing; group fallbacks never post to the group and deliver rich DMs.
- **Not proven:** real Telegram provider acceptance of the exact HTML + inline keyboard payload in a private chat. This requires an authorized live canary and is explicitly `NOT VERIFIED`.

---

## 7. Independent Checks

- **Stage C `test-worker`** independently: inspected the full diff; confirmed the group ephemeral block extracted as IDENTICAL vs HEAD; confirmed private branch ordering/shape and no breaker mutation; audited assertion integrity (no skips/`any`/`ts-ignore`; only two mandated flips); traced all 9 call sites for `null` safety; ran typecheck + full + focused suites green; confirmed no live/network operations.
- Recommended verdict from Stage C: **PASS** bounded to offline/fake evidence.

---

## 8. Findings and Dispositions

| ID | Finding | Severity | Disposition |
|---|---|---|---|
| F16-A1/B1 | Private DM emitted ephemeral params and fell back to buttonless plain HTML text | High (reported bug) | **CLOSED** by fix + regression tests |
| F16-A2/B2 | Group catch fallback dropped HTML/buttons in DM | Medium | **CLOSED** |
| F16-A3/B3 | Tripped breaker only alerted, never delivered interactive DM | Medium | **CLOSED** |
| F16-C1..C6 | Verification of scope, semantics, integrity, null-safety | — | **CLOSED** (`PASS`) |
| F16-C7 | Co-Host panel sends an extra "Use /join …" DM when `sendEphemeral` returns null | Low | **DEFERRED** — pre-existing at HEAD, not a regression, out of scope |
| F16-C8 | Private tickets are normal messages and not tracked for delete/edit; tokens still expire (60 s) | Info | **DEFERRED** — intended by `return null` |
| F16-C9 | Live Telegram acceptance of private HTML + keyboard | — | **BLOCKED/UNVERIFIED** — no live authorization |
| — | Pre-existing transient "too old" counts toward breaker | Low | Recorded only; unchanged |

No unresolved Critical/High/Medium in-scope defect remains under the offline criteria.

---

## 9. Safety / Operations

- No commit, push, deploy, bot start, Railway change, Solana transaction, or production data change was performed.
- No secrets were read, logged, or written.
- Only `/home/xion/wagenn` was modified; exactly 3 code/test files plus the mandated Phase 16 reports and memory record.

---

## 10. Memory and Continuation

- **Stage reports:** `docs/reports/phase_16_stage_a_report.md`, `_stage_b_report.md`, `_stage_c_report.md`; this consolidated report.
- **Durable memory:** updated in `docs/wagenn_build_memory.md` (Phase 16 entry).
- **Smallest next action (optional, requires authorization):** one live private-DM Telegram canary of a `/predict` buy ticket to confirm the provider accepts the HTML + inline Confirm/Cancel payload; no in-scope code work remains.
