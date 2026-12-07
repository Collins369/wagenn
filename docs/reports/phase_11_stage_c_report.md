# Phase 11 Stage C — Independent Validation of Telegram `/predict` Ephemeral+Dismiss and `/create` Live Card

**Project:** Wagenn (`/home/xion/wagenn`)
**Date:** 2026-12-07
**Phase:** 11
**Stage:** C — independent test & verification (test-worker)
**Canonical sources:** `docs/reports/phase_11_stage_a_report.md`, `docs/reports/phase_11_stage_b_report.md`, actual working tree.
**Independence note:** This report is written by the independent test-worker. The Stage B implementer report was NOT trusted; every claim below is grounded in the actual working tree, hashes, command output, and source inspection performed this session.

---

## 1. Scope & Gate Status

**Objective verified:** the two Phase 11 live group-UX defects:
1. Telegram group `/predict` and `/predict <query>` must deliver an **ephemeral, dismissible, receiver-bound** reply (never a persistent public result), with a fallback ladder ephemeral → DM → one dismissible auto-deleting public notice.
2. `/create` (`PRICE_PYTH` or `SOCIAL`) must immediately **post + best-effort pin** the live `WGN-XXXX` `/join` card in the originating Telegram group / Discord channel, persist the real `card_message_id` via a **card-only** syndication upsert (never clobbering Co-Host/LP/admin-fee), hydrate/subscribe the new market, and never answer a real create with only `"Market creation submitted."`.

**STAGE_C_GATE: PASS (bounded to the tested scope).**
All required gates ran and passed: `bun run typecheck` exit 0; full `bun test` 884 pass / 0 fail; focused set 68 pass / 0 fail; six prohibited baseline hashes + `canonical.ts` byte-identical; diff scope clean; ephemeral/dismiss and create-card behaviors independently reviewed against tests; test-integrity checks confirm assertions were strengthened, not weakened; no live/consequential action was taken.

**Independence/reconciliation verdict:** the Stage B report's factual gate claims (typecheck pass; focused/adjacent suites green; prohibited files unchanged; no new deps; no live action) are **consistent** with what this session independently observed. No contradiction between the Stage B narrative and the actual tree was found.

**Note on authority:** Even though this stage gate is `PASS`, overall task acceptance is the orchestrator's authority and is NOT declared here.

---

## 2. Task Breakdown & Exact Files Verified

**Inspected artifacts (actual working tree; HEAD `64a7f39ee9cdb490ca53ece1634a5a70ea0b7869a0d0d3c90c9d9749ec0291fd`, branch `main`):**

New files:
- `src/bots/syndicationCard.ts` (72 lines) — `persistCardMessage()` card-only insert/conflict-update.
- `tests/phase11.predictEphemeral.test.ts` — 11 tests.
- `tests/phase11.createCard.test.ts` — 14 tests.

Modified tracked files (8):
- `src/bots/telegram.ts` — ephemeral sender/dismiss store/ladder, group callback policy, `/create` card post/pin/persist, `hydrateMarket` dep, `createFailureMessage`/`createSuccessMessage`/`extractCreateSuccess`/`createCardConfirmation`/`sendCreateConfirmation`/`finishCreateSuccess`.
- `src/bots/discord.ts` — `/create` card post/pin/persist/dedup, `hydrateMarket` dep, `sent.pin()` typing.
- `src/workers/heliusListener.ts` — additive `subscribeMarket()`.
- `src/index.ts` — wires `hydrateMarket: (pda) => listener.subscribeMarket(pda)` into both factories.
- `tests/jupPredict.bots.test.ts` — Phase 10 group `/predict` expectations updated to ephemeral.
- `tests/phase2.telegram.test.ts`, `tests/phase3.discord.test.ts` — natural-PRICE `/create` text expectation updated (no bare stub).
- `tests/phase2.workers.test.ts` — +3 `subscribeMarket` hydration/idempotence/no-data tests.

Untracked (not mine, present before this stage): `docs/reports/phase_11_stage_a_report.md`, `docs/reports/phase_11_stage_b_report.md`. Untracked from Stage B: `src/bots/syndicationCard.ts`, `tests/phase11.createCard.test.ts`, `tests/phase11.predictEphemeral.test.ts`.

**Files written by this stage:** `docs/reports/phase_11_stage_c_report.md` only. No source/test/config edits.

---

## 3. Grounded Findings / Decisions / Closed Defects (independently confirmed)

### 3.1 `/predict` ephemeral + dismiss — CLOSED
- `handlePredictCommand` (`telegram.ts:2681`) builds `rendered`, then for private chats replies directly, and for groups calls `deliverPredictGroup` (`:2650`). `deliverPredictGroup` = `sendPredictEphemeral` → `sendPredictDm` → `sendPredictPublicNotice`.
- `sendPredictEphemeral` (`:2515`–`2579`) sends a native `sendMessage` with `ephemeral_message_parameters.receiver_user_id = from.id`; when the incoming update is a callback it adds `callback_query_id` + `replace_callback_query_message:false`; when an incoming `ephemeral_message_id` exists it adds `reply_parameters.ephemeral_message_id`. It appends a final `[ ✕ Dismiss ]` row bound to `x:ped:<8 base62>` (14 UTF-8 bytes ≤64; verified `x:ped:Ab3dE6gH` = 14 bytes). On success it stores a receiver-bound TTL entry. On failure it returns `null` (no public leak here); the ladder then tries DM, then one generic public notice.
- `sendPredictPublicNotice` (`:2615`) posts a single generic (no-results) notice with a Dismiss button, records `message_id`, and schedules a 60 s auto-delete via `deleteMessage`.
- `handlePredictDismiss` (`:3049`): unknown nonce → alert; wrong user → `"This message belongs to another user"` with no delete; expired → delete entry + expired alert; same user ephemeral → `ctx.deleteEphemeralMessage()` then explicit `api.deleteEphemeralMessage(chatId, receiver, eid)` fallback; public fallback → `deleteMessage(chatId, messageId)` guarded by `messageId != null && messageId !== 0`. Answers exactly once; routed from `handleCallback`'s `x:` namespace BEFORE the generic `answerQuiet`, then `return` (no double answer) — `telegram.ts:3247`–`3252`.
- Group callback policy (`:3133`–`3155`): `event`/`market`/`page` stay ephemeral; every trade action (`ticket`/`buy`/`sell`/`claim`/`cancel`) hits `showAlert("Open /predict in DM to trade.")` and returns without executing.
- Old persistent-public helpers (`sendPredictGroupHint`, `sendPredictRenderedEphemeral`, `hasPredictEphemeralContext`, `"Prediction browsing is in a private chat"`) — grep confirms **removed**.
- Discord `/predict` remains `MessageFlags.Ephemeral` (test asserts defer + reply/edit flags = 64).

### 3.2 `/create` live card / pin / persist / hydration — CLOSED
- Telegram `handleCreateCommand` (`:3854`): operator gate, then `createFailureMessage(result)` guard (SIMULATED/`ok:false` → text-only, no card/pin/write), then `finishCreateSuccess`.
- `finishCreateSuccess` (`:3920`+): `extractCreateSuccess` (requires `ok===true` + string `shortCode` + string `marketPda`); calls `deps.refreshMarketState` and `deps.hydrateMarket` (both best-effort); private → text; else `loadSyndicationCardId` dedup → existing card => link confirmation (no double-post); else `loadMarket(shortCode)` → `buildCardModelForChat` → `sendCard` (public card + best-effort silent `pinChatMessage`) → `persistCardMessage` with real message id and `isDirty:false` → ephemeral confirmation via `sendCreateConfirmation`.
- `sendCard` (`:783`) generates the exact `/join` card (`renderCard`, `🎟️ … WGN-XXXX`, `o:` bet buttons), sends with `reply_markup`, and best-effort pins only for non-private chats (`pinChatMessage` error swallowed).
- Discord `handleCreateCommand` (`discord.ts:1845`): same failure guard, `finishCreateSuccess` posts `channel.send({embeds, components})` (public), best-effort `sent.pin()` (errors swallowed), `persistCardMessage` with real id, ephemeral confirmation; dedup and channel-send failure are safe.
- `persistCardMessage` (`syndicationCard.ts`): insert with schema defaults; `onConflictDoUpdate` target `(marketPda, platform, chatId)` sets ONLY `cardMessageId, cardCreatedAt, lastRenderedBps, lastEditedAt, lastActivityAt, isDirty, chatTitle?` — **never** `joinTier` / `adminFeeUnlocked` / `lpDepositedUsdcE6`. Confirmed against `schema.ts:144`–`190` that all omitted NOT NULL columns have DB defaults (`join_tier MIRROR`, `admin_fee_unlocked false`, `lp_deposited_usdc_e6 0`, `volume_usdc_e6 0`, `is_dirty false`, `last_activity_at now()`, `id random`), so the insert is DB-valid and Co-Host rows are preserved on conflict.
- `HeliusMarketListener.subscribeMarket` (`heliusListener.ts:448`): `loadData` → `decodeMarketAccountData` → `ingest` (poolCache + `syncedMarkets`) → `subscribe` (idempotent: returns early if PDA already subscribed) → mark synced; returns `PoolState|null`. Wired into **both** factories in `index.ts` (`:854`, `:970`).
- No `"Market creation submitted."`-only success remains for group/channel: `createSuccessMessage` now names the code for `ok:true` results; card path sends `createCardConfirmation`; tests assert the exact stub is never the sole reply.

### 3.3 Test integrity — NOT weakened
- `tests/jupPredict.bots.test.ts`: old "public hint + DM" assertions were replaced by stronger ephemeral assertions (single ephemeral, `receiver_user_id`, Dismiss `x:ped:<8>`, ≤64 bytes, zero public sends, zero DM); the DM-failure case now requires `failEphemeral:true` and asserts exactly one zero-leak dismissible notice.
- `tests/phase2.telegram.test.ts` / `tests/phase3.discord.test.ts`: the bare `"Market creation submitted."` expectation was replaced by "names the market" + explicit `not.toContain/not.toBe(stub)`.
- New tests assert card content/`o:` buttons, pin attempt, real `cardMessageId`, `isDirty:false`, dedup-no-double-post, simulated no-op, safe fallbacks, and the Co-Host-preservation conflict-set shape.

### 3.4 Non-blocking observations (disclosed, not defects)
- **Unknown/expired nonce is an *alert*, not literally silent.** `handlePredictDismiss` uses `showAlert` (answerCallbackQuery `show_alert:true`) for unknown/expired. This satisfies "answered exactly once, no crash, no delete" but is a visible alert rather than a silent no-op. Low severity; matches Stage A intent ("quiet alert").
- **Permanent-breaker predicate is narrow.** `isEphemeralPermanentlyUnsupported` only counts HTTP 400 with description containing "ephemeral" + "not supported|not allowed"; a 403 permission error would not trip the process-wide breaker, so each send retries then falls back. Correctness-preserving (ladder still works every time); only a minor redundant-attempt nuance. Not blocking.
- **No live tier / real DB.** Card-only upsert Co-Host preservation is proven at the code-shape + schema-default level (fake DB records the `set` object; no key omission → Drizzle emits a card-only UPDATE). Not executed against real Postgres. This is an intentional, disclosed evidence-tier limitation, not a defect.

---

## 4. Exact Verification Commands & Observed Outputs

All commands run in `/home/xion/wagenn`, bun 1.4.5, this session. No source/test/config was modified by this stage.

| # | Command | Observed outcome |
|---|---|---|
| 1 | `git rev-parse HEAD` | `64a7f39ee9cdb490ca53ece1634a5a70ea0b7869a0d0d3c90c9d9749ec0291fd` (`main`) |
| 2 | `git status --porcelain` | 8 modified tracked (`discord.ts`, `telegram.ts`, `index.ts`, `heliusListener.ts`, 4 test files) + 5 untracked (`phase_11_stage_a/b` reports, `syndicationCard.ts`, 2 phase11 tests) |
| 3 | `git diff --stat` | `8 files changed, 840 insertions(+), 85 deletions(-)` |
| 4 | `sha256sum src/db/schema.ts package.json bun.lock src/core/pmamm.ts src/workers/pythResolver.ts src/core/autoClaim.ts src/core/canonical.ts` | schema `908ff7a4…c11b`; package `1765e313…9f59`; bun.lock `349552a1…e8e52`; pmamm `fe293404…d083`; pythResolver `f6ae630e…c24a3`; autoClaim `787d7154…679d` — all match Stage A baseline. canonical `b814f286…eb7`; `git diff -- src/core/canonical.ts` **empty** |
| 5 | `bun run typecheck` (`tsc --noEmit`) | **exit 0**, no diagnostics |
| 6 | `bun test` (FULL, no filter) | **884 pass, 0 fail, 5076 `expect()` calls, 31 files, 3.22 s, exit 0** |
| 7 | `bun test tests/phase11.predictEphemeral.test.ts tests/phase11.createCard.test.ts tests/phase2.workers.test.ts` | **68 pass, 0 fail, 250 `expect()` calls, 3 files, 1472 ms, exit 0** |
| 8 | per-file: `phase11.predictEphemeral` / `phase11.createCard` / `phase2.workers` / `jupPredict.bots` | 11 / 14 / 43 / 30 tests, all 0 fail |
| 9 | `ls tests/*.test.ts \| wc -l` | `31` — full run covered every test file |
| 10 | guardrail grep (`\.skip(\|\.only(\|\.todo(\|@ts-ignore\|@ts-nocheck\|eslint-disable\|as any`) over new+changed files | **NO MATCHES** |
| 11 | prohibited-path grep in `git diff` (`.env`, `railway`, `mainnet`, `e2e:canary`, `git push`, `scripts/`) | Only match = test WS fixture `wss://mainnet.helius-rpc.com/?api-key=test` in `tests/phase2.workers.test.ts` (FakeSocket; no network). No `.env`/Railway/push/scripts/mainnet-tx change |
| 12 | `git diff --stat -- package.json bun.lock` | empty (no dependency/lock change) |
| 13 | byte proof | `x:ped:Ab3dE6gH` = 14 UTF-8 bytes (≤64) |

**Commands NOT run (prohibited by task):** live Telegram/Discord calls, bot start, `bun run e2e:canary`, Solana mainnet transactions, Railway, `git push`, package/schema changes.

---

## 5. Sub-Agent Skill Execution Audit Table

All eight requested skills were loaded by exact ID through the OpenCode `skill` tool on Turn 1. No denials, no canonical-disk fallback, no `SKILL_DRIFT`, none skipped.

| Skill | Loading mechanism | Result |
|---|---|---|
| `rabbit_hole_protocol` | `skill` tool, exact ID | SUCCESS |
| `quality_gate_engineer` | `skill` tool, exact ID | SUCCESS |
| `outcome_verification_engineer` | `skill` tool, exact ID | SUCCESS |
| `reconciliation_engineer` | `skill` tool, exact ID | SUCCESS |
| `code_review_engineer` | `skill` tool, exact ID | SUCCESS |
| `adversarial_test_engineer` | `skill` tool, exact ID | SUCCESS |
| `end_to_end_test_engineer` | `skill` tool, exact ID | SUCCESS |
| `security_validation_engineer` | `skill` tool, exact ID | SUCCESS |

**Loaded via `skill` tool:** 8/8. **Denied:** none. **Canonical-disk fallback:** none. **Missing/skipped:** none. **SKILL_DRIFT:** none.

---

## 6. Residual Notes / Next Gate Prerequisites

1. **Live-tier verification remains NOT VERIFIED (not a defect):** native ephemeral delivery depends on bot admin status / `setMyCommands is_ephemeral` / the 15-second window. The implementation deliberately provides the ephemeral → DM → dismissible-public-notice ladder for this uncertainty. Authorized live smoke testing would be the only way to raise this evidence tier; it was out of scope here.
2. **Real-DB integration not exercised:** the card-only upsert is validated structurally (conflict `set` omits Co-Host/LP/admin-fee keys; all omitted columns have DB defaults per `schema.ts`). A Postgres-backed integration test would strengthen this but was not available/authorized at $0.
3. **Minor, non-blocking:** unknown/expired nonce surfaces a visible alert (answered once, no delete) rather than a silent no-op; `isEphemeralPermanentlyUnsupported` does not count 403 permission errors toward the breaker (each attempt still falls back correctly).
4. **Regression watch already green:** `/join` card/pin, Co-Host accounting, broadcaster edits, PRICE_PYTH dedup, SOCIAL create/resolve, Phase 9 auto-claim — full suite (884) and the update of Phase 10 expectations passed with 0 failures.
5. **No fix list required** — no blocking findings. If the orchestrator wants to raise the evidence tier, the smallest next action is an authorized non-production Telegram test-group ephemeral smoke run plus a Postgres integration test for `persistCardMessage`.

---

**STAGE_C_GATE: PASS**
(Bounded to the tested scope. Overall task acceptance remains the orchestrator's authority.)
