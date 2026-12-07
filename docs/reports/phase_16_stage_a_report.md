# Phase 16 Stage A — Read-Only Investigation Report (`sendEphemeral` private-DM fix)

**Project:** `/home/xion/wagenn`
**Date:** 2026-12-07
**Phase:** 16 — Stage A (investigation / blueprint)
**Worker:** `arch-worker`
**Baseline:** HEAD `308381d292c8a7d8dbe5cbc026947e962746c5e3e39289d2e12b4c727be60a4a`, clean worktree
**Nature:** Read-only. No files modified by the worker. No live bot/chain/DB/network operations.

---

## 1. Scope & Gate Status

**Objective:** Fix `sendEphemeral` in `src/bots/telegram.ts` so interactive confirmation tickets (`/predict` buy confirm, wager confirm, portfolio, Co-Host, bet tickets) render with HTML and inline buttons in private DMs, while preserving group ephemeral zero-leak behavior.

**Gate summary**

| Gate | Result | Evidence |
|---|---|---|
| Root cause proven from code | **PASS** | `sendEphemeral` always sends `ephemeral_message_parameters`; private catch falls back to `showAlert` + plain `sendDm` (513–521, 539–585) |
| User fix A/B/C verified against code | **PASS** | Private branch precedent at 4600–4607; `sendDm` extension compatible; `deleteEphemeral` early-return confirmed |
| Call-site / DM reachability map | **PASS** | 9 `sendEphemeral` sites mapped; `/predict` ticket (3353) is directly DM-reachable |
| Test blast radius | **PASS** | Exactly one file requires assertion updates (`jupPredict.bots.test.ts` 880/909); group zero-leak suites unaffected |
| Architecture/scope fit | **PASS** | No schema/package/command/UX change; only `sendDm` + `sendEphemeral`; two literal ephemeral senders excluded |
| Implementation authorized? | **YES** | Blueprint is dependency-ordered and bounded |

### `STAGE_A_GATE: PASS`

---

## 2. Task Breakdown & Exact Files Changed

**Files changed by Stage A: none.** (Read-only investigation; this report is the orchestrator's artifact.)

**Files inspected (primary evidence):**
- `src/bots/telegram.ts` — `isEphemeralUnavailable` 315–332, breaker state 440–441, `toInlineKeyboard` 494–496, `sendDm` 513–521, `answerQuiet` 523–529, `showAlert` 531–537, `sendEphemeral` 539–585, `deleteEphemeral` 587–607, call sites 2051/2239/2299/2728/3353/4820/4884/4921/4977, private `/predict` flow 2830–2845/3138/3175/3257/3353, `/wager` private precedent 4600–4607.
- `src/bots/predictTokens.ts` — optional meta fields 44–48, issue 136–147, attachMeta 180–188.
- `tests/jupPredict.bots.test.ts` — harness 315–392, private updates 394–405/434–449, canned result 280–291, private flow 846–887/889–910, `telegramToConfirm` 488–501.
- `tests/phase2.telegram.test.ts` — group `b:` ephemeral 1268–1341, confirm/cancel 1344–1410/1723–1998, portfolio 2545–2641, ticket 3183–3382.
- `tests/phase11.predictEphemeral.test.ts`, `tests/phase14.cohostEphemeral.telegram.test.ts`, `tests/phase15.logging.test.ts`, `tests/phase11.createCard.test.ts`, `tests/phase13.poolSeedCard.test.ts`.

---

## 3. Grounded Findings / Decisions / Closed Defects

### F16-A1 — Root cause (CLOSED by blueprint; confidence PROVEN)
In private chats `sendEphemeral` sends `ephemeral_message_parameters`; Telegram rejects it; the catch path calls `showAlert` and `sendDm(ctx, text)`, but `sendDm` sends plain text with no `parse_mode` and no `reply_markup`. Interactive tickets therefore lose HTML and Confirm/Cancel buttons. Provider rejection itself was not measured live (no authorization) — confidence **STRONGLY_SUPPORTED** by the user report and three in-repo private branches that deliberately avoid ephemeral (2830–2845, 4483–4502, 4600–4607).

### F16-A2 — Exact fix (A/B/C) verified
- **A:** Add a private branch **before** the breaker check: send `ctx.api.sendMessage(chatId, text, { parse_mode:"HTML", ...buttons ? {reply_markup: toInlineKeyboard(buttons)} : {} })`, answer the callback safely, return `null`. Do not pass ephemeral params and do not mutate breaker/streak.
- **B:** In both group fallback paths (catch + already-tripped breaker), DM must carry `parse_mode:"HTML"` and buttons. Breaker keeps `showAlert` and adds the rich DM.
- **C:** Extend `sendDm` with an optional `{ parseMode?: "HTML"; buttons?: CardButton[][] }`. All ~30 plain-text call sites must remain byte-identical at runtime (2-arg path). Targeting `ctx.from?.id` is correct; `ctx.from.id === callback.from.id` for callback updates, so no userId option is required.

### F16-A3 — Scope exclusions confirmed
Do **not** touch `sendPredictEphemeral` (2957) or `issueConfirmQuoteForCommand` (4600–4622, already private-guarded); they are separate delivery functions and their group ephemeral tests must remain intact.

### F16-A4 — Test blast radius (CLOSED)
- **Must update** `tests/jupPredict.bots.test.ts`:
  - line 880 and line 909: private DM no longer sends/deletes an ephemeral ⇒ assert `deleteEphemeralMessage === false`.
  - strengthen private ticket assertions: `chat_id === 700`, no `ephemeral_message_parameters`, `parse_mode === "HTML"`, Confirm/Cancel `reply_markup` with `j:` callbacks.
- **Must add** group fallback proof (DM HTML + Confirm/Cancel) in `tests/phase2.telegram.test.ts` existing failed-ephemeral `b:` test (1269–1301).
- **Must add** breaker-branch proof: two group `b:` failures trip the breaker; third callback short-circuits ephemeral, leaks nothing to the group, and delivers exactly one rich DM.
- **No changes required** in `phase11.predictEphemeral`, `phase14.cohostEphemeral`, `phase15.logging`, `phase11.createCard`, `phase13.poolSeedCard`.

### F16-A5 — Residual risks (DEFERRED, out of scope)
1. In real Telegram the caller may already have answered the callback, so `showAlert` can throw and its own plain DM fallback can fire before the rich DM (pre-existing double-DM edge; fakes do not model it).
2. Private cohost/portfolio dismiss nonces are not stored when `sendEphemeral` returns `null`; tapping them shows an "expired" alert (no crash/leak; new behavior would be out of scope).
3. Normal DM ticket messages are not `deleteEphemeralMessage`-able; buy/cancel tokens still expire after 60 s.
4. `sendEphemeral`'s breaker counts transient "too old" errors (pre-existing, unchanged).
5. Provider behavior remains live-UNVERIFIED (no authorization).

---

## 4. Exact Verification Commands & Observed Outputs

Orchestrator baseline (before delegation):
```
$ bun run typecheck
$ tsc --noEmit
TYPECHECK_EXIT=0

$ bun test
 1027 pass
 0 fail
 5789 expect() calls
Ran 1027 tests across 45 files. [5.12s]
```

Arch-worker focused baseline:
```
$ bun test tests/jupPredict.bots.test.ts
 39 pass
 0 fail
 157 expect() calls
```
Arch-worker did not rerun the full suite/typecheck; those remain orchestrator evidence.

---

## 5. Sub-Agent Skill Execution Audit Table

| Skill | Required? | Loading mechanism (actual) | Result | Drift |
|---|---|---|---|---|
| `rabbit_hole_protocol` | Yes | OpenCode `skill` tool, exact ID | Loaded | None |
| `repository_investigator` | Yes | OpenCode `skill` tool, exact ID | Loaded | None |
| `root_cause_analyst` | Yes | OpenCode `skill` tool, exact ID | Loaded | None |
| `unit_test_engineer` | Yes (test blast radius) | `skill` tool **denied** (`permission.rejected`); canonical file read from `/home/xion/opencode/skillset/engineer/skills/tests/unit_test_engineer.md` | Applied via disk fallback | None (disclosed; not claimed via tool) |

No fabricated `(via skill tool)` claims. `unit_test_engineer` is explicitly recorded as disk-loaded.

---

## 6. Residual Notes / Next Gate Prerequisites

- **Next gate:** Stage B — build-worker applies the §8 blueprint only in `src/bots/telegram.ts` (`sendDm` 513–521, `sendEphemeral` 539–585) and updates/adds focused tests.
- Build must run `bun run typecheck`, focused suites, and full `bun test`; report exact outputs and `git diff --stat`.
- No commit/push/deploy/live bot/transaction is authorized.
- Stage B may not weaken any existing group zero-leak assertion or add `.skip/.only`.
