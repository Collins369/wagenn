# Phase 10 Stage A — Live `/predict` Silence & Natural `/create` Syntax: Root Cause + Spec

**Project:** Wagenn (`/home/xion/wagenn`)
**Date:** 2026-12-07
**Phase:** 10
**Stage:** A — read-only root-cause investigation and implementation specification
**Author of record:** Flash-Orchestrator, synthesized from `arch-worker` evidence (arch-worker did not write this file)
**Canonical sources:** `docs/wagenn_blueprint.md`, `docs/TASK.md`, `docs/wagenn_build_memory.md`

## 1. Scope & Gate Status

**Objective:**
1. Fix the live Railway UX defect where Telegram `/predict` and `/predict <query>` produced zero reply and zero error logs, and `/predict` was missing from Telegram's command menu despite `jupPredictEnabled: true`.
2. Upgrade `/create` PRICE_PYTH to accept natural chat syntax and short expiries while preserving the legacy five-token form; preserve SOCIAL `/create` with zero routing ambiguity.

**Resolved user decisions:**
- **SOCIAL `/create` is implemented end-to-end** (on-chain create + DB persistence + resolver metadata). It did not exist in the current tree; this is an approved scope expansion.
- **The canonical expiry guard is unchanged** (`assertExpirySanity` keeps `expiryTs > now + 300`). The natural-syntax practical minimum is therefore **6m**; `in 5m` returns a clear error. `src/core/canonical.ts` is untouched.
- **SOCIAL uses `markets.canonicalHash = NULL`** (nullable unique; canary precedent). SOCIAL is not deduped; each create gets its own market/short code. A future SOCIAL hash would require a schema change, which is prohibited here.

**Stage A gate status: PASS** (specification only; no implementation or test execution).

**Baseline (PROVEN):**
- HEAD `9fff8e9dfefd2cf9019890030f3f91733997b24f35519f59a6efcf2f8ecab36c` (`feat: background auto-payout … DM /portfolio fail-safe claim`); clean working tree, no uncommitted Phase 9 changes (Phase 9 is committed).
- Prohibited-file SHA-256 baseline:
  - `src/db/schema.ts` `908ff7a497e98a77a837405dd1ae8388ab2328e937940306b146a9738fe5c11b`
  - `package.json` `1765e3131180564658a834eddb7fe49de7496de25c627300598bc0888a7c9f59`
  - `bun.lock` `349552a1969942778d2f3d9a3025dd1537a79c6d626d22dfe68ee462953e8e52`
  - `src/core/pmamm.ts` `fe29340457097844fc133097f37d1d96c113291c33885708387fcc973cdfd083`
  - `src/workers/pythResolver.ts` `f6ae630e08c7dd77808d4065cc1ae673647d06075dfa8da4bb331e060b9c24a3`
  - `src/core/autoClaim.ts` `787d71549ee218840d7f72361e331c1c6da317fa55aea94abe44863e6ee0679d`

## 2. Task Breakdown & Exact Files Changed

**Files changed by Stage A: NONE.** Read-only investigation only.

**Approved Stage B file set:**
- `src/core/pythCreateSpec.ts` — `classifyCreateSpec`, `parseSocialCreateSpec`, natural PRICE_PYTH grammar, duration/time helpers, `truncateUtf8`, typed errors, deterministic `nowSecs`.
- `src/bots/authorityOps.ts` — `createMarketFromSpec` dispatcher; `createSocialMarketFromSpec` (on-chain create + gated DB persistence + syndication); keep `createPythMarketFromSpec` behavior compatible.
- `src/index.ts` — call the dispatcher; boot-time Telegram command registration; optional Discord includePredict alignment.
- `src/bots/telegram.ts` — observable group `/predict` fallback, non-silent DM/error logging, exported/retryable `registerCommands`, `setMyCommands` 400 fallback, SOCIAL success/usage text.
- `src/bots/discord.ts` — SOCIAL success/usage text; optional prediction-registration alignment/logging.
- Tests: `tests/pythCreateSpec.test.ts`, `tests/pythCreatePersist.test.ts`, `tests/phase2.telegram.test.ts`, `tests/phase3.discord.test.ts`, `tests/jupPredict.bots.test.ts`, and a new `tests/phase10.socialCreate.test.ts`.
- `docs/reports/phase_10_stage_b_report.md`, `phase_10_stage_c_report.md`, `phase_10_report.md`; memory append at completion.

**Prohibited/untouched:** `src/db/schema.ts`, `package.json`, `bun.lock`, `src/core/pmamm.ts`, `src/workers/pythResolver.ts`, `src/core/autoClaim.ts`, `src/core/canonical.ts`, `.env`, Railway.

## 3. Grounded Findings / Decisions / Closed Defects

### A. `/predict` root cause (PROVEN by code inspection)

| Hypothesis | Verdict | Evidence |
|---|---|---|
| `prediction` omitted from Telegram/Discord deps | **FALSE** | `src/index.ts:634-646` constructs the service and logs `Jupiter Prediction enabled`; `:655` passes it to Telegram; `:1095` passes it to Discord; `claimWinnings` is a separate key. |
| `bot.catch` missing in webhook mode | **FALSE** | Installed unconditionally at `src/bots/telegram.ts:4517-4527`; grammY `webhookCallback` awaits `handleUpdate`. |
| `BotCommand.is_ephemeral` invalid for `setMyCommands` | **FALSE** | `@grammyjs/types/manage.d.ts:1030-1037` defines `is_ephemeral?: boolean`; official Bot API supports ephemeral commands. |
| Group `/predict` diverted to DM with swallowed failure | **TRUE — primary silence cause** | `telegram.ts:2402-2405`: non-private chat → `sendDm(...)`, then `return`; `sendDm` (`:424-432`) catches and silently ignores DM delivery failure. Zero in-chat reply, zero `bot.catch` log. |
| Telegram privacy mode prevents bare group command delivery | **TRUE contributing condition (documented)** | Bot FAQ: privacy mode is ON by default unless the bot is an admin; bare `/predict` may never reach the bot. Live state unverified (`getMe`/`getMyCommands` not authorized). |
| Command registration lazy/silent | **TRUE defect** | `registerCommands` runs only through the overridden `bot.init` (`telegram.ts:4531-4592`); in webhook mode this is the first delivered update. `commandsRegistered = true` is set before the attempt and the `catch` is empty, so failures are invisible and never retried. `/predict` may be missing from the menu after restart. |
| No handler timeout / hang | **FALSE as cause** | Jupiter client has a 6s AbortController timeout (`jupPredict.ts:43,453-470`); handler errors are caught/replied. |
| Unknown command falls to import parser | **FALSE** | `bot.command("predict")` and `dispatchCommand` case both consume it. |

**Ranked root cause:** group `/predict` → DM with swallowed errors (zero reply/log), compounded by lazy/silent command registration (missing menu) and default privacy-mode non-delivery for bare group commands.

### B. `/predict` fix decisions
1. Export an idempotent, retryable `registerCommands` on the Telegram bot handle; log success/failure with redacted context; only mark registered after success.
2. Invoke registration at startup (both polling/webhook), not only on the first webhook update; do not crash boot on Telegram API failure.
3. On a `setMyCommands` rejection, retry once without `is_ephemeral` and log a warning, so an older Bot API still gets a usable menu.
4. Group `/predict` must always produce an observable reply: ephemeral reply if the update supports it; otherwise a generic public hint (no quote/wallet/position leakage) plus a DM; never silently return. DM path must log failures.
5. Handler errors log redacted structured context and send a concise user-facing error.
6. Add a composition/wiring test proving `prediction` reaches both bot factories, plus group/DM `/predict`, ephemeral-failure fallback, and `setMyCommands`/400-fallback tests.
7. Discord is not functionally defective; align `includePredict` with `prediction !== undefined` and log registration success as hardening.

### C. `/create` current behavior (PROVEN)
- `parsePythCreateSpec` requires exactly five tokens with the `PRICE_PYTH` prefix (`src/core/pythCreateSpec.ts:125-146`), hard-codes `T23:59:59Z` (`:95`), and calls `assertExpirySanity` (`:162`).
- `assertExpirySanity` rejects `expiryTs <= now + 300` and `> now + 30d` (`src/core/canonical.ts:72-85`).
- There is no SOCIAL create branch: `createPythMarketFromSpec` always calls the PRICE parser (`src/bots/authorityOps.ts:552-570`); the canary’s SOCIAL row uses a separate vault flow, not `/create`.
- Legacy question text is `Will <asset>/USD be <relation> $<strike> by <date> 23:59 UTC?`.

### D. `/create` grammar decisions
- **Legacy 5-token PRICE_PYTH remains byte-compatible.**
- **Natural PRICE_PYTH:** `<asset> <above|below> <strike> in <duration>` with `m|h|d`, case-insensitive, optional `$` before ticker/strike; and `by <Day?> <HH:MM> UTC` / `by <YYYY-MM-DD> <HH:MM> UTC`. Weekdays resolve to the next upcoming UTC slot; explicit past datetimes are rejected. `nowSecs` is captured once per request and passed to the parser, feed resolution, and canonical hash.
- **6m practical minimum:** `in 6m` accepted; `in 5m` rejected with `Duration "5m" is too short: minimum is 6m (expiry must be more than 5 minutes in the future).`; `in 4m`/`31d` rejected; `30d` accepted. Canonical invariant unchanged.
- **SOCIAL:** quote-led only (`"Will ...?" 15m` / curly/single quotes), question preserved verbatim, 1–200 code points, no line breaks/control chars; duration m/h/d, `expiry > now + 300` and ≤30d.
- **Classifier:** quote-led → SOCIAL; `PRICE_PYTH` or ticker + above|below → PRICE; unquoted social-like → explicit “quote the question” hint; else invalid. No routing ambiguity.
- Usage/error strings are specified in the arch handoff and must be used in both bot help texts.

### E. SOCIAL end-to-end persistence
- Reuse `createMarketWithAuthority` (`authorityOps.ts:76-118`) with `marketId = generateMarketId()`, `endTs = expiryTs`, `name = truncateUtf8(question, 32)` (UTF-8 byte-safe; free-text emoji/accents must not exceed 64 on-chain bytes), `initialPriceBps = 5000`.
- Persist only when `result.sent === true && signature`; simulation/dry-run returns `SIMULATED` and writes nothing.
- Insert a `markets` row: `marketPda`, unique `shortCode`, `canonicalHash: null`, `marketType:"SOCIAL"`, full question, `pythFeedId:null`, `priceOperator:null`, `strikePriceE6:null`, `expiryTs`, `resolverWallet` (creator wallet or null), `resolverHandle` (username or `"operator"`), `creatorUserId`, `status:"FUNDING"`, `targetUsdcE6:0n`, `poolUsdcE6:0n`.
- `canonicalHash` is nullable+unique; SOCIAL is intentionally not deduped. PRICE dedup remains untouched.
- Insert using `onConflictDoNothing({ target: markets.marketPda })`; a missing returned row is a failure, not a false success.
- Upsert `group_syndications` via the existing `upsertPythSyndication` with `joinTier:"ORIGIN"`/`"MIRROR"` and `isDirty:true`.
- The existing `resolveSocialMarket` path remains compatible: it looks up by short code, rejects non-SOCIAL/already-resolved rows, authorizes operator or resolver wallet, resolves on-chain, persists RESOLVED/winningSide/proof, marks syndications dirty, and fires the Phase 9 `onResolved` auto-claim hook.
- DB insert failure after a real on-chain send returns `FAILED` (“created on-chain but could not be recorded”), never false success.

## 4. Exact Verification Commands & Observed Outputs

Read-only commands run by `arch-worker`:

| Command | Observed outcome |
|---|---|
| `git status --porcelain` | Empty; clean tree. |
| `git rev-parse HEAD` | `9fff8e9dfefd2cf9019890030f3f91733997b24f35519f59a6efcf2f8ecab36c`. |
| `git diff --stat` | Empty. |
| `sha256sum …` six prohibited files | Baselines in §1; unchanged. |
| Source reads (`rg`/`sed`) of `src/index.ts`, `src/bots/telegram.ts`, `src/bots/discord.ts`, `src/core/pythCreateSpec.ts`, `src/bots/authorityOps.ts`, `src/core/canonical.ts`, `src/core/pmamm.ts`, `scripts/e2e-mainnet-canary.ts`, schema, installed grammY types, official Bot API/FAQ | Evidence cited in §3. |

**NOT run (prohibited this stage):** `bun test`, `bun run typecheck`, any bot start, any live Telegram/Discord call, any Railway action, any transaction. Expected verifier commands are listed in the handoff; none are claimed as passing here.

## 5. Sub-Agent Skill Execution Audit Table

| Skill | Loading mechanism | Result |
|---|---|---|
| `rabbit_hole_protocol` | `skill` tool, exact ID (initial and follow-up) | SUCCESS |
| `root_cause_analyst` | `skill` tool, exact ID (initial and follow-up) | SUCCESS |
| `repository_investigator` | `skill` tool, exact ID (initial and follow-up) | SUCCESS |
| `implementation_blueprinter` | `skill` tool, exact ID (initial and follow-up) | SUCCESS |
| `official_documentation_researcher` | `skill` tool, exact ID (initial) | SUCCESS |

**Loaded via `skill` tool:** all five; follow-up re-loaded four.
**Read from canonical disk path after denial:** none.
**Missing/skipped:** none. **SKILL_DRIFT:** none for Phase 10 Stage A.

## 6. Residual Notes / Next Gate Prerequisites

1. **Stage B** must implement the `/predict` fixes and the natural/SOCIAL `/create` grammar + dispatcher, then run focused tests and typecheck.
2. **Live `/predict` trigger** (privacy mode, admin status, `getMyCommands`) remains unverified because live bot inspection was not authorized; the code causes are proven and the fix covers them.
3. **SOCIAL dedup is intentionally absent** (`canonicalHash:null`); a future SOCIAL hash requires a schema change, which is prohibited.
4. **6m minimum** is deliberate: the canonical `>5m` safety invariant is unchanged; `in 5m` must return the clear 6m error.
5. **Do not regress Phase 7 PRICE_PYTH create, Phase 9 auto-claim, or the existing bot command tests.**
6. **Stage A verdict:** **PASS** — root cause and implementation spec are complete and evidence-backed; no source/tests were changed, and no live action was performed.
