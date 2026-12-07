# Phase 10 — Telegram `/predict` Silence & Natural/SOCIAL `/create`: Final Orchestrator Report

**Project:** Wagenn (`/home/xion/wagenn`)
**Date:** 2026-12-07
**Phase:** 10
**Author of record:** Flash-Orchestrator
**Evidence basis:** `arch-worker` read-only root-cause/spec; `build-worker` implementation + two focused fix cycles; `test-worker` independent Stage C verification/re-verification; orchestrator final hash/diff reconciliation.
**Persisted stage reports:** `docs/reports/phase_10_stage_a_report.md`, `phase_10_stage_b_report.md`, `phase_10_stage_c_report.md`.

## 1. Scope & Gate Status

**Objective:**
1. Fix the live Telegram defect where `/predict` and `/predict <query>` produced zero reply and zero error logs, and `/predict` was missing from the command menu despite `jupPredictEnabled: true`.
2. Upgrade `/create` PRICE_PYTH with natural chat syntax and short expiries while preserving the legacy five-token format; preserve SOCIAL `/create` with zero routing ambiguity.

**Overall status: `PASS` (bounded to local/static verification).** Stage C gate is **PASS**; typecheck, full suite, hash/diff guard, parser/SOCIAL behavior, and `/predict` group/DM/registration behavior are independently verified. Live production bot confirmation (Telegram privacy mode, `getMe`, `getMyCommands`) was not performed because no live bot start was authorized.

**Baseline:** HEAD `9fff8e9` (Phase 9 committed), clean working tree before Phase 10. Phase 10 changes are uncommitted.

**Resolved decisions:**
- SOCIAL `/create` implemented end-to-end (approved scope expansion).
- Existing `assertExpirySanity` invariant kept unchanged (`expiry > now + 300`); practical natural-syntax minimum is **6m**; `in 5m` returns a clear error.
- SOCIAL uses `canonicalHash: null` and is intentionally not deduped; a future SOCIAL hash would require a prohibited schema change.

## 2. Exact `/predict` Root Cause

**Root cause (PROVEN by code inspection):**
- `prediction` **was** correctly passed to both `createTelegramBot` and `createDiscordBot`; missing composition was not the cause.
- Telegram **group** `/predict` was diverted to `sendDm(...)` and then returned. `sendDm` caught and silently ignored delivery failures. A group invocation therefore produced **zero in-chat reply** and **zero `bot.catch` log** when the DM could not be delivered (user had not started the bot, blocked it, privacy/rate limit).
- Command registration ran only lazily through the overridden `bot.init()` on the **first webhook update**. `commandsRegistered = true` was set **before** the attempt, and the `catch` was empty. In webhook mode a restart with no delivered update could leave `setMyCommands` unexecuted, so `/predict` stayed absent from the menu; failures were invisible and never retried.
- `BotCommand.is_ephemeral` is valid in the installed grammY types and official Bot API; schema invalidity was **not** the cause.
- Telegram privacy mode (default ON unless the bot is an admin) is a contributing delivery condition for bare group commands; it requires a live `getMe().can_read_all_group_messages`/admin check, which was not authorized.

**Fix implemented:**
- Exported idempotent/retryable `registerCommands`; success flag only after success; in-flight dedupe; success/failure logging; one retry without `is_ephemeral` if Telegram rejects the ephemeral command payload.
- `src/index.ts` invokes `telegram.start()` at boot in both polling/webhook modes, with a bounded wait; `bot.init` still calls the idempotent registration for tests/polling. `start()` only registers commands; polling remains separate.
- Group `/predict` now always produces output: private reply; group ephemeral reply when supported; otherwise a generic zero-leak public hint **plus** a DM with the rendered result. DM/ephemeral failures log redacted warnings; no silent catch.
- Handler failures log redacted structured context and surface a concise user-facing error.
- Discord `includePredict` is aligned with `prediction !== undefined`; registration success/warning is logged.
- Runtime composition test proves the same prediction service instance is passed to both factories when enabled, and none when disabled.

## 3. `/create` Natural Syntax & SOCIAL

**Legacy compatibility:** `PRICE_PYTH <asset> <ABOVE|BELOW> <strike> <YYYY-MM-DD>` remains byte-compatible, including `23:59:59Z` expiry and the exact legacy question text.

**Natural PRICE_PYTH:**
- `<asset> <above|below> <strike> in <duration>` (`m|h|d`, case-insensitive, optional `$`/`_`, 6m minimum, 30d maximum).
- `by <HH:MM> UTC`, `by <Day> <HH:MM> UTC` (next upcoming matching UTC slot), or `by <YYYY-MM-DD> <HH:MM> UTC` (past rejected).
- Deterministic `nowSecs` injection for parsing, feed resolution, and canonical hashing.
- `in 6m` accepted; `in 5m`/`in 4m` rejected with `Duration "5m" is too short: minimum is 6m (expiry must be more than 5 minutes in the future).`; `in 30d` accepted; `31d` rejected.

**SOCIAL end-to-end:**
- Quote-led only: `"Will ...?" 15m` (also curly/single quote forms); question preserved verbatim, 1–200 code points, no line breaks/control chars; duration only, 6m–30d.
- `createMarketFromSpec` dispatcher routes SOCIAL vs PRICE; unquoted social-like input returns a “quote the question” hint; no collision.
- SOCIAL create reuses `createMarketWithAuthority` with `marketId = generateMarketId()`, `endTs = expiryTs`, `name = truncateUtf8(question, 32)` (UTF-8 byte-safe), `initialPriceBps = 5000`.
- Persistence only on `sent === true && signature`; simulation/dry-run returns `SIMULATED` and writes nothing.
- `markets` row: `marketType:"SOCIAL"`, full question, `canonicalHash:null`, null Pyth fields, resolver/creator metadata, `status:"FUNDING"`, 0 targets/pool; `onConflictDoNothing({ target: markets.marketPda })`; missing row / DB error after real send → `FAILED`, never false success.
- ORIGIN/MIRROR `group_syndications` upsert; existing `resolveSocialMarket` remains compatible and fires the Phase 9 `onResolved` auto-claim hook; `pythResolver` still filters `PRICE_PYTH` only.
- Usage/help and SOCIAL success text updated on both Telegram and Discord.

## 4. Task Breakdown & Exact Files Changed

**Modified tracked (code/tests):**
- `src/bots/authorityOps.ts` — dispatcher + SOCIAL create/persistence.
- `src/bots/discord.ts` — `/predict`/`/create` text/help and prediction registration alignment.
- `src/bots/telegram.ts` — group `/predict` fallback, registration/logging, `/create` help/SOCIAL text.
- `src/core/pythCreateSpec.ts` — classifier, natural grammar, SOCIAL parser, 6m/duration/weekday handling, error/usage strings.
- `src/index.ts` — boot-time Telegram registration, dispatcher call, prediction wiring helper.
- `tests/jupPredict.bots.test.ts`, `tests/phase2.telegram.test.ts`, `tests/phase3.discord.test.ts`, `tests/pythCreatePersist.test.ts`, `tests/pythCreateSpec.test.ts`.

**New:**
- `src/bots/predictionWiring.ts` — pure `buildPredictionWiring({enabled,prediction})`; returns `{prediction}` only when enabled+present.
- `tests/phase10.socialCreate.test.ts` — SOCIAL persistence/route/`/resolve` tests.
- `docs/reports/phase_10_stage_a_report.md`, `phase_10_stage_b_report.md`, `phase_10_stage_c_report.md`, this final report.
- `docs/wagenn_build_memory.md` — Phase 10 entry appended.

**Final code/test diff:** 10 files, **+1944/−170** (per independent test-worker). **Final docs-inclusive `git diff --stat`:** 11 files, **+1985/−170** (includes the memory append). New source/test/docs files are untracked.

**Prohibited/untouched (hashes/diff verified):** `src/db/schema.ts`, `package.json`, `bun.lock`, `src/core/pmamm.ts`, `src/workers/pythResolver.ts`, `src/core/autoClaim.ts`, `src/core/canonical.ts`, `.env`, Railway.

## 5. Exact Verification Commands & Observed Outputs

All commands run from `/home/xion/wagenn` by the independent `test-worker` on the final tree (Bun 1.4.5).

| Command | Exit | Observed output |
|---|---:|---|
| `bun run typecheck` | 0 | No diagnostics. |
| `bun test` (full, no filter) | 0 | **856 pass, 0 fail**, 4,932 expect() calls, **29 files**, **6.21s**. |
| `bun test tests/jupPredict.bots.test.ts tests/pythCreateSpec.test.ts tests/phase10.socialCreate.test.ts` | 0 | **67 pass, 0 fail**, 306 expect() calls, 3 files. |
| Seven-file SHA-256 + `git diff --name-only HEAD` guard | 0 | All protected hashes match baseline; protected diff empty; guard proven to fail on a non-destructive modification probe. |
| Runtime composition test | 0 | Enabled: same prediction instance called through both factories (shared counter 1→2); disabled: no prediction key, service never called. |
| `git status --porcelain` / `git diff --stat` | 0 | Expected Phase 10 set only; no `.env`/Railway/scripts/mainnet changes. |

**Behavioral evidence:**
- Group `/predict` no longer silent: public hint + DM or ephemeral reply; DM failure logs a warning; group hint remains.
- Private `/predict` unchanged.
- Boot-time `setMyCommands` includes `predict`; 400/`is_ephemeral` fallback works; registration retryable and logged.
- Legacy PRICE_PYTH unchanged; natural `in`/`by` cases pass; 6m/5m/30d boundaries pass.
- SOCIAL quoted create persists only on real send; simulated creates write nothing; DB failure returns FAILED; `/resolve` compatibility and no PRICE_PYTH auto-resolution conflict.
- No `.skip/.only`, no `as any`/`@ts-ignore`/lint-disable introduced; no live network/transactions.

## 6. Sub-Agent Skill Execution Audit Table

| Worker / skill | Mechanism | Result |
|---|---|---|
| arch-worker — `rabbit_hole_protocol`, `root_cause_analyst`, `repository_investigator`, `implementation_blueprinter`, `official_documentation_researcher` | `skill` tool (initial + follow-up) | SUCCESS; no SKILL_DRIFT |
| build-worker — `rabbit_hole_protocol`, `vertical_slice_builder`, `concurrency_state_engineer`, `secure_implementation_engineer` | `skill` tool | SUCCESS |
| build-worker — `unit_test_engineer` | `skill` tool denied twice; canonical `skills/tests/unit_test_engineer.md` fallback | SUCCESS via fallback; **SKILL_DRIFT** |
| test-worker — `rabbit_hole_protocol`, `quality_gate_engineer`, `outcome_verification_engineer`, `reconciliation_engineer`, `code_review_engineer`, `adversarial_test_engineer`, `end_to_end_test_engineer`, `security_validation_engineer` | `skill` tool | SUCCESS; no SKILL_DRIFT |
| orchestrator — `rabbit_hole_protocol`, `build_memory_keeper` | `skill` tool | SUCCESS |

**Loaded via `skill` tool:** all rows except the disclosed build-worker `unit_test_engineer` fallback.
**Read from canonical disk path after denial:** `unit_test_engineer`.
**Missing/skipped:** none silently; the denial is disclosed SKILL_DRIFT.

## 7. Residual Notes / Next Gate Prerequisites

1. **Live production confirmation (`NOT VERIFIED`, authorization):** no bot start/live Telegram was permitted. The code causes are proven and covered, but the following should be checked after an authorized deploy/restart: `getMe().can_read_all_group_messages` (privacy mode/admin), `getMyCommands()` contains `predict`, and a group `/predict@bot` probe. Bare group commands may still require the bot to be an admin or privacy mode disabled; that is a Telegram platform setting, not code.
2. **Documentation-only residual (Low):** the superseded Stage B section still contains the literal phrase “six-file SHA-256 guard”; Revision 2 accurately describes the actual seven-file SHA-256 + `git diff` guard and supersedes it. Optional cleanup only.
3. **SOCIAL dedup intentionally absent:** `canonicalHash:null`; repeated identical SOCIAL creates produce separate markets. A future SOCIAL hash requires a schema change, which is prohibited.
4. **6m minimum intentional:** the canonical `>5m` invariant is unchanged; `in 5m` returns a clear error.
5. **No push/deploy/mainnet/bot:** HEAD remains `9fff8e9`; Phase 10 changes are uncommitted.

## 8. Final Verdict

**Overall Phase 10 status: `PASS` (bounded to local/static verification).** Both production defects are root-caused and fixed: `/predict` no longer has a silent group/DM path and command registration runs observably at boot with a 400 fallback; `/create` retains legacy PRICE_PYTH, supports natural duration/weekday/date syntax with a 6m floor, and creates SOCIAL markets end-to-end with gated persistence and `/resolve` compatibility. Typecheck, 856/856 tests, hash/diff guards, and runtime composition are independently verified. Live production trigger confirmation remains pending authorized bot access. No push, deploy, bot start, or mainnet spend was performed.
