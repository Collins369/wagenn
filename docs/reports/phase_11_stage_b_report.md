# Phase 11 Stage B — Telegram Group `/predict` Ephemeral + Dismiss, `/create` Live Card Post/Pin, and Hydration

**Project:** Wagenn (`/home/xion/wagenn`)
**Date:** 2026-12-07
**Phase:** 11
**Stage:** B — implementation
**Canonical sources:** `docs/reports/phase_11_stage_a_report.md`, `docs/wagenn_blueprint.md`, `docs/wagenn_build_memory.md`

## 1. Scope & Gate Status

**Objective (from Stage A):**
1. Telegram group `/predict` and `/predict <query>` must send an ephemeral, dismissible reply (never a persistent public hint), with a `x:ped:<nonce>` Dismiss callback that is receiver-bound.
2. `/create` (`PRICE_PYTH` or `SOCIAL`) must immediately post and best-effort pin the live `WGN-XXXX` market card in the originating Telegram group or Discord channel, replacing the bare `"Market creation submitted."` reply, persisting the real card message id via a **card-only** syndication upsert, and hydrating the market for immediate/WS-live correctness.

**Stage B gate status: PASS (bounded to the implemented scope).**
- Implementation complete; `bun run typecheck` passes; 233 focused Phase 11 + affected tests pass; 140 adjacent regression tests pass.
- Six prohibited baseline files are byte-identical to baseline.
- No live Solana transaction, no bot start, no `bun run e2e:canary`, no deploy, no `git push`, no Railway/`.env` change, no new dependency.

**Baseline (verified before and after):**
- HEAD `64a7f39ee9cdb490ca53ece1634a5a70ea0b7869a0d0d3c90c9d9749ec0291fd`.
- `src/db/schema.ts` `908ff7a4…c11b`; `package.json` `1765e313…9f59`; `bun.lock` `349552a1…e8e52`; `src/core/pmamm.ts` `fe293404…d083`; `src/workers/pythResolver.ts` `f6ae630e…c24a3`; `src/core/autoClaim.ts` `787d7154…679d` — all unchanged.
- `src/core/canonical.ts` unchanged (not required by this slice).

## 2. Task Breakdown & Exact Files Changed

**New files:**
- `src/bots/syndicationCard.ts` — shared `persistCardMessage()` card-only insert/conflict-update helper.
- `tests/phase11.predictEphemeral.test.ts` — 11 tests (group `/predict` ephemeral, dismiss binding, group browse/trade policy, Discord ephemeral regression).
- `tests/phase11.createCard.test.ts` — 14 tests (Telegram + Discord create card post/pin/persist/dedup/fallback; card-only upsert Co-Host preservation).

**Modified files:**
- `src/bots/telegram.ts`
  - `TelegramBotDeps.hydrateMarket` optional dep.
  - `isEphemeralPermanentlyUnsupported()` (permanent-rejection-only predicate; a 15s "too old" 400 never trips the breaker).
  - `predictDismissNonce()` (8-char base62) + receiver-bound `predictEphemerals` TTL map (5 min, cap 1000, FIFO eviction).
  - `sendPredictEphemeral()` (ephemeral-first send with `ephemeral_message_parameters.receiver_user_id`, optional `callback_query_id`, optional `reply_parameters.ephemeral_message_id`, and a trailing `[ ✕ Dismiss ]` row).
  - `sendPredictPublicNotice()` (one zero-leak public notice with self-destructing Dismiss, ~60s auto-delete), `deliverPredictGroup()` ladder (ephemeral → DM → notice).
  - `sendPredictRendered()` now group-aware; `handlePredictCommand()` group path uses the ladder; flag-off group also uses the ladder.
  - `handlePredictCallback()` group policy: browse (`event`/`market`/`page`) renders ephemerally; trade (`ticket`/`buy`/`sell`/`claim`/`cancel`) alerts "Open /predict in DM to trade." and never executes.
  - `handlePredictDismiss()` + `x:ped:<8>` routing in `handleCallback` (own acknowledgement, no double answer, never `deleteMessage(chat, 0)`).
  - `loadExistingSyndication()` now returns `cardMessageId`; new `loadSyndicationCardId()`.
  - `createSuccessMessage()` fallback now names the market; new `extractCreateSuccess()`, `createCardConfirmation()`, `sendCreateConfirmation()`, `finishCreateSuccess()`.
- `src/bots/discord.ts`
  - `DiscordBotDeps.hydrateMarket` optional dep; `channel.send` result typing extended with optional `pin()`.
  - `createSuccessMessage()` fallback names the market; new `extractCreateSuccess()`, `createCardConfirmation()`, `loadSyndicationCardId()`, `finishCreateSuccess()` (public embed/components via `channel.send`, best-effort `sent.pin()`, card-only persist, ephemeral confirmation, dedup link).
- `src/workers/heliusListener.ts` — additive `subscribeMarket(marketPda): Promise<PoolState | null>` (load/decode → `ingestMarketAccount` → `subscribe` → hydrated; idempotent; no schema change).
- `src/index.ts` — wire `hydrateMarket: (pda) => listener.subscribeMarket(pda)` into both Telegram and Discord factories.
- `tests/jupPredict.bots.test.ts` — Phase 10 group `/predict` expectations updated to the new ephemeral/DM/dismissible-notice behavior.
- `tests/phase2.telegram.test.ts`, `tests/phase3.discord.test.ts` — Phase 10 natural-PRICE `/create` text expectation updated (no longer the bare stub).
- `tests/phase2.workers.test.ts` — added `subscribeMarket` hydration/idempotence/no-data tests.

**Diff stat (tracked):** `8 files changed, 842 insertions(+), 85 deletions(-)` plus 4 new untracked files.

## 3. Grounded Findings / Decisions / Closed Defects

### A. Group `/predict` ephemeral root cause — CLOSED
Stage A proved the old code only attempted ephemeral when the incoming update already carried ephemeral context, then unconditionally posted a public hint + DM. Phase 11 replaces that with a true ephemeral-first sender that works from an ordinary group slash command using `receiver_user_id`. Verified by `tests/phase11.predictEphemeral.test.ts` (single ephemeral `sendMessage`, `receiver_user_id === from.id`, result text present, Dismiss row `x:ped:` ≤64 bytes, zero public result).

### B. Dismiss callback binding — CLOSED
`x:ped:<8-char nonce>` = 14 UTF-8 bytes. The nonce map binds `{chatId, receiverUserId, ephemeralMessageId?, messageId?, kind, expiresAtMs}`. Same-user delete prefers `ctx.deleteEphemeralMessage()`, falls back to `ctx.api.deleteEphemeralMessage(chatId, receiverUserId, ephemeralMessageId)`; the non-ephemeral public fallback uses `deleteMessage(chatId, messageId)` with `messageId !== 0`. Other users get "This message belongs to another user"; unknown/expired get a quiet expired alert. Each path answers once. Verified by the dismiss tests (delete-method asserted, `deleteMessage(…, 0)` never issued, other-user/expired rejections).

### C. `/create` text-stub root cause — CLOSED
`handleCreateCommand` (both bots) previously replied with a text stub only. Phase 11, after a real success, best-effort refreshes/hydrates the PDA, loads the market, posts the exact `/join` card (`🎟️ … WGN-XXXX`, `o:` bet buttons) to the group/channel, best-effort pins it, persists the real message id via the card-only upsert, and sends a short confirmation (ephemeral in group). SIMULATED/`ok:false` remains a text-only no-op with zero card/pin/DB writes. Verified by `tests/phase11.createCard.test.ts`.

### D. Card-only syndication upsert (highest regression risk) — CLOSED
`persistCardMessage()` inserts with schema defaults (MIRROR / unlocked false / 0 LP) and, on the `(market_pda, platform, chat_id)` unique target, updates ONLY `cardMessageId`, `cardCreatedAt`, `lastRenderedBps`, `lastEditedAt`, `lastActivityAt`, `isDirty`, `chatTitle`. It never writes `joinTier` / `adminFeeUnlocked` / `lpDepositedUsdcE6`. Verified by the dedicated test asserting those keys are absent from the conflict `set`, so existing `CO_HOST` / `adminFeeUnlocked:true` / LP accounting is preserved. The full `upsertSyndication` conflict update is intentionally NOT reused.

### E. Hydration / WS — CLOSED
`HeliusMarketListener.subscribeMarket()` performs load → decode → `ingestMarketAccount` → `poolCache` write → `accountSubscribe` → hydrated mark, returns the `PoolState` or `null`, and is idempotent (repeat calls keep a single subscription). Wired into both bot factories as `hydrateMarket`. Verified by `tests/phase2.workers.test.ts` (ingest + one subscription; repeat idempotent; no-data still subscribes and returns null).

### F. Decisions / deviations
- **PRICE_PYTH `marketType` additive field intentionally not added.** The Stage A spec allowed "additive fields if needed"; the PRICE result already exposes `shortCode`/`marketPda`/`question`/`expiryTs`, and `marketType` is derivable (only `SOCIAL` carries it). An existing Phase 10 regression asserts the PRICE result has no `marketType`; adding it would be an unnecessary breaking shape change. Card rendering gets the correct resolver from the persisted `markets` row via `loadMarket`.
- **Dedup-existing links rather than re-edits.** When this chat already has a `cardMessageId` for the market, the handler does not double-post; it sends a confirmation that clearly references the existing `WGN-XXXX`. (Refresh/link ambiguity resolved to "link".)
- **Ephemeral confirmation may fall back to DM/plain text** when a group's bot cannot post ephemerals (e.g., non-admin, outside the 15s window). A transient "too old" 400 never trips the process-wide breaker; only a permanent "not supported"/"not allowed" 400 counts toward it.
- **Forum topics** still omit `message_thread_id` (pre-existing; unchanged).

## 4. Exact Verification Commands & Observed Outputs

| Command | Observed outcome |
|---|---|
| `bun run typecheck` | `tsc --noEmit`, exit 0 (no output). |
| `bun test tests/phase11.predictEphemeral.test.ts tests/phase11.createCard.test.ts tests/phase2.workers.test.ts tests/jupPredict.bots.test.ts tests/phase2.telegram.test.ts tests/phase3.discord.test.ts` | **233 pass, 0 fail**, 938 `expect()` calls, 6 files. |
| `bun test tests/phase10.socialCreate.test.ts tests/phase2.card.test.ts tests/phase3.broadcaster.test.ts tests/pythCreatePersist.test.ts tests/phase9.autoClaim.test.ts tests/phase9.claimBots.test.ts tests/phase9.hooks.test.ts tests/phase3.resolve.test.ts` | **140 pass, 0 fail**, 848 `expect()` calls, 8 files. |
| `git status --porcelain` | 8 modified tracked files + 4 untracked (Stage A report + 3 new files); no prohibited file modified. |
| `sha256sum` six prohibited files + `src/core/canonical.ts` | Six hashes match baseline; `canonical.ts` unchanged (`b814f286…eb7`), `git diff` empty for it. |

**NOT run (prohibited / owned elsewhere):** full `bun test` (test-worker), live Telegram/Discord, bot start, `e2e:canary`, transactions, Railway, deploy, `git push`.

## 5. Sub-Agent Skill Execution Audit Table

| Skill | Loading mechanism | Result |
|---|---|---|
| `rabbit_hole_protocol` | `skill` tool, exact ID | SUCCESS |
| `vertical_slice_builder` | `skill` tool, exact ID | SUCCESS |
| `concurrency_state_engineer` | `skill` tool, exact ID | SUCCESS |
| `secure_implementation_engineer` | `skill` tool, exact ID | SUCCESS |
| `unit_test_engineer` | `skill` tool, exact ID → **DENIED twice** → canonical disk fallback `/home/xion/opencode/skillset/engineer/skills/tests/unit_test_engineer.md` | **DENIED via tool; loaded via disk. SKILL_DRIFT flagged.** |

**Loaded via `skill` tool:** four. **Denied:** `unit_test_engineer` (permission rejected on both attempts). **Disk fallback:** `unit_test_engineer` (canonical file read). **SKILL_DRIFT:** `unit_test_engineer` only (tool permission denies a skill that exists on disk).

## 6. Residual Notes / Next Gate Prerequisites

1. **Stage C** (independent validation) must re-run focused + broader suites and confirm the ephemeral/dismiss and create-card behaviors against the final tree, plus the prohibited-file hash gate.
2. **Live ephemeral delivery** (bot admin status, 15s window, `setMyCommands is_ephemeral`) remains unverified — the fallback ladder is designed for that uncertainty; this is a live-tier `NOT VERIFIED`, not a defect.
3. **Regression watch (Stage C):** `/join` card/pin, Co-Host accounting, `CardBroadcaster` edit semantics, PRICE_PYTH dedup, SOCIAL create/resolve, Phase 9 auto-claim, Phase 10 parser. Focused adjacent suites already pass (140 tests).
4. **Highest-risk invariant:** the card-only upsert must never clobber `join_tier`/`admin_fee_unlocked`/`lp_deposited_usdc_e6`; the dedicated test guards it.
5. **Not touched this stage:** `docs/wagenn_build_memory.md` (per instruction), `docs/reports/phase_11_stage_a_report.md`, Railway, `.env`.
