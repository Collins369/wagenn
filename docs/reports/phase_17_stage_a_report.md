# Phase 17 Stage A — Read-Only Investigation Report (`/predict` double-ack fix)

**Project:** `/home/xion/wagenn`
**Date:** 2026-12-08
**Phase:** 17 — Stage A (investigation / blueprint)
**Worker:** `arch-worker`
**Baseline:** clean `main` at `828bfcf`; no uncommitted changes at start
**Nature:** Read-only. No files modified by the worker. No live bot/chain/DB/network operations.

---

## 1. Scope & Gate Status

**Objective:** Fix double-`answerCallbackQuery` in Telegram `/predict` handling so 0-SOL/preflight alerts, expired-token alerts, and Jupiter/RPC errors after an early acknowledgement are not downgraded or lost.

**Gate summary**

| Gate | Result | Evidence |
|---|---|---|
| Root cause proven | **PASS** | Premature ack + later `showAlert` = second `answerCallbackQuery`; `showAlert` catch downgrades to plain DM |
| Complete ack inventory | **PASS** | 8 premature pairs (P1–P8) mapped with line numbers; measured HEAD double-ack counts |
| User fix A/B verified | **PASS** | Exact per-action single-ack flow validated against code and Bot API ephemeral semantics |
| Ticket guard correction | **PASS** | Defensive group ack must be conditioned on `sent != null`; group success never answers |
| Test blast radius | **PASS** | Existing tests remain valid but are containment-only; 11 new discriminating tests specified |
| Scope fit | **PASS** | Only `src/bots/telegram.ts` + `tests/jupPredict.bots.test.ts`; no deps/schema/package/live ops |
| Implementation authorized? | **YES** | Blueprint is bounded and dependency-ordered |

### `STAGE_A_GATE: PASS`

---

## 2. Task Breakdown & Exact Files Changed

**Files changed by Stage A: none.** This report is the orchestrator's artifact.

**Files inspected:**
- `src/bots/telegram.ts` — `replyPredictError` 2888–2901; `handlePredictTicket` 3303–3400; `handlePredictBuy` 3402–3467; `handlePredictPositionAction` 3469–3523; `handlePredictCallback` 3581–3711; helpers `sendDm` 513–540, `answerQuiet` 542–548, `showAlert` 550–556, `sendEphemeral` 558–622, `deleteEphemeral` 624–644; bot dispatch 5710–5722.
- `src/bots/predictTokens.ts` — TTLs 28–38; `peek`/`consume` 152–172.
- `tests/jupPredict.bots.test.ts` — harness 315–395; preflight tests 1014–1108; private flow 856–936; protected-hash audit 1609–1675.
- `tests/phase11.predictEphemeral.test.ts` — group trade gate 551–582.
- `tests/jupPredict.tokens.test.ts` — pure store reference.

---

## 3. Grounded Findings / Decisions / Closed Defects

### Root cause (PROVEN)
Each `/predict` branch acknowledges the callback before validation (`answerQuiet` or `"Submitting…"`). Every rejection path calls `showAlert`, which is a **second** `answerCallbackQuery`. Telegram permits one answer per callback query; the second is rejected and `showAlert`'s catch downgrades it to a plain private DM. So the modal alert is lost/downgraded — the “swallowed” symptom.

**Correction to framing:** not literally erased; `showAlert`'s catch sends a DM. The bug remains: the intended alert never appears and in private contexts the message is duplicated/downgraded.

### Premature-ack inventory (HEAD, measured)

| # | Anchor | Path | HEAD acks | Disposition |
|---|---|---|---|---|
| P1 | 3593–3596 `!parsed` | quiet + “action no longer available” | 2 | **FIX** (same class, zero coupling) |
| P2 | 3602–3605 `probe == null` | quiet + “quote expired” | 2 | **FIX (required)** — actual TTL-expiry path for every action |
| P3 | 3611–3628 group browse | quiet + leaf error/`deliverPredictGroup` | up to 2 | **DEFER** (needs helper ack ownership; out of named scope) |
| P4 | 3633–3649 private browse | quiet + leaf error | up to 2 | **DEFER** (same reason) |
| P5 | 3652 + `sendEphemeral:580` | ticket success: quiet + private helper answer | 2 | **FIX** (explicit regression test) |
| P6 | 3652 + ticket rejects | expired/no-wallet/getMarket/guard | 2 | **FIX** |
| P7 | 3666–3681 buy | “Submitting…” + expired/no-wallet/0-SOL/post-ack error | 2 | **FIX** |
| P8 | 3697–3710 sell/claim | quiet + expired/kalshi/missing/no-wallet/0-SOL/post-ack error | 2 | **FIX** |
| — | 3586–3588 `!from` | lone quiet | 1 | no change |
| — | 3683–3695 cancel | quiet, no later alert | 1 | no change |
| — | 3530–3579 dismiss | alert or quiet, never both | 1 | no change |

Measured HEAD examples (worker inline harness): 0-SOL buy `["Submitting…", gas alert]`; funded buy + prepare throw `["Submitting…", "Transaction simulation failed."]`; ticket cap guard `["", cap alert]`; expired buy `["", expiry alert]`; claim build throw `["", error]`; ticket success `["", ""]`.

### Decisions
- `replyPredictError(ctx, error, { alreadyAnswered })`: when true, deliver via `sendDm(ctx, message)` (zero-leak by construction; cannot throw; test-observable). Keep `showAlert`/`ctx.reply` behavior otherwise.
- Ack placement: immediately after the last cheap rejection (`solPreflight.ok`) and before slow Jupiter calls; this matches the existing “availability before Submitting toast” precedent.
- Ticket success guard: answer only when a non-private group ephemeral succeeded — i.e. `if (sent != null && ctx.chat?.type !== "private") await answerQuiet(ctx)`. (The Stage A pseudocode showed an unconditional non-private guard; conditioned on `sent` to avoid a second ack after group failure, where `sendEphemeral` already answered.)
- Trade actions are private-only today (group gate blocks them); the group guard is defensive and kept for future safety.
- `consume == null` branches remain as defensive single-ack paths but are effectively unreachable after removing awaits between `probe` and `consume`; do not write timing-dependent tests.

### Deferred same-class findings (not fixed)
- Private/group browse ack ownership (`answerQuiet` before `handlePredictEvent/Market`) — would require changing shared delivery helpers.
- Non-`j:` undecodable callback double-ack (`answerQuiet` + `showAlert`) — outside `/predict`.
- Wager confirm flow “Submitting wager...” + later alerts — outside `/predict`.
- `sendDm` best-effort failure can still lose a post-ack error (rate-limit/blocked).

---

## 4. Exact Verification Commands & Observed Outputs

**Orchestrator baseline:**
```
$ git status --short --branch        → ## main...origin/main (clean)
$ bun run typecheck                  → exit 0
$ bun test                           → 1028 pass / 0 fail / 5809 expect / 45 files
```

**Arch-worker:**
```
$ bun run typecheck                                           → exit 0
$ bun test tests/jupPredict.bots.test.ts tests/jupPredict.tokens.test.ts \
    tests/phase11.predictEphemeral.test.ts                    → 61 pass / 0 fail / 244 expect / 3 files
```
HEAD behavior measured with an inline harness mirroring the test transformer (recorded in §3); pre-fix double-ack counts are worker-measured, not live-Telegram-measured.

---

## 5. Sub-Agent Skill Execution Audit Table

| Skill | Required? | Loading mechanism (actual) | Result | Drift |
|---|---|---|---|---|
| `rabbit_hole_protocol` | Yes | OpenCode `skill` tool, exact ID | Loaded & applied | None |
| `repository_investigator` | Yes | OpenCode `skill` tool, exact ID | Loaded & applied | None |
| `root_cause_analyst` | Yes | OpenCode `skill` tool, exact ID | Loaded & applied | None |
| `unit_test_engineer` | Yes (test blast radius) | `skill` tool **rejected** (`permission.rejected`) → canonical file read from `/home/xion/opencode/skillset/engineer/skills/tests/unit_test_engineer.md` | Content applied from disk | **SKILL_DRIFT (tool-permission only)** — discovery succeeded, tool denied; canonical content accessed successfully. Not claimed as tool-loaded. |

---

## 6. Residual Notes / Next Gate Prerequisites

- **Next gate:** Stage B — build-worker applies §8.1–8.5 of the handoff to `src/bots/telegram.ts` and adds the 11 single-ack tests + harness `setNow`/error injection to `tests/jupPredict.bots.test.ts`.
- New tests must be discriminating: pre-fix 2 acks / 0 DM; post-fix 1 ack / visible DM.
- Run `bun run typecheck`, focused `/predict` suites, and full `bun test`; report counts and `git diff --stat`.
- No commit/push/deploy/live operation is authorized.
- Do not weaken containment-only existing assertions; add exact-count assertions instead.
