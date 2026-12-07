# Phase 11 — Telegram Group `/predict` Ephemeral & Immediate `/create` Cards: Final Orchestrator Report

**Project:** Wagenn (`/home/xion/wagenn`)
**Date:** 2026-12-07
**Phase:** 11
**Author of record:** Flash-Orchestrator
**Evidence basis:** `arch-worker` read-only diagnosis/spec; `build-worker` implementation; `test-worker` independent Stage C verification; orchestrator final hash/diff reconciliation.
**Persisted stage reports:** `docs/reports/phase_11_stage_a_report.md`, `phase_11_stage_b_report.md`, `phase_11_stage_c_report.md`.

## 1. Scope & Gate Status

**Objective:**
1. Telegram group `/predict` and `/predict <query>` must send an ephemeral, dismissible reply instead of a persistent public hint.
2. `/create` (`PRICE_PYTH` or `SOCIAL`) must immediately post and best-effort pin the live `WGN-XXXX` market card with bet buttons in the originating Telegram group or Discord channel, replacing the bare `"Market creation submitted."` reply.

**Overall status: `PASS` (bounded to local/static verification).** Stage C gate is **PASS**: typecheck, 884/884 tests, ephemeral dismiss/fallback, immediate card/pin/messageId/Co-Host/WS behavior, and prohibited hashes are independently verified. Live Telegram group delivery was not exercised because no bot start was authorized; it depends on bot admin status / Telegram’s 15-second ephemeral window, with code fallbacks in place.

**Baseline:** HEAD `64a7f39` (Phase 10 committed/pushed), clean tree. Phase 11 changes are uncommitted.

## 2. Exact Root Causes

### `/predict` public reply (PROVEN)
- `handlePredictCommand` attempted an ephemeral reply only when the incoming update already carried `ephemeral_message_id`. Ordinary group `/predict` commands have no such context, so execution fell through to an unconditional public `sendPredictGroupHint(...)` plus a DM.
- `sendEphemeral`/`ephemeralBreakerTripped` — the only helper with the zero-leak fallback — required `ctx.callbackQuery` and was unreachable from a slash command.
- Result: persistent public `"Prediction browsing is in a private chat with me: /predict"` message with no dismiss/TTL.

### `/create` text stub (PROVEN)
- Telegram and Discord handlers called `createMarket(...)` and then only replied with `createSuccessMessage(result)`; PRICE_PYTH success mapped to `"Market creation submitted."`.
- Neither handler loaded the market, rendered/sent a card, pinned it, or wrote a real `card_message_id`.
- `authorityOps` inserted an ORIGIN/MIRROR syndication row with `isDirty:true` and no card id, while `CardBroadcaster` is an editor-only and skips rows without `cardMessageId`; no path could create a card except a later manual `/join`.

## 3. Implementation

### Telegram group `/predict`
- New native ephemeral `sendMessage` with `ephemeral_message_parameters.receiver_user_id`, optional `reply_parameters.ephemeral_message_id` for ephemeral incoming messages, and `callback_query_id`/replace semantics for callbacks.
- Inline `[ ✕ Dismiss ]` callback `x:ped:<8-char nonce>` = **14 bytes ≤64**, with an in-memory receiver-bound TTL/capacity store.
- Dismiss: same user deletes via `deleteEphemeralMessage`/context alias or `deleteMessage` only for non-ephemeral `messageId !== 0`; other users are refused; expired/unknown nonces get a quiet alert; exactly one callback answer.
- Fallback ladder: ephemeral → DM → one generic, dismissible, auto-deleting public notice (never prediction results).
- Group browsing stays ephemeral; `ticket`/`buy`/`sell`/`claim`/`cancel` alert “Open /predict in DM to trade.” and never execute. Discord `/predict` remains `MessageFlags.Ephemeral`.

### `/create` immediate card
- After a real create success, handlers refresh + `hydrateMarket` the PDA, load the market, render the exact `/join` card (`🎟️ WGN-XXXX` + `o:` bet buttons), post it in the originating group/channel, best-effort pin, and send a short confirmation (ephemeral in group).
- Real posted `messageId` is persisted via new card-only `src/bots/syndicationCard.ts` upsert with `isDirty:false`. Conflict set writes only card fields; it does not clobber `joinTier`, `adminFeeUnlocked`, or `lpDepositedUsdcE6`.
- Dedup-existing PRICE_PYTH links/refreshes the existing `WGN-XXXX` card without double-posting. `SIMULATED`/`ok:false` remains text-only with zero card/pin/DB writes.
- Discord `/create` posts the public embed/components card with WGN code, pins best-effort, persists the card id, and replies ephemerally.
- `HeliusMarketListener.subscribeMarket` (load → decode → ingest → subscribe → hydrate, idempotent) is wired as `hydrateMarket` into both bot factories; existing `refreshMarketState` remains.

## 4. Task Breakdown & Exact Files Changed

**New:**
- `src/bots/syndicationCard.ts` — card-only syndication upsert.
- `tests/phase11.predictEphemeral.test.ts` (11 tests).
- `tests/phase11.createCard.test.ts` (14 tests).
- `docs/reports/phase_11_stage_a_report.md`, `phase_11_stage_b_report.md`, `phase_11_stage_c_report.md`, this final report.

**Modified:**
- `src/bots/telegram.ts` — ephemeral `/predict`, dismiss store/callback, group fallback/policy, `/create` card post/pin/persist.
- `src/bots/discord.ts` — `/create` card post/pin/persist, `hydrateMarket`.
- `src/workers/heliusListener.ts` — `subscribeMarket`.
- `src/index.ts` — `hydrateMarket` wiring.
- `tests/jupPredict.bots.test.ts`, `tests/phase2.telegram.test.ts`, `tests/phase3.discord.test.ts`, `tests/phase2.workers.test.ts` — updated/new behavior assertions.
- `docs/wagenn_build_memory.md` — Phase 11 entry.

**Tracked code/test diff:** 8 files, **+840/−85** (independent test-worker). **Final docs-inclusive `git diff --stat`:** 9 files, **+882/−85** (includes the memory append). New source/tests/docs are untracked.

**Prohibited/untouched:** `src/db/schema.ts`, `package.json`, `bun.lock`, `src/core/pmamm.ts`, `src/workers/pythResolver.ts`, `src/core/autoClaim.ts`, `src/core/canonical.ts`, `.env`, Railway.

## 5. Verification

| Command | Exit | Observed output |
|---|---:|---|
| `bun run typecheck` | 0 | No diagnostics. |
| `bun test` (full, no filter) | 0 | **884 pass, 0 fail**, 5,076 expect() calls, **31 files**, **3.22s**. |
| Focused Phase 11 + workers | 0 | **68 pass, 0 fail**, 250 expect() calls, 3 files. |
| Prohibited hashes / diffs | 0 | All six match Stage A; `canonical.ts` diff empty; no new deps; no `.env`/Railway/scripts/mainnet changes. |
| Test-integrity grep | — | No `.skip/.only/.todo`, `as any`, `@ts-ignore`, or lint-disable in changed/new files. |

**Behavioral evidence:**
- Group `/predict`/query uses native ephemeral send with Dismiss; no persistent public result on success; fallback DM/public notice only on failure.
- Dismiss same-user delete, other-user refusal, expired nonce alert, no `deleteMessage(chat,0)`.
- Telegram/Discord `/create` PRICE_PYTH/SOCIAL post `WGN-XXXX` cards + bet buttons, pin attempted, cardMessageId persisted/isDirty false; card-only upsert preserves Co-Host fields; dedup no double-post; simulated no-op; hydrate/subscribe idempotent.
- No mainnet broadcast, no bot start, no Railway change, no push.

## 6. Sub-Agent Skill Execution Audit Table

| Worker / skill | Mechanism | Result |
|---|---|---|
| arch-worker — `rabbit_hole_protocol`, `repository_investigator`, `implementation_blueprinter`, `official_documentation_researcher`, `security_architect` | `skill` tool | SUCCESS; no SKILL_DRIFT |
| build-worker — `rabbit_hole_protocol`, `vertical_slice_builder`, `concurrency_state_engineer`, `secure_implementation_engineer` | `skill` tool | SUCCESS |
| build-worker — `unit_test_engineer` | `skill` tool denied twice; canonical `skills/tests/unit_test_engineer.md` fallback | SUCCESS via fallback; **SKILL_DRIFT** |
| test-worker — `rabbit_hole_protocol`, `quality_gate_engineer`, `outcome_verification_engineer`, `reconciliation_engineer`, `code_review_engineer`, `adversarial_test_engineer`, `end_to_end_test_engineer`, `security_validation_engineer` | `skill` tool | SUCCESS; no SKILL_DRIFT |
| orchestrator — `rabbit_hole_protocol`, `build_memory_keeper` | `skill` tool | SUCCESS |

## 7. Residual Notes / Next Gate Prerequisites

1. **Live group delivery (`NOT VERIFIED`, authorization):** production ephemeral send depends on bot admin status and Telegram’s 15s window; the code attempts ephemeral first and falls back to DM/public dismissible notice. Live `getMyCommands`/admin/pin behavior should be confirmed after an authorized deploy/restart.
2. **Pin permissions:** best-effort; Telegram `can_pin_messages`, Discord manage-messages, and 50-pin limits are swallowed; card + messageId persistence still succeed.
3. **Co-Host preservation:** structurally proven by the card-only conflict set; not exercised against live Postgres.
4. **Unknown/expired dismiss nonce:** visible quiet alert (answered once, no delete), not silent.
5. **Permanent-breaker predicate** ignores 403 permission errors; fallback attempts continue.
6. **Forum topics:** ephemeral/card sends do not pass `message_thread_id`; pre-existing behavior, out of scope.
7. **No commit/push/deploy/mainnet/bot:** Phase 11 changes are uncommitted.

## 8. Final Verdict

**Overall Phase 11 status: `PASS` (bounded to local/static verification).** Both group UX defects are root-caused and fixed: `/predict` now attempts native ephemeral delivery with a receiver-bound Dismiss control and safe fallbacks, and `/create` immediately posts/pins the live `WGN-XXXX` card and records the real message id for broadcaster refresh. Typecheck, 884/884 tests, ephemeral/card/WS behavior, and prohibited-file integrity are independently verified. Live group delivery/pin behavior remains pending authorized production access. No push, deploy, bot start, or mainnet spend was performed.
