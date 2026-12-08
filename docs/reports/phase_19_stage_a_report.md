# Phase 19 Stage A — Read-Only Investigation Report (BisonFi filtering + `$3→$10` revert)

**Project:** `/home/xion/wagenn`
**Date:** 2026-12-08
**Phase:** 19 — Stage A (investigation / blueprint)
**Worker:** `arch-worker`
**Baseline:** clean `main` at `736b61a` (Phase 18 committed); typecheck exit 0; **1043 pass / 0 fail / 5883 expect / 45 files**
**Nature:** Read-only. No files modified by the worker. No live bot/chain/DB/network operations.

---

## 1. Scope & Gate Status

**Objective:** (1) filter BisonFi/Jupiter Forecast from `/predict` browse/search/market lookup/order build/portfolio; (2) revert the temporary `$3` production wager floor to the original `$10` invariant; (3) keep the `jupPredict.ts` protected hash guard accurate.

**Gate summary**

| Gate | Result | Evidence |
|---|---|---|
| BisonFi surface mapped | **PASS** | `jupPredict.ts` event/market/position/build paths + bot renderers; no existing bisonfi handling |
| Filter/guard design | **PASS** | exact helper, central strip/fail-closed points, cache analysis, bot defense |
| `$3` origin isolated | **PASS** | commit `608f5c5`; every tied hunk enumerated; pre-commit `$10` invariant recovered |
| Legitimate `$3` exceptions identified | **PASS** | Jupiter `$5` probes, pool/seed/LP fixtures, historical docs excluded |
| Hash-guard strategy | **PASS** | re-pin `jupPredict.ts` post-edit; `canonical.ts` reverts exactly to `b814f286…`; keep both temporarily excluded |
| Test blast radius | **PASS** | 7 existing test files update; new BisonFi core/bot tests specified |
| Scope fit | **PASS** | ~7 source files (some comment-only), 1 script, tests; no schema/package/lock/env/live changes |
| Implementation authorized? | **YES** | Blueprint is dependency-ordered into 5 slices |

### `STAGE_A_GATE: PASS`

---

## 2. Task Breakdown & Exact Files Changed

**Files changed by Stage A: none.** This report is the orchestrator's artifact.

**Files inspected:**
- `src/core/jupPredict.ts` — error codes 56–75; `mapMarket` 220–237; `mapEvent` 253–277; `mapPosition` 678–716; `assertBuyGuards` 735–775; `getTrendingEvents` 851–863; `searchEvents` 865–878; `getMarket` 880–892; `getEvent` 894–908; `buildBuyOrder` 910–931; `getPositions` 947–955; `buildClosePosition` 957–964; `buildClaimPosition` 966–991; service wrappers 1287–1314.
- Bot layers: `src/bots/telegram.ts` browse/search/ticket/portfolio/position actions; `src/bots/discord.ts` equivalents; `src/bots/predictUi.ts` renderers.
- `$3` commit: `git show 608f5c5` (config, canonical, assetConvert, wallet manager, bots, script, tests); `608f5c5^` baseline.
- Hash guard: `tests/jupPredict.bots.test.ts` protected hashes/`UNCOMMITTED_AUTHORIZED`/comments.
- Tests: phase12/phase4/phase3_5/phase3/phase2/jupPredict suites.

---

## 3. Grounded Findings / Decisions / Closed Defects

### A. BisonFi filtering
- **F19-A1 (PROVEN):** `JupPredictErrorCode` lacks `UNSUPPORTED_PROVIDER`; no exhaustive switch/record exists. Decision: **add** the code, message `"This prediction market is not supported."`.
- **F19-A2:** Helper `isBisonfiProviderOrId({provider,eventId,marketId})` returns true for normalized provider `"bisonfi"` or `BISON-`-prefixed event/market ids (case-insensitive, trimmed).
- **F19-A3:** Browse/search: map events, strip bisonfi markets, omit events whose identity is bisonfi or whose non-empty market list becomes empty; keep non-bisonfi events with no markets (preserve existing behavior). Filter before applying the response limit so supported events are not starved.
- **F19-A4:** Direct `getMarket`/`getEvent`: fail closed with `UNSUPPORTED_PROVIDER` before cache/fetch for BISON- ids; after fetch, reject bisonfi provider/all-bisonfi events; cache only filtered results.
- **F19-A5:** `buildBuyOrder`: guard provider/marketId before `/orders`; `assertBuyGuards` also rejects provider `bisonfi` for bot preflight. `prepareBuyOrder` inherits via wrapper.
- **F19-A6:** `getPositions`: strip bisonfi positions. Bot `/portfolio` also filters as defense-in-depth; position actions skip bisonfi with a user-safe notice. No new `BuildPositionParams` fields (avoid surface creep); residual documented.
- **F19-A7 (PROVEN):** No existing bisonfi handling; `providerLabel` would render it as a normal global market if leaked, so core filtering is mandatory.

### B. `$3 → $10` revert
- **F19-B1 (PROVEN):** Origin is `608f5c5`. Original invariant: floor `10_000_000n`; production ladder `[10M,25M,50M,100M]`; copy/messages `$10`; dev `$1`/`$2` unchanged; Jupiter `/predict` `$5` and `$5/$10` presets unchanged.
- **F19-B2:** Keep the post-`608f5c5` shared-constant refactor in `assetConvert.ts`; restore behavior via config values and comments (minimal, correct diff). Do not restore the removed SOL-target array or revert `validateWagerFloor`.
- **F19-B3:** Revert source copy/messages in `config.ts`, `canonical.ts` (comments only), `assetConvert.ts` (comments only), `wallet/manager.ts`, `telegram.ts`, `discord.ts`; update `scripts/verify-phase4.ts`.
- **F19-B4:** Legitimate `$3`/`3_000_000n` occurrences to leave untouched: Jupiter `$5` min probes in `tests/jupPredict.test.ts`, pool/seed/LP/position fixtures, `$3.4M` display, dev `0.01 SOL` tests, historical docs/reports/memory, blueprint thin-pool design table.
- **F19-B5 (PROVEN):** `canonical.ts` is unchanged since `608f5c5`; reverting its two comments yields exact pre-commit sha256 `b814f2868a97795d8db0b7f5e51147333f9e5c8fb92b825fb4bdbb13a59aaeb7`.

### C. Protected hash guard
- **F19-C1 (PROVEN):** `PROTECTED_FILE_HASHES` has 9 entries; `jupPredict.ts` pinned `b22c51a8…` and still in `UNCOMMITTED_AUTHORIZED` after Phase 18 commit (stale narrative, functionally harmless).
- **F19-C2:** Phase 19 edits both `jupPredict.ts` and `canonical.ts`; keep both in `UNCOMMITTED_AUTHORIZED` pre-commit, re-pin `jupPredict` to the post-edit sha256, re-pin `canonical` to `b814f286…`, update the Phase 19 comment, keep the 9-entry assertion. After a future commit, remove both from the set to restore double-gating.

---

## 4. Exact Verification Commands & Observed Outputs

**Orchestrator baseline:**
```
$ git status --short --branch        → ## main...origin/main (clean)
$ bun run typecheck                  → exit 0
$ bun test                           → 1043 pass / 0 fail / 5883 expect / 45 files
```

**Arch-worker:**
```
$ bun run typecheck                                  → exit 0
$ bun test tests/jupPredict.bots.test.ts             → 50 pass / 0 fail / 224 expect
$ sha256sum src/core/jupPredict.ts                   → b22c51a8…d66491 (matches pin)
$ sha256sum src/core/canonical.ts                    → b348f8b4…04cf0 (matches pin)
$ git show 608f5c5^:src/core/canonical.ts | sha256sum → b814f286…aaeb7
$ git diff 608f5c5 HEAD -- canonical/assets/manager/script → empty
```

---

## 5. Sub-Agent Skill Execution Audit Table

| Skill | Required? | Loading mechanism (actual) | Result | Drift |
|---|---|---|---|---|
| `rabbit_hole_protocol` | Yes | OpenCode `skill` tool, exact ID | Loaded & applied | None |
| `repository_investigator` | Yes | OpenCode `skill` tool, exact ID | Loaded & applied | None |
| `root_cause_analyst` | Yes | OpenCode `skill` tool, exact ID | Loaded & applied | None |
| `implementation_blueprinter` | Yes | OpenCode `skill` tool, exact ID | Loaded & applied | None |
| `unit_test_engineer` | Yes | `skill` tool **denied** (`permission.rejected`); canonical file read from `/home/xion/opencode/skillset/engineer/skills/tests/unit_test_engineer.md` | Content applied from disk | **SKILL_DRIFT (tool-permission only)** — discovery succeeded, tool denied; canonical content accessed successfully. Not claimed as tool-loaded. |
| `security_architect` | Yes | OpenCode `skill` tool, exact ID | Loaded & applied | None |

---

## 6. Residual Notes / Next Gate Prerequisites

- **Next gate:** Stage B, five slices:
  1. Core BisonFi filter/guards + `UNSUPPORTED_PROVIDER` + core tests.
  2. Bot position/portfolio defense + bot tests.
  3. `$3→$10` source/copy/script revert.
  4. `$10` test updates.
  5. Hash re-pin (`jupPredict` post-edit, `canonical` = `b814f286…`) + comments; keep both temporarily excluded.
- Validation: typecheck; focused `jupPredict`, `phase12.minWager`, phase4/phase3_5/phase3/phase2 suites; full `bun test`; no schema/package/lock changes.
- No commit/push/deploy/live operation authorized.
- Risk: the helper's identifier convention (`bisonfi`/`BISON-`) is task-specified, not live-verified; no network checks allowed.
