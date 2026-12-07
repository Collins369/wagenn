# Phase 11 Stage A — Telegram Group `/predict` Ephemeral + `/create` Live Card: Root Cause + Spec

**Project:** Wagenn (`/home/xion/wagenn`)
**Date:** 2026-12-07
**Phase:** 11
**Stage:** A — read-only root-cause investigation and implementation specification
**Author of record:** Flash-Orchestrator, synthesized from `arch-worker` evidence (arch-worker did not write this file)
**Canonical sources:** `docs/wagenn_blueprint.md`, `docs/TASK.md`, `docs/wagenn_build_memory.md`

## 1. Scope & Gate Status

**Objective:** Fix two live Railway group-UX defects:
1. Telegram group `/predict` and `/predict <query>` must send an ephemeral, dismissible reply instead of a persistent public hint.
2. `/create` (`PRICE_PYTH` or `SOCIAL`) must immediately post and best-effort pin the live `WGN-XXXX` market card with bet buttons in the originating Telegram group or Discord channel, replacing the bare `"Market creation submitted."` reply.

**Stage A gate status: PASS** (read-only specification; no implementation or test execution).

**Baseline (PROVEN):**
- HEAD `64a7f39ee9cdb490ca53ece1634a5a70ea0b7869a0d0d3c90c9d9749ec0291fd` (`main`), clean tree, no uncommitted changes.
- Prohibited-file SHA-256 baseline:
  - `src/db/schema.ts` `908ff7a497e98a77a837405dd1ae8388ab2328e937940306b146a9738fe5c11b`
  - `package.json` `1765e3131180564658a834eddb7fe49de7496de25c627300598bc0888a7c9f59`
  - `bun.lock` `349552a1969942778d2f3d9a3025dd1537a79c6d626d22dfe68ee462953e8e52`
  - `src/core/pmamm.ts` `fe29340457097844fc133097f37d1d96c113291c33885708387fcc973cdfd083`
  - `src/workers/pythResolver.ts` `f6ae630e08c7dd77808d4065cc1ae673647d06075dfa8da4bb331e060b9c24a3`
  - `src/core/autoClaim.ts` `787d71549ee218840d7f72361e331c1c6da317fa55aea94abe44863e6ee0679d`

**Phase 10 behavior disclosure:** the public hint and text-only create success were deliberate Phase 10 fallbacks, not accidental regressions. Phase 11 changes those expectations and must not be described as a pure bug fix.

## 2. Task Breakdown & Exact Files Changed

**Files changed by Stage A: NONE.** Read-only investigation only.

**Planned Stage B file set:**
- `src/bots/telegram.ts` — ephemeral group `/predict`, dismiss callback/store, fallback ladder, group callback policy; `/create` card post/pin/persist; `persistCardMessage`; card-id-aware syndication lookup; `hydrateMarket` dep.
- `src/bots/discord.ts` — `/create` card post/pin/persist/dedup; `hydrateMarket` dep; pin typing.
- `src/workers/heliusListener.ts` — additive `subscribeMarket()` for immediate poolCache ingest + WS subscription.
- `src/index.ts` — wire `hydrateMarket` into both bot factories.
- Tests: update Phase 10 `/predict`/`/create` expectations; add `tests/phase11.predictEphemeral.test.ts`, `tests/phase11.createCard.test.ts`; extend `tests/phase2.workers.test.ts`.
- Reports: `phase_11_stage_b_report.md`, `phase_11_stage_c_report.md`, `phase_11_report.md`; memory append at completion.

**Prohibited/untouched:** `src/db/schema.ts`, `package.json`, `bun.lock`, `src/core/pmamm.ts`, `src/workers/pythResolver.ts`, `src/core/autoClaim.ts`, Railway, `.env`.

## 3. Grounded Findings / Decisions / Closed Defects

### A. `/predict` public-hint root cause (PROVEN)
- `handlePredictCommand` (`telegram.ts:2501-2550`) attempts ephemeral only when `hasPredictEphemeralContext(ctx)` is true (`telegram.ts:2404-2412`, gate at `:2543`). That helper requires `ctx.message.ephemeral_message_id` or `ctx.callbackQuery.message.ephemeral_message_id`.
- An ordinary group `/predict` has no such context, so execution always reaches the unconditional fallback at `:2548-2549`: `sendPredictGroupHint(...)` (public, persistent `ctx.api.sendMessage`, `:2464-2479`) plus a DM.
- `sendEphemeral` (`:462-508`), the only helper that owns `ephemeralBreakerTripped` and the zero-leak fallback, requires `ctx.callbackQuery` (`:467-469`) and is unreachable from a slash command.
- `sendPredictRendered` uses `ctx.reply` (`:2318-2328`), so group callback results are public too.
- Why real updates lack ephemeral context is STRONGLY_SUPPORTED: the deployed server may have accepted the `setMyCommands` fallback without `is_ephemeral` (`:4743-4777`) or the bot may be a non-admin; live `getMyCommands`/admin status was not authorized.

**Disposition:** CLOSED (code path proven).

### B. Platform semantics (grounded)
- Installed `@grammyjs/types@5.2.0`/`grammy@1.48.0` support `sendMessage.ephemeral_message_parameters` with `receiver_user_id`, `callback_query_id`, `replace_callback_query_message`, alongside `reply_markup` (`message.d.ts:1577-1588`; `methods.d.ts:90`).
- Ephemeral messages return `Message.ephemeral_message_id` with `message_id === 0`; callback queries on them carry `ephemeral_message_id` (`message.d.ts:35-38`).
- `deleteEphemeralMessage` requires `{chat_id, receiver_user_id, ephemeral_message_id}` (`methods.d.ts:1969-1980`). Never call `deleteMessage(chat, 0)`.
- Official Bot API: any bot may send an ephemeral message within 15 seconds of an eligible incoming action using `callback_query_id` or `reply_parameters.ephemeral_message_id`; a chat-admin bot may send at any time using `receiver_user_id`. Delivery is never guaranteed.
- `is_ephemeral` is a valid `BotCommand` field (`manage.d.ts:1036`); the Phase 10 `setMyCommands` fallback may strip it.

### C. `/create` text-stub root cause (PROVEN)
- Telegram `handleCreateCommand` (`:3526-3568`) calls `authority.createMarket(...)` then only `ctx.reply(createSuccessMessage(result))` (`:3560`); PRICE_PYTH maps to `"Market creation submitted."` (`:3510`).
- Discord `handleCreateCommand` (`:1747-1798`) does the same text-only `replyEphemeral` (`:1787`, fallback at `:1732`).
- `authorityOps` persists an ORIGIN/MIRROR `group_syndications` row with `isDirty:true` and no `card_message_id` (`:503-540`, `:743-750`, `:983-990`).
- `CardBroadcaster.process` returns `"skipped"` for every row without a `cardMessageId` (`cardBroadcaster.ts:516`). It is an editor only; no create path posts a card.

**Disposition:** CLOSED (code path proven).

### D. Decisions
1. **Ephemeral-first group `/predict`**: attempt `sendMessage` with `ephemeral_message_parameters.receiver_user_id` (and `reply_parameters.ephemeral_message_id` when the incoming update is ephemeral), with `[ ✕ Dismiss ]` inline button. On unsupported/rejected ephemeral, try DM; only if DM also fails, send one public notice with Dismiss and auto-delete. Never put prediction results in a persistent public message.
2. **Dismiss callback**: `x:ped:<8-char nonce>` = 14 UTF-8 bytes ≤64. In-memory receiver-bound TTL store; delete via `ctx.deleteEphemeralMessage()` (preferred) or `deleteEphemeralMessage(chat, receiver, eid)`; fallback `deleteMessage` only for non-ephemeral `messageId !== 0`; reject other users; answer the callback without error.
3. **Group browsing vs trading**: group callbacks may browse (`event`/`market`/`page`) ephemerally; `ticket`/`buy`/`sell`/`claim`/`cancel` remain DM-only with a clear alert. Preserve zero-leak.
4. **`/create` card sequence** (Telegram and Discord): after a successful create, load the market, render the exact `/join` card (`WGN-XXXX`, bet buttons), send it to the originating group/channel, best-effort pin, persist the real `group_syndications.card_message_id` via a **card-only** upsert (do not clobber `join_tier`, `admin_fee_unlocked`, `lp_deposited_usdc_e6`), and keep a short confirmation (ephemeral in group).
5. **Dedup existing PRICE_PYTH**: if the canonical market already exists, post/link its existing card with the existing `WGN-XXXX` code; if this chat already has a card for that market, refresh/link instead of double-posting.
6. **Simulated/dry-run**: `ok:false, code:"SIMULATED"` → no card, no pin, no syndication/messageId write; keep the clear simulated/guard text.
7. **Hydration**: add `HeliusMarketListener.subscribeMarket(marketPda)` (`loadData` → decode → `ingestMarketAccount` → `subscribe` → mark hydrated) and wire `hydrateMarket` into both bot factories; also call the existing `refreshMarketState` for a one-shot poolCache read. This makes the new card correct immediately and WS-live without a restart.
8. **Pin best-effort**: swallow Telegram `can_pin_messages`/Discord permission and 50-pin errors; card/persistence still succeed.

### E. Exact `/join` sequence to reuse
- Telegram (`:4321-4454`): load market → resolve tier → load existing syndication → pre-insert syndication → `buildCardModelForChat` → `sendCard` (posts + best-effort silent pin) → conflict-update syndication with `cardMessageId`, `cardCreatedAt`, `lastRenderedBps`, `lastEditedAt`, `isDirty:false`.
- Discord (`:2277-2358`): `buildDiscordModel` + `renderDiscordMarketCard` → public `channel.send({embeds, components})` → insert/conflict-update syndication with real `cardMessageId` → ephemeral status. Phase 11 adds best-effort pin.

### F. Risks / edge cases
- Ephemeral 400 must not be mistaken for a permanent breaker trip; do not classify the 15-second window error as “unsupported” in a way that disables ephemerals process-wide.
- `message_id === 0` for ephemeral callbacks — never `deleteMessage(chat, 0)`.
- Nonce TTL/capacity eviction; expired taps get a quiet alert.
- Pin permission/50-pin cap; swallow errors.
- Card-only syndication upsert is the highest regression risk; do not reuse the full `upsertSyndication` conflict update and reset Co-Host fields.
- Dedup existing market must not double-post in the same chat.
- WS race: `refreshMarketState` alone does not add the PDA to the listener; `subscribeMarket` is needed for live tracking.
- Forum topics: ephemeral/card sends do not pass `message_thread_id`; pre-existing behavior, note only.
- SOCIAL double-create remains pre-existing (no idempotency key, no dedup); out of scope.
- `/create` remains operator-gated.

## 4. Exact Verification Commands & Observed Outputs

Read-only commands run by `arch-worker`:

| Command | Observed outcome |
|---|---|
| `pwd`; `git rev-parse --show-toplevel`; `git worktree list` | `/home/xion/wagenn`; single worktree `64a7f39 [main]`. |
| `git rev-parse HEAD` | `64a7f39ee9cdb490ca53ece1634a5a70ea0b7869a0d0d3c90c9d9749ec0291fd`. |
| `git status --porcelain`; `git diff --stat` | Empty; clean. |
| `sha256sum` six prohibited files | Matches §1. |
| `rg`/`sed` reads of Telegram/Discord/authorityOps/cardRenderer/cardBroadcaster/heliusListener/index/poolCache/schema/types | Evidence cited in §3. |
| Official Bot API 10.3 + installed grammY types | Ephemeral semantics in §3.B. |
| Byte proof | `x:ped:Ab3dE6gH` = 14 bytes; `j:Ab3dE6gH` = 10 bytes. |

**NOT run (prohibited this stage):** `bun test`, `bun run typecheck`, bot start, live Telegram/Discord calls, transactions, Railway. Typecheck/test baseline remains unverified until Stage B/C.

## 5. Sub-Agent Skill Execution Audit Table

| Skill | Loading mechanism | Result |
|---|---|---|
| `rabbit_hole_protocol` | `skill` tool, exact ID | SUCCESS |
| `repository_investigator` | `skill` tool, exact ID | SUCCESS |
| `implementation_blueprinter` | `skill` tool, exact ID | SUCCESS |
| `official_documentation_researcher` | `skill` tool, exact ID | SUCCESS |
| `security_architect` | `skill` tool, exact ID | SUCCESS |

**Loaded via `skill` tool:** all five. **Denied:** none. **Disk fallback:** none.
**Missing/skipped:** none. **SKILL_DRIFT:** none.

## 6. Residual Notes / Next Gate Prerequisites

1. **Stage B** must implement the Telegram ephemeral/dismiss path, the Telegram/Discord create card/pin/persist path, the card-only syndication upsert, and the `subscribeMarket` hydration, then update Phase 10 expectations and add Phase 11 tests.
2. **Live ephemeral delivery** (bot admin status, `getMyCommands`, 15s window) remains unverified; the fallback ladder is designed for that uncertainty.
3. **Do not regress** `/join` card/pin, Co-Host accounting, broadcaster edits, PRICE_PYTH dedup, SOCIAL create/resolve, or Phase 9 auto-claim.
4. **Highest regression risk:** using the full `upsertSyndication` conflict update would reset `join_tier`/`admin_fee_unlocked`/`lp_deposited_usdc_e6`; use a card-only upsert.
5. **Stage A verdict: PASS** — root causes proven from source, platform semantics grounded, and executable spec delivered; no files changed and no live action performed.
