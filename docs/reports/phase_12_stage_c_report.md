# Phase 12 Stage C — Independent Verification of PREDICT pm-AMM Minimum Wager $10 → $3

**Project:** Wagenn (`/home/xion/wagenn`)
**Date:** 2026-12-07
**Phase:** 12
**Stage:** C — independent testing & verification (read-only; no source/test edits, no live action)
**Verifier:** test-worker (independent of Stage B implementer)
**Authorization:** orchestrator task; write scope limited to this file.

> This report presents **observed evidence only**. It does **not** grant overall task acceptance; that verdict belongs to the orchestrator under the `rabbit_hole_protocol`. The stage-scoped verdict below is `STAGE_C_GATE: PASS`.

---

## 1. Scope & Gate Status

**Objective verified:** Lower the PREDICT pm-AMM production minimum wager from `$10.00` (`10_000_000n` micro-USDC) to `$3.00` (`3_000_000n`) and the SOL-wager USD-equivalent minimum to `$3.00` — consistently across core `assertWagerSpendCaps`, the single-source config constants, the shared bot floor/preset derivation, and Telegram/Discord copy — while keeping Jupiter Prediction `/predict` at Jupiter's mandatory `$5.00` (`5_000_000n`), and preserving the dev `$1`/`$2` caps and user `max_tx_usdc_e6`.

**Gate matrix (this stage):**

| Gate | Result | Evidence |
|---|---|---|
| `bun run typecheck` | **PASS** | exit 0, `$ tsc --noEmit`, no diagnostics |
| Full `bun test` (no filter) | **PASS** | 897 pass / 0 fail / 0 skip, 5118 expect, 32 files, exit 0 |
| Focused 8-file suite | **PASS** | 319 pass / 0 fail, 1673 expect, 8 files, exit 0 |
| Phase 11 regression (`phase11.*`, `phase2.workers`) | **PASS** | 68 pass / 0 fail, 250 expect, 3 files, exit 0 |
| Prohibited-file hashes (6) | **PASS** | all six match Stage A baseline exactly |
| `pmamm.ts` unchanged / `canonical.ts` comments-only | **PASS** | empty diff for pmamm; canonical hunks are `*`/`//` comments only |
| `$3` source/copy audit | **PASS** | see §3 |
| Stale `$10` copy audit | **PASS** | `min $10`/`at least $10` grep exit 1 (none) |
| Boundary/behavior review | **PASS** | independent 25/25 inline probe (§4.B) |
| Test integrity | **PASS** | no `.skip/.only`, no new `as any`/`@ts-ignore`, jupPredict.bots re-pin sound |
| No `.env`/Railway/mainnet/deps | **PASS** | `package.json`/`bun.lock` hashes unchanged; no sensitive files in tree |

**STAGE_C_GATE: PASS** — every Phase 12 acceptance criterion I can verify at the local/static/fake-seam tier is supported by executed evidence. No blocking finding. See §6 for residual/non-blocking notes and the evidence-tier caveat (no live/network confirmation, by design).

---

## 2. Task Breakdown & Exact Files Verified

Inspected working tree at `HEAD = 64a7f39ee9cdb490ca53ece1634a5a70ea0b7869a0d0d3c90c9d9749ec0291fd` (`main`) plus uncommitted tree. The tree mixes the pre-existing **Phase 11** work with the **Phase 12** work; the split below is reconciled from actual diffs, not from the implementer's narrative.

**Phase 12 files (verified against requirement):**
- `src/config.ts` — floor `10M→3M`; ladder `[10,25,50,100]M → [3,5,10]M`; comments.
- `src/bots/assetConvert.ts` — SOL USD targets derived from `PRODUCTION_USDC_PRESETS_E6`; `minWagerFloorUsdcE6(false)=MIN_PRODUCTION_WAGER_USDC_E6`; new shared `validateWagerFloor`.
- `src/wallet/manager.ts` — production-only `$3.00` floor for USDC and SOL USD-equivalent.
- `src/core/canonical.ts` — **comments only** (quick-bet doc text `$10/$25/$50/$100 → $3/$5/$10`).
- `src/bots/telegram.ts` — `/help`, `setMyCommands`, wager floor routed through `validateWagerFloor` (the rest of this file's 583-line diff is Phase 11 ephemeral/card work).
- `src/bots/discord.ts` — slash description, `/help`, wager floor via `validateWagerFloor` (rest is Phase 11).
- `scripts/verify-phase4.ts` — ladder/floor assertions re-pinned to `$3/$5/$10` / `3_000_000n`.
- `tests/phase4.launch.test.ts`, `tests/phase3_5.regression.test.ts`, `tests/phase2.card.test.ts`, `tests/phase1.canonical.test.ts`, `tests/jupPredict.test.ts`, `tests/phase2.telegram.test.ts`, `tests/phase3.discord.test.ts`, `tests/jupPredict.bots.test.ts`, **new** `tests/phase12.minWager.test.ts`.

**Phase 11 baseline (pre-existing; NOT Phase 12 — preserved):**
- `docs/wagenn_build_memory.md` (diff contains a Phase 11 entry only — no Phase 12 text), `src/index.ts` (`hydrateMarket` wiring), `src/workers/heliusListener.ts` (`subscribeMarket`), `tests/phase2.workers.test.ts`, new `src/bots/syndicationCard.ts`, new `tests/phase11.createCard.test.ts`, `tests/phase11.predictEphemeral.test.ts`, Phase 11 report files, plus the Phase 11 portions of `telegram.ts`/`discord.ts`/`jupPredict.bots.test.ts`/`phase2.telegram.test.ts`/`phase3.discord.test.ts`.

**Prohibited/untouched (hash-verified, §4.A):** `src/db/schema.ts`, `package.json`, `bun.lock`, `src/core/jupPredict.ts`, `src/workers/pythResolver.ts`, `src/core/autoClaim.ts`. Also verified untouched: `src/core/pmamm.ts` (no diff), `src/bots/predictUi.ts` (no diff), `.env`, Railway/deploy — none present in `git status`.

---

## 3. Grounded Findings / Decisions / Closed Defects

### A. Core production `$3` floor — CLOSED
`src/wallet/manager.ts` `assertWagerSpendCaps`:
- USDC: after the `$1.00` absolute floor, `if (!config.devSafetyCaps && amountRaw < MIN_PRODUCTION_WAGER_USDC_E6)` throws `USDC wager below the $3.00 production minimum`.
- SOL: after the `0.01 SOL` absolute floor and conversion, `if (!config.devSafetyCaps && inputAsset==="SOL" && usdcEquivalentE6 < MIN_PRODUCTION_WAGER_USDC_E6)` throws a `$3.00 production minimum` message. Exactly `$3.00` accepted (`<` not `<=`).
- The `$2.00` `DEV_SAFETY_CAPS` cap and `usdcEquivalentE6 > userMaxTxUsdcE6` checks are byte-for-byte unchanged (verified in diff).
- **Guard ordering (real path, not just unit test):** `planPmammSwap` calls `assertWagerSpendCaps` at `pmamm.ts:307` **before** building instructions (`:322`,`:348`); `executeSolWager` calls it at `pmamm.ts:1190` **before** `sendGuardedTransaction` (`:1225`). So rejection precedes any signing/broadcast. (The SOL path does fetch a Jupiter queued build first, at `:1172`, only to compute `usdcEquivalentE6`; no signing/send occurs before the guard. Pre-existing design.)

### B. Production-vs-dev floor split — CLOSED
- **Dev (`DEV_SAFETY_CAPS=true`):** `$1.00` absolute floor, `$2.00` USDC cap, `0.03 SOL` cap — unchanged. `$3` is rejected by the **`$2` cap**, not by the production minimum (message asserted to NOT match `/production minimum/`).
- **Production (`DEV_SAFETY_CAPS=false`):** `$3.00` USDC and SOL USD-equivalent floor; no `$2` cap; user `max_tx_usdc_e6` still applies.
- No relaxation of any cap. Confirmed by diff + inline probe.

### C. Single source of truth / presets / SOL derivation — CLOSED
- `MIN_PRODUCTION_WAGER_USDC_E6 = 3_000_000n`; `PRODUCTION_USDC_PRESETS_E6 = Object.freeze([3_000_000n, 5_000_000n, 10_000_000n])`.
- `assetConvert.ts`: the former duplicate `PRODUCTION_SOL_USD_TARGETS_E6 = [10,25,50,100]M` was removed; `computeSolPresets` now maps `PRODUCTION_USDC_PRESETS_E6`. `minWagerFloorUsdcE6(false)=3M`, `(true)=1M`. No duplicate `$10` ladder remains in the file.
- Decoys preserved: `MAX_SEED_USDC_E6=10_000_000n` ($10 seed cap), `MIN_WAGER_LAMPORTS=10_000_000n` (0.01 SOL), dev SOL presets `[10,20,30]M` lamports, `DEV_SAFETY_CAPS.MAX_WAGER_USDC_E6=2M`.

### D. Bot copy / UX — CLOSED
- Telegram `/help` → `place a wager (min $3)`; `setMyCommands` wager description → `Place a wager (min $3)`.
- Discord slash `wager` description → `Place a wager (min $3)`; `/help` → `(min $3)`.
- Both bots route the wager floor through the shared `validateWagerFloor` (USDC + SOL); the SOL production message now says `at least $3`.
- Beta disclosure `"micro-stakes ($10–$100) recommended"` retained (allowed per D2); Co-Host `$10` dev cap retained; `MAX_SEED` `$10` retained.

### E. Jupiter `/predict` independence — CLOSED
- `src/core/jupPredict.ts` hash unchanged; `JUP_PREDICT_MIN_ORDER_USDC_E6 === 5_000_000n`, enforced at `jupPredict.ts:753`.
- `src/bots/predictUi.ts` unchanged; presets remain `$5`/`$10`.
- New regression in `tests/jupPredict.test.ts`: `$3.00`/`$4.99` reject (`MIN_ORDER`), `$5.00` accepts — passing within the focused suite.

### F. pmamm / relayer `$10` minimum — CLOSED (none)
- `src/core/pmamm.ts` unchanged; its only wager minimums reference `SAFETY_LIMITS.MIN_WAGER_USDC_E6` ($1) and `MIN_WAGER_LAMPORTS` (0.01 SOL) — no independent `$10`.
- Relayer/anti-drain logic lives in `manager.ts` and uses the `$10` seed cap (`MAX_SEED_USDC_E6`) — a seed/decoy, not a wager minimum. No relayer change was needed.

### G. Test integrity — CLOSED
- No `.skip`/`.only`/`.todo` anywhere under `tests/` (grep found none); full run reports `0 fail` with no skip line.
- No new `as any`/`@ts-ignore`/`@ts-expect-error` in test diffs.
- Assertions strengthened, not weakened: new boundary tests (`$2.99`/`2_999_999n` reject, `$3`/`$5` accept; SOL below/at/above `$3`; dev-cap coexistence; user cap; bot copy).
- **`jupPredict.bots.test.ts` static-audit re-pin is legitimate and still protective:** `canonical.ts` remains inside `PROTECTED_FILE_HASHES` (now `b348f8b4…`) and the `toHaveLength(7)` assertion is intact — so it is still byte-locked. It was only excluded from the *weaker* `git diff --name-only HEAD` gate (`DIFF_VS_HEAD_TARGETS`), which still covers the other six protected files + `cardBroadcaster.ts`. Moving canonical from "identical to HEAD" to "identical to the approved Phase 12 baseline hash" is a stronger guarantee, not a weakening.

---

## 4. Exact Verification Commands & Observed Outputs

All run in `/home/xion/wagenn`; bun `1.4.5`. No network, signing, bot start, deploy, or `git push`.

### 4.A Hashes, diff, prohibited-file audit
`sha256sum` of the six prohibited files — **all match** the Stage A baseline:

```
908ff7a4…fe5c11b  src/db/schema.ts
1765e313…7c9f59  package.json
349552a1…8e8e52  bun.lock
d4501297…3fe77   src/core/jupPredict.ts
f6ae630e…c24a3   src/workers/pythResolver.ts
787d7154…e0679d  src/core/autoClaim.ts
```

- `git diff --stat src/core/pmamm.ts` → **empty** (unchanged).
- `git diff src/core/predictUi.ts` → **empty** (unchanged).
- `git diff src/core/canonical.ts` → 2 hunks, both comment lines (`*` / `//`); no logic.
- `git status --porcelain | grep -iE '\.env|railway|deploy|mainnet'` → exit 1 (none).
- `git diff --stat` totals 19 files, 1112 insertions / 216 deletions — a mix of Phase 11 + Phase 12 (split reconciled in §2).

### 4.B Quality gates
| Command | Observed |
|---|---|
| `bun run typecheck` | `$ tsc --noEmit`; **exit 0**, no diagnostics |
| `bun test` (full) | **897 pass / 0 fail / 0 skip**, 5118 expect, **32 files**, 2.45s (rerun 2.30s), exit 0 |
| `bun test tests/phase12.minWager.test.ts tests/phase4.launch.test.ts tests/phase3_5.regression.test.ts tests/phase2.card.test.ts tests/phase1.canonical.test.ts tests/jupPredict.test.ts tests/phase2.telegram.test.ts tests/phase3.discord.test.ts` | **319 pass / 0 fail**, 1673 expect, **8 files**, 1137ms, exit 0 |
| `bun test tests/phase11.createCard.test.ts tests/phase11.predictEphemeral.test.ts tests/phase2.workers.test.ts` | **68 pass / 0 fail**, 250 expect, 3 files, exit 0 |

### 4.C `$10` copy sweep
- `grep -rnE "min \$10|at least \$10" src/ scripts/` → **no matches (exit 1)**.
- Remaining `$10` occurrences in `src/` are all legitimate: seed cap (`config.ts:59`, `manager.ts:1949/1959`), beta `$10–$100` (`web/server.ts:31`, `telegram.ts:1340/1381`), Co-Host dev cap (`discord.ts:2403`), Jupiter `predictUi.ts` `$10` presets (`:256`,`:272`), and `$3/$5/$10` comments (`config.ts:123`, `canonical.ts:285/318`, `assetConvert.ts:81`).

### 4.D Independent inline boundary probe (outside the builder's tests)
Read-only in-memory `bun` script (in `/tmp/opencode`, never in the repo) importing the real modules with fake/injected seams — **25/25 PASS** (exit 0):

```
PASS MIN_PROD===3M                         PASS prod SOL usdcEq 2.999999 rejects
PASS ladder==[3,5,10]M                     PASS prod SOL usdcEq 3.00 accepts
PASS DEV cap 2M                            PASS prod SOL usdcEq 5.00 accepts
PASS DEV seed 10M                          PASS prod SOL below 0.01 SOL abs floor rejects
PASS abs floor 1M                          PASS prod user maxTx enforced (5M>4M rejects)
PASS abs SOL floor 10M                     PASS dev USDC 3M rejects by $2 cap (not prod min)
PASS minWagerFloor prod=3M                 PASS dev USDC 1M accepts
PASS minWagerFloor dev=1M                  PASS dev USDC 2.01M rejects ($2 cap)
PASS prod USDC 2.99 rejects                PASS vFloor prod USDC 2.99 -> at least $3
PASS prod USDC 2.999999 rejects            PASS vFloor prod USDC 3M null
PASS prod USDC 3.00 accepts                PASS vFloor prod SOL 15M@200usd null
PASS prod USDC 4.99 accepts (not Jupiter)  PASS JUP min order 5M
PASS prod USDC 5.00 accepts
SUMMARY 25/25 pass
```

---

## 5. Sub-Agent Skill Execution Audit Table

| Skill | Loading mechanism | Result |
|---|---|---|
| `rabbit_hole_protocol` | OpenCode `skill` tool, exact ID | **SUCCESS** (first attempt) |
| `quality_gate_engineer` | `skill` tool, exact ID | **SUCCESS** |
| `outcome_verification_engineer` | `skill` tool, exact ID | **SUCCESS** |
| `reconciliation_engineer` | `skill` tool, exact ID | **SUCCESS** |
| `code_review_engineer` | `skill` tool, exact ID | **SUCCESS** |
| `adversarial_test_engineer` | `skill` tool, exact ID | **SUCCESS** |
| `security_validation_engineer` | `skill` tool, exact ID | **SUCCESS** |

**Loaded via `skill` tool:** all 7. **Denied:** none. **Canonical disk fallback:** none. **Missing/skipped:** none. **SKILL_DRIFT:** none.

---

## 6. Residual Notes / Next Gate Prerequisites

1. **No overall acceptance claimed here.** `STAGE_C_GATE: PASS` is bounded to local/static/fake-seam evidence. Live Telegram/Discord delivery, real SOL→USDC quoting, and on-chain minimum enforcement were deliberately **not** exercised (prohibited this stage). Those remain the orchestrator's live-gate decision if required.
2. **Evidence-tier caveat.** The `tests/phase12.minWager.test.ts` "zero sends" assertion is a unit-level directional check (a counter incremented after the throwing guard). The stronger proof of "reject before send" is the **static call ordering** in `pmamm.ts:307` (before instruction build) and `pmamm.ts:1190` (before `sendGuardedTransaction` at `:1225`); both inspected and confirmed.
3. **Pre-existing residual (not a Phase 12 regression):** Telegram confirm-time SOL refloor is `1n` in production (`telegram.ts:2209-2218`; identical at HEAD line `2116`). This is **not** a bypass — first-pass `validateWagerFloor` (SOL `$3` USD-equivalent) and `assertWagerSpendCaps` in `executeSolWager` enforce `$3` before send. `assertPreTx1SolWagerFloor` defaults to the `$1` absolute floor (`pmamm.ts:1124`) but runs *after* the `$3` guard, so it does not relax it. Optional hardening only; no action required for this phase.
4. **Cross-phase test maintenance:** the `jupPredict.bots.test.ts` re-pin is sound (§3.G). The orchestrator may wish to note it in build memory as an accepted cross-phase maintenance item.
5. **`docs/wagenn_build_memory.md` was NOT modified by Phase 12** (its diff is pure Phase 11 content). If a Phase 12 memory append is expected at phase completion, that remains for the orchestrator/implementer.
6. **Exact fix list if anything fails:** none — no gate failed.

---

## Flags

`SCHEMA_TOUCHED:NO` · `PACKAGE_JSON_TOUCHED:NO` · `JUP_PREDICT_TOUCHED:NO` · `PYTH_RESOLVER_TOUCHED:NO` · `AUTOCLAIM_TOUCHED:NO` · `DEV_SAFETY_CAPS_CHANGED:NO` · `MAX_TX_CAP_CHANGED:NO` · `MAINNET_BROADCAST:NO` · `BOTS_STARTED:NO` · `RAILWAY_TOUCHED:NO` · `GIT_PUSH:NO`

**STAGE_C_GATE: PASS**
