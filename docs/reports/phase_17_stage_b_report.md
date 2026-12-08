# Phase 17 Stage B — Implementation Report (`/predict` single-ack fix)

**Project:** `/home/xion/wagenn`
**Date:** 2026-12-08
**Phase:** 17 — Stage B (implementation + focused tests)
**Worker:** `build-worker`
**Baseline:** clean `main` at `828bfcf` (Phase 16 already merged)
**Nature:** Implementation. No commit/push/deploy/bot/chain/DB/network operation.

---

## 1. Scope & Gate Status

**Objective:** Ensure each `/predict` callback path answers `answerCallbackQuery` exactly once: preflight/guard/expiry rejections own the first and only alert; post-ack Jupiter/RPC errors are delivered privately instead of attempting a second answer.

**Gate summary**

| Gate | Result | Evidence |
|---|---|---|
| Scope discipline | **PASS** | Exactly 2 authorized files; no other source/test/doc change |
| Router premature-ack removal | **PASS** | `!parsed`, `probe==null`, `ticket`, `buy`, `sell/claim` early acks removed; browse/cancel unchanged |
| Post-preflight ack placement | **PASS** | Buy `"Submitting…"` and sell/claim `"Selling…"/"Claiming…"` immediately after `solPreflight.ok`, before slow calls |
| Post-ack error delivery | **PASS** | `replyPredictError(..., {alreadyAnswered:true})` → `sendDm`; no second `showAlert` |
| Ticket success ack | **PASS** | Defensive group ack conditioned on `sent != null && chat.type !== "private"`; private helper owns its single ack |
| Test integrity | **PASS** | 11 new exact-count tests; no `.skip/.only/as any/@ts-ignore`; no existing assertion weakened; shared fake not modified |
| Typecheck | **PASS** | `bun run typecheck` exit 0 (orchestrator re-ran) |
| Focused `/predict` suite | **PASS** | 50 pass / 0 fail / 224 expect (orchestrator re-ran) |
| Full suite (worker) | **PASS (worker-reported)** | 1039 pass / 0 fail / 5870 expect / 45 files; independent re-run is Stage C |
| Pre-fix discrimination (worker) | **PASS (worker-reported)** | Restored HEAD source → all 11 new tests failed with `Expected:1 Received:2`; fixed source restored |

### `STAGE_B_GATE: PASS` (implementation/focused evidence; overall acceptance pending Stage C)

---

## 2. Task Breakdown & Exact Files Changed

```
 src/bots/telegram.ts          |  28 ++--
 tests/jupPredict.bots.test.ts | 332 +++++++++++++++++++++++++++++++++++++++++-
 2 files changed, 350 insertions(+), 10 deletions(-)
```

**`src/bots/telegram.ts`**
- `replyPredictError` (2888–2908): optional `{ alreadyAnswered?: boolean }`; when true, logs and delivers the message via `sendDm` (never `showAlert`); default behavior unchanged.
- `handlePredictTicket` (3395–3401): after `sendEphemeral`, defensive `if (sent != null && ctx.chat?.type !== "private") await answerQuiet(ctx)`; private helper already answered; group failure already answered via `showAlert`.
- `handlePredictBuy` (3439–3444): ack `{text:"Submitting…"}.catch(() => undefined)` only after preflight passes and before `getMarket`/prepare/submit; catch uses `{alreadyAnswered:true}`.
- `handlePredictPositionAction` (3516–3522): ack `{text: kind==="sell" ? "Selling…" : "Claiming…"}.catch(...)` after preflight and before build/submit; catch uses `{alreadyAnswered:true}`.
- `handlePredictCallback` (3608–3710): removed early `answerQuiet` from `!parsed`, `probe==null`, `ticket`, `sell/claim`; removed early `"Submitting…"` from `buy`. Group policy, private browse, `cancel`, and all defensive `consume==null` alerts unchanged.

**`tests/jupPredict.bots.test.ts`**
- Value import `JupPredictError`.
- `makePrediction` injectable `prepareError`, `submitError`, `closeError`, `claimError` (increment then throw).
- Telegram harness mutable clock + `setNow` (initial value unchanged).
- Helpers `telegramToTicketButton` and `answerCallsSince`.
- New `describe("Telegram /predict single-ack contract")` with 11 tests: 0-SOL buy/claim/sell, funded buy prepare/submit errors, funded claim/sell build errors, expired buy token, expired ticket token, ticket cap guard, ticket success.

---

## 3. Grounded Findings / Decisions / Closed Defects

- **F17-B1 (CLOSED):** Early-token-probe expiry (`answerQuiet` + `showAlert`) removed; now the expiry alert is the first and only answer. This is the real TTL-expiry path for every action.
- **F17-B2 (CLOSED):** Private ticket success no longer double-acks (router ack removed; `sendEphemeral` private branch owns the single ack).
- **F17-B3 (CLOSED):** Buy preflight rejections (0-SOL, wallet, expired) own the single `show_alert`; funded errors after the `"Submitting…"` ack are DM'd.
- **F17-B4 (CLOSED):** Sell/claim preflight and guard rejections own the single alert; post-ack build/submit errors are DM'd.
- **F17-B5 (CLOSED):** Malformed `j:` callbacks (`!parsed`) no longer issue a quiet ack before `showAlert`.
- **Decision:** Defensive group ticket ack is conditioned on send success (`sent != null`) to avoid a second answer after `sendEphemeral`'s group-failure `showAlert`.
- **Decision:** `replyPredictError` uses `sendDm` for post-ack errors (zero-leak by construction and non-throwing).
- **Deferred (same class, out of scope):** browse (`event`/`market`/`page`) early acks followed by leaf errors; non-`j:` undecodable callback double-ack; wager confirm flow double-ack. Recorded, not fixed.

---

## 4. Exact Verification Commands & Observed Outputs

**Orchestrator (actual working tree):**
```
$ bun run typecheck
$ tsc --noEmit
TYPECHECK_EXIT=0

$ bun test tests/jupPredict.bots.test.ts
 50 pass
 0 fail
 224 expect() calls
Ran 50 tests across 1 file. [1.74s]
```

**Build-worker (reported):**
```
$ bun run typecheck                                          → exit 0
$ bun test tests/jupPredict.bots.test.ts                     → 50 pass / 0 fail / 224 expect
$ bun test jupPredict.bots + jupPredict.tokens + phase11     → 72 pass / 0 fail / 305 expect / 3 files
$ bun test (full)                                            → 1039 pass / 0 fail / 5870 expect / 45 files
$ git diff --stat                                            → 2 files, +350 / −10
Pre-fix probe: restore HEAD telegram.ts, run new tests       → 11 fail / 0 pass (Expected 1, Received 2)
               fixed source restored; typecheck + focused re-run green
```

---

## 5. Sub-Agent Skill Execution Audit Table

| Skill | Required? | Loading mechanism (actual) | Result | Drift |
|---|---|---|---|---|
| `rabbit_hole_protocol` | Yes | OpenCode `skill` tool, exact ID | Loaded & applied | None |
| `vertical_slice_builder` | Yes | OpenCode `skill` tool, exact ID | Loaded & applied | None |
| `unit_test_engineer` | Yes | `skill` tool **rejected** (`Permission denied: skill`); canonical file read from `/home/xion/opencode/skillset/engineer/skills/tests/unit_test_engineer.md` | Content applied from disk | **SKILL_DRIFT (tool-permission only)** — discovery succeeded, tool denied; canonical content accessed successfully. Not claimed as tool-loaded. |

---

## 6. Residual Notes / Next Gate Prerequisites

- **Next gate:** Stage C — independent `test-worker`: actual diff/scope audit, single-ack ownership verification, test-integrity audit, `bun run typecheck`, full `bun test`, focused `/predict` regression, final `git diff --stat`.
- New tests are exact-count based; the shared fake transformer was deliberately not changed to enforce Telegram's one-answer rule.
- Deferred same-class paths are documented in Stage A; they are not regressions of this fix.
- No commit/push/deploy/live operation authorized or performed.
