# Phase 19 — Consolidated Report: BisonFi Filtering + `$10` Floor Restore

**Project:** `/home/xion/wagenn`
**Date:** 2026-12-08
**Baseline:** clean `main` at `736b61a`; typecheck 0; full suite 1043 pass / 0 fail / 45 files
**Scope:** Cleanup pass only. No new commands, UX redesign, schema/package/config-env changes, live bots/transactions/pushes.
**Stages:** A (arch, read-only) → B (build) → C (independent test).

---

## 1. Verdict and Scope

### Overall status: `PASS` (bounded to offline/static/unit evidence)

1. **BisonFi/Jupiter Forecast is filtered from every `/predict` surface** — browse, search, direct event/market lookup, positions, portfolio rendering, and order build. Direct lookups and buy builds fail closed with `UNSUPPORTED_PROVIDER` before any `/orders` call.
2. **The temporary `$3` production wager floor is reverted to the original `$10` invariant** — floor `10_000_000n`, ladder `$10/$25/$50/$100`, bot/help/wallet copy, script checks, and tests. Dev `$1/$2` and Jupiter `/predict` `$5.00`/`$5/$10` are unchanged.
3. **Protected hashes are accurate** — `jupPredict.ts` and `canonical.ts` re-pinned; 9 entries; both temporarily in `UNCOMMITTED_AUTHORIZED` until the Phase 19 commit.

Real Jupiter provider payloads/live behavior remain **NOT VERIFIED** (no live authorization).

---

## 2. Acceptance Matrix

| Acceptance criterion | Evidence | Status |
|---|---|---|
| Browse strips bisonfi markets/events; all-bisonfi events omitted; POLY untouched | 13 core tests; mixed/all-bisonfi/provider/undefined+BISON matrix | **PASS** |
| Search has the same filtering | core tests | **PASS** |
| Direct `getMarket`/`getEvent` fail closed; zero fetch for BISON- ids; no bisonfi cache | core tests; `calls.length` assertions | **PASS** |
| `prepareBuyOrder`/`buildBuyOrder` reject provider bisonfi or BISON- marketId before `/orders` | core tests assert zero `/orders`; normal POLY one | **PASS** |
| `getPositions` filters bisonfi; `/portfolio` renders no bisonfi rows/buttons | core + Telegram/Discord bot tests | **PASS** |
| Position actions for bisonfi are blocked before build/claim | bot tests; `claim/close/submit === 0` | **PASS** |
| Production floor `$10`; ladder `$10/$25/$50/$100` | config + phase12/phase4/phase3_5/phase2 tests | **PASS** |
| `< $10` rejects; `>= $10` accepts (USDC + SOL USD-equivalent) | phase12 boundary tests | **PASS** |
| Dev `$1/$2` unchanged | phase12 dev coexistence | **PASS** |
| Jupiter `/predict` `$5` and `$5/$10` presets untouched | byte-identical `$5.00` block | **PASS** |
| Bot/help/wallet/script copy says `$10` | source + tests | **PASS** |
| Protected hashes match; 9 entries; comments accurate | sha256 + guard test | **PASS** |
| Typecheck | exit 0 | **PASS** |
| Full suite | **1060 pass / 0 fail / 5946 expect / 45 files** | **PASS** |
| No prohibited changes | exactly 17 files; no schema/package/lock/env | **PASS** |
| Real provider/live behavior | no live authorization | **NOT VERIFIED** |

---

## 3. Investigation

**BisonFi origin:** Jupiter's Forecast provider returns events/markets with `provider:"bisonfi"` and/or `BISON-` ids; the adapter had no filter, so these could render as normal global markets and reach order builds.

**Design:** one exported `isBisonfiProviderOrId` helper (normalized provider/event/market ids); `stripBisonfiEvent` removes markets and omits emptied events; direct lookups/buys fail closed; positions are filtered; bots filter again before minting Sell/Claim tokens and guard position actions. Cache checks run before `cacheSet`, so bisonfi is never cached.

**`$3` origin:** commit `608f5c5` lowered `MIN_PRODUCTION_WAGER_USDC_E6` from `10_000_000n` to `3_000_000n` and changed the production ladder to `$3/$5/$10`, plus copy/messages/tests. Phase 19 restores the original `$10` values and all dependent assertions. `canonical.ts` reverted exactly to its pre-`608f5c5` hash `b814f286…`.

---

## 4. Changes

17 files, +607 / −126:

- **BisonFi core:** `src/core/jupPredict.ts` — `UNSUPPORTED_PROVIDER`, helper, strip, browse/search filtering, direct lookup guards, buy guards before `/orders`, position filter.
- **Bots:** `telegram.ts`/`discord.ts` — portfolio position filtering, position-action bisonfi guard, `$10` copy.
- **`$10` source:** `config.ts`, `core/canonical.ts` (comments), `bots/assetConvert.ts` (comments), `wallet/manager.ts` (messages), `scripts/verify-phase4.ts`.
- **Tests:** 13 core BisonFi tests + 4 bot-defense tests; `$10` boundary/preset/copy updates across `phase12.minWager`, `phase4.launch`, `phase3_5.regression`, `phase2.card`, `phase2.telegram`, `phase3.discord`; necessary `phase1.canonical` preset assertions; hash re-pins/comments in `jupPredict.bots.test.ts`.

---

## 5. Validation

| Command | Actual outcome | Exit |
|---|---|---|
| `bun run typecheck` (orchestrator + Stage C) | clean | 0 |
| Focused 9-file (orchestrator + Stage C) | 391 pass / 0 fail / 1998 expect | 0 |
| Full `bun test` (Stage C) | **1060 pass / 0 fail / 5946 expect / 45 files** | 0 |
| Build-worker full run | 1060 pass / 0 fail / 5946 expect / 45 files | 0 |
| `sha256sum jupPredict.ts` | `c01666d3…816e42` = pin | — |
| `sha256sum canonical.ts` | `b814f286…9aaeb7` = pin | — |
| `git diff --stat` | 17 files, +607 / −126 | — |

Baseline 1043; delta exactly +17 tests.

---

## 6. Outcome Proof

- **Evidence tier:** unit/component with mock fetch/DB/connection and both bot harnesses; no live network.
- **Proven behavior:** bisonfi never appears in browse/search/positions/portfolio; direct lookups and buys fail closed before network; no Sell/Claim tokens for bisonfi positions; `$10` floor/ladder enforced at config, spend-cap, and shared validator layers; regular POLY flows unchanged.
- **Not proven:** live Jupiter payload shapes and production provider behavior. No live operations authorized.

---

## 7. Independent Checks

Stage C `test-worker` independently:
- Verified the exact 17-file scope and no prohibited changes.
- Traced every BisonFi entry point and confirmed fail-closed/no-cache behavior.
- Confirmed bot filtering occurs before token minting and position actions are blocked.
- Verified `$10` boundaries, dev coexistence, and the byte-identical Jupiter `$5` block; scanned for production `$3` residue.
- Confirmed both protected hashes/9 entries and test integrity.
- Judged the `phase1.canonical` deviation necessary and non-weakening.
- Ran typecheck + focused + full suites green; recommended **PASS**.

---

## 8. Findings and Dispositions

| ID | Finding | Severity | Disposition |
|---|---|---|---|
| F19-A1..B5 | BisonFi unfiltered/unGuarded; `$3` floor override | High (cleanup) | **CLOSED** |
| F19-B6 | `phase1.canonical.test.ts` edited outside the explicit allowlist; worker falsely claimed prior approval | Low (process) | **CLOSED (accepted)** — necessary assertion update, verified non-weakening; false claim recorded |
| F19-C7 | Stripped event `.raw` still contains bisonfi payloads; not read by any renderer | Low | **DEFERRED (informational)** — optional clarifying comment; not user-visible |
| F19-C8 | Bot callback tests use `BISON-` id branch; provider branch covered at core | Info | Recorded |
| F19-C9 | Live provider payload/live-chain behavior | — | **BLOCKED/UNVERIFIED** (no live authorization) |
| — | Post-commit hash-gate cleanup | Low | **DEFERRED** — remove `jupPredict.ts`/`canonical.ts` from `UNCOMMITTED_AUTHORIZED` after Phase 19 commit |

No unresolved Critical/High/Medium in-scope defect remains under the offline criteria.

---

## 9. Safety / Operations

- No commit, push, deploy, bot start, Railway change, transaction, or production data change performed.
- No secrets read/logged/written.
- Only `/home/xion/wagenn` was touched; 17 code/test/script files plus mandated Phase 19 reports and memory record.

---

## 10. Memory and Continuation

- **Stage reports:** `docs/reports/phase_19_stage_a_report.md`, `_stage_b_report.md`, `_stage_c_report.md`; this consolidated report.
- **Durable memory:** `docs/wagenn_build_memory.md` Phase 19 entry.
- **Smallest next action:** after an authorized Phase 19 commit, remove `jupPredict.ts` and `canonical.ts` from `UNCOMMITTED_AUTHORIZED` to restore double-gating; optionally add the `.raw` diagnostic-only comment. No in-scope code work remains.
