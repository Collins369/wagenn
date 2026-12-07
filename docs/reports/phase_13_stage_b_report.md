# Phase 13 Stage B — Implementation Report: Optional `/create` Pool Seeding + LP Auto-Settlement

**Project:** Wagenn (`/home/xion/wagenn`)
**Date:** 2026-12-07
**Phase:** 13
**Stage:** B — implementation + focused verification
**Worker:** build-worker (execution specialist)
**Baseline HEAD:** `608f5c5d82583f35a9f6988331010e9da56abd7960c0469193930c9705e0aebf` (clean tree; only untracked `phase_13_stage_a_report.md`)
**Canonical inputs:** `docs/reports/phase_13_stage_a_report.md`, `docs/wagenn_blueprint.md`, `@pm-amm/sdk@0.2.0`, Phase 9/10/11 code + tests.

---

## 1. Scope & Gate Status

**Objective (Stage B):** implement the Stage A-approved slice only:
1. Optional leading `<pool>` seed for `/create` PRICE_PYTH + SOCIAL, $2.00–$10.00.
2. Pre-flight validation, create-then-seed, and seed outcome/card hints.
3. Corrected post-resolution LP settlement `claimLpResiduals → claimWinnings`
   (never `withdrawLiquidity`), auto + DM fail-safe.

**Gate status: PASS (implementation)** — bounded to implemented code and the
focused/affected offline test evidence below. Broader acceptance (full suite,
integration/E2E, live) remains with the test-worker and orchestrator.

**Hard constraints honoured:**
- Five prohibited files unchanged (hashes re-verified, §5).
- No schema change; no new dependency; no live tx; no bot start; no deploy; no push.
- `src/workers/pythResolver.ts` untouched; auto-withdraw triggered through the
  existing `autoClaimResolvedMarket` hooks.
- Seed range $2–$10 enforced regardless of dev-cap mode; `MAX_SEED_USDC_E6`
  ($10), `MAX_WAGER_USDC_E6` ($2), and user `maxTxUsdcE6` unchanged. `50` rejects.

---

## 2. Task Breakdown & Exact Files Changed

**Modified (9):**
- `src/config.ts` — added `MIN_POOL_SEED_USDC_E6 = 2_000_000n` (no cap raised).
- `src/core/pythCreateSpec.ts` — optional pool prefix parser (`parsePoolToE6`, `splitPoolPrefix`), `poolUsdcE6` on both specs, `INVALID_POOL`, seeded classifier routing, seeded usage examples.
- `src/bots/authorityOps.ts` — `PoolSeedOutcome`/`SeedLiquidityExecutor`, pre-flight (`runPoolSeedPreflight`), create→persist→seed (`runPoolSeed`, `seed:<pda>`), PRICE creator resolution, seed outcome on PRICE + SOCIAL success, `lp_positions` verification.
- `src/core/pmamm.ts` — `markLpPositionsWithdrawnForUser` (transactional, clamped); pre-resolution-only doc comment on `buildWithdrawLiquidityInstruction`; `markLpPositionWithdrawn` untouched.
- `src/core/autoClaim.ts` — `withdrawUserMarketLiquidity` (`claimLpResiduals → claimWinnings`, 1.4M CU, idempotent YES/NO ATA create, separate `inFlightLp`), USDC-delta receipt, proof/mark/dirty on real send; LP participant loop in `autoClaimResolvedMarket` + counters; `withdrawLpResultMessage`; LP seams.
- `src/bots/cardRenderer.ts` — claim asset union includes `LP` via separate `isClaimAsset`; quote (`a:`/`b:`) parsing unchanged.
- `src/bots/telegram.ts` — seed success/failure confirmation hints; DM-only `💧 Withdraw LP <CODE>` button + `c:<CODE>:LP` handler; `withdrawLiquidity` dep.
- `src/bots/discord.ts` — same seed hints, DM LP button (`loadLpClaimRows`) + handler; `withdrawLiquidity` dep.
- `src/index.ts` — single shared `createLiquidityDepositor` + `createUsdcBalanceReader`; wired into both bots' `/create` seed service and `/join cohost`; `withdrawLiquidity` service wired from the shared autoClaim deps.

**New tests (6, 2472 lines):**
- `tests/phase13.poolSeedSpec.test.ts` (160)
- `tests/phase13.poolSeedCreate.test.ts` (538)
- `tests/phase13.poolSeedCard.test.ts` (414)
- `tests/phase13.lpWithdrawCore.test.ts` (497)
- `tests/phase13.lpWithdrawAuto.test.ts` (281)
- `tests/phase13.lpWithdrawBots.test.ts` (582)

**Diff stat (tracked src):** 9 files changed, 1465 insertions(+), 169 deletions(-).

---

## 3. Grounded Findings / Decisions / Closed Defects

### A. Parser (closed)
- Added pure `parsePoolToE6` + `splitPoolPrefix`. The prefix is consumed only when
  the remainder begins with a recognized legacy (`PRICE_PYTH`), natural
  (`<ticker> above|below`), or SOCIAL (quote) head — so `1INCH` is a ticker, not a
  pool. Accepts optional `$`, `_`/`,` groups, up to 6 decimals.
- `5 PRICE_PYTH …`, `$5 XRP above …`, `5 "Will …?" 15m` parse `poolUsdcE6`;
  malformed/zero pool → `INVALID_POOL`. Pool-less forms return `poolUsdcE6: null`
  with byte-identical question/expiry/canonical hash.
- Usage updated to seeded `$2–$10` examples (no `50` seed example).

### B. Pre-flight + create-then-seed (closed)
- PRICE now resolves the creator by platform identity (as SOCIAL already did) only
  for seeded creates. Pre-flight runs BEFORE `createMarketWithAuthority`: wallet +
  all encrypted key columns, `$2.00 ≤ seed ≤ $10.00` (always, independent of
  dev-cap mode), `seed ≤ creator.maxTxUsdcE6`, live USDC ATA `≥ seed`
  (missing ATA/read error → 0). Deterministic failure ⇒ zero create/seed txns and
  zero DB writes.
- Ordering: create → simulation gate → persist market/syndication → only on
  `sent === true && signature` seed with `seed:${marketPda}`. Dedup hit with a
  pool returns `seed:{executed:false, reason:"EXISTING_MARKET"}` and does not seed.
  Seed failure keeps the created market/card and returns `executed:false`.
- `runPoolSeed` re-reads `lp_positions` after seed and surfaces a `warning` if the
  ledger row is missing/withdrawn (`executeDepositLiquidity` swallows DB errors).

### C. Corrected LP mechanism (closed)
- Post-resolution settlement is one guarded transaction:
  `ComputeBudgetProgram.setComputeUnitLimit(1_400_000)` → idempotent YES/NO ATA
  creates → `claimLpResiduals` → `claimWinnings`. No `withdrawLiquidity`; no
  separate `CloseAccount`. Raw `BigInt(lp.shares)` + checkpoint/cum values are
  used (not DB scaled shares).
- `shares==0 && excess==0` → `NOTHING_TO_WITHDRAW:ZERO_SHARES`;
  `checkpoints==cums && excess==0` → `ALREADY_SETTLED`; both with zero
  decrypt/send. No LP position → `NO_LP_POSITION`.
- USDC delta measured before/after (null → null). Proof appended only when the
  market already carries a resolution proof (`" | claim: "` format).
  `markLpPositionsWithdrawnForUser` + syndication dirty on a real send.
- Separate `inFlightLp` map coalesces auto+manual into one send/decrypt; retry
  works after failure. `LIVE_TRADING_ENABLED=false` → before any fetch/decrypt/send.
- `autoClaimResolvedMarket`: trader claims first, then a separate try/catch LP
  loop over non-withdrawn `lp_positions` joined to key-bearing users; counters
  `lpWithdrawn/lpSkipped/lpFailed`; LM failure never affects the trader summary or
  throws.
- **No schema change.** `markLpPositionWithdrawn` (single-row) unchanged.

### D. DM fail-safe (closed)
- DM `/portfolio` shows `💧 Withdraw LP <CODE>` (`c:<CODE>:LP`, 14 bytes ≤64/≤100)
  only for resolved markets where the caller has a non-withdrawn `lp_positions`
  row. Telegram `/portfolio` is DM-only; Discord gates on `isDirectMessage`.
  Group/forged taps are refused (server-derived user; zero service calls).
- Message copy implemented and unit-tested; success marks syndications dirty.

---

## 4. Exact Verification Commands & Observed Outputs

All commands run offline; `LIVE_TRADING_ENABLED` never true; no network/tx/bot.

| Command | Observed outcome |
|---|---|
| `bun run typecheck` | exit 0, no diagnostics |
| `bun test tests/phase13.poolSeedSpec.test.ts tests/phase13.poolSeedCreate.test.ts tests/phase13.lpWithdrawCore.test.ts tests/phase13.lpWithdrawAuto.test.ts tests/phase13.lpWithdrawBots.test.ts tests/phase13.poolSeedCard.test.ts` | **49 pass, 0 fail**, 238 expect() calls, 6 files |
| `bun test tests/phase2.telegram.test.ts tests/phase2.card.test.ts tests/phase2.wallet.test.ts tests/phase2.web.test.ts tests/phase2.workers.test.ts tests/phase3.discord.test.ts tests/phase3.resolve.test.ts tests/phase3.pyth.test.ts tests/phase3.remediation.test.ts tests/phase4.launch.test.ts tests/phase10.socialCreate.test.ts tests/phase11.createCard.test.ts tests/phase11.predictEphemeral.test.ts tests/phase12.minWager.test.ts tests/phase9.autoClaim.test.ts tests/phase9.claimBots.test.ts tests/phase9.hooks.test.ts tests/pythCreateSpec.test.ts tests/pythCreatePersist.test.ts tests/pythFeeds.test.ts + 6 phase13 files` | **572 pass, 0 fail**, 2708 expect() calls, 26 files |
| `git status --porcelain` | 9 modified src files + 6 new tests + untracked Stage A report; prohibited files unmodified |
| `git diff --stat -- src` | 9 files, 1465 insertions(+), 169 deletions(-) |
| `sha256sum` prohibited files | matches baseline (see §5) |

**NOT run (per scope/ownership):** full `bun test` (test-worker owns it), bot start, live Telegram/Discord, on-chain transactions, `e2e:canary`, deploy, `git push`.

---

## 5. Baseline Hash Verification

```
908ff7a497e98a77a837405dd1ae8388ab2328e937940306b146a9738fe5c11b  src/db/schema.ts
1765e3131180564658a834eddb7fe49de7496de25c627300598bc0888a7c9f59  package.json
349552a1969942778d2f3d9a3025dd1537a79c6d626d22dfe68ee462953e8e52  bun.lock
d45012971240e024737602ea26211490da03614e52524fa90e72bd8c09b3fe77  src/core/jupPredict.ts
f6ae630e08c7dd77808d4065cc1ae673647d06075dfa8da4bb331e060b9c24a3  src/workers/pythResolver.ts
```
All **unchanged** vs Stage A baseline.

**Flags:** `SCHEMA_TOUCHED=NO`, `PACKAGE_JSON_TOUCHED=NO`,
`JUP_PREDICT_TOUCHED=NO`, `PYTH_RESOLVER_TOUCHED=NO`, `MAINNET_BROADCAST=NO`,
`BOTS_STARTED=NO`, `RAILWAY_TOUCHED=NO`, `GIT_PUSH=NO`.

---

## 6. Sub-Agent Skill Execution Audit Table

| Skill | Loading mechanism | Result |
|---|---|---|
| `rabbit_hole_protocol` | `skill` tool, exact ID | SUCCESS |
| `vertical_slice_builder` | `skill` tool, exact ID | SUCCESS |
| `concurrency_state_engineer` | `skill` tool, exact ID | SUCCESS |
| `secure_implementation_engineer` | `skill` tool, exact ID | SUCCESS |
| `unit_test_engineer` | `skill` tool denied twice; canonical disk fallback (`skills/tests/unit_test_engineer.md`) | SUCCESS via fallback; **SKILL_DRIFT** |

---

## 7. Residual Notes / Next Gate Prerequisites

1. **Stage C / test-worker:** independent full-suite run, adversarial review of the
   coalescing/live-gate paths, and acceptance mapping. This report does not
   self-certify overall task acceptance.
2. **Live evidence absent (by authorization):** all verification is unit/fake.
   On-chain `claimLpResiduals → claimWinnings` and real seeded deposit remain
   unverified against Mainnet; no live tx was attempted.
3. **Ledger reconciliation:** `runPoolSeed` warns (does not fail) when the
   `lp_positions` row is missing; full reconciliation of deposit-vs-ledger is a
   follow-up (no schema change).
4. **`MARKET_CREATION_MAX_SOL_LAMPORTS` / caps:** untouched; only the new
   `MIN_POOL_SEED_USDC_E6` constant was added.
5. **Build memory:** intentionally not updated (Stage B instruction); update at
   Phase 13 completion.

---

## Revision 2 — Stage C stale-guard/coverage fixes

**Trigger:** `docs/reports/phase_13_stage_c_report.md` returned `STAGE_C_GATE: FAIL`
because the full suite was 944/946. Both failures were in the pre-existing,
unmodified `tests/jupPredict.bots.test.ts` static audit: its
`PROTECTED_FILE_HASHES` still pinned `src/core/pmamm.ts` → `fe293404…` and
`src/core/autoClaim.ts` → `787d7154…` (the HEAD blobs), while Phase 13's
authorized edits changed them to `6dc2afd5…` and `c6e7e4b7…`. Stage B's
`572/0` subset omitted this file, so it masked the conflict.

**Root cause (PROVEN):** `git show HEAD:src/core/pmamm.ts | sha256sum` =
`fe293404…` and `git show HEAD:src/core/autoClaim.ts | sha256sum` = `787d7154…`
— i.e. the stale pins equal the HEAD blobs. The failure was a guardrail that was
not updated in lockstep with the authorized Phase 13 file set, not an
implementation defect.

### Changes (test-only; no `src/` behavior change in this revision)

`tests/jupPredict.bots.test.ts` (`+31/−10`), following the Phase-12
`canonical.ts` precedent:
- **Re-pinned** `src/core/pmamm.ts` → `6dc2afd5af5afee39bc6d1fd7183da1506712bf2ca71fbe015a62b1cb5621eb1`
  and `src/core/autoClaim.ts` → `c6e7e4b7f54f2dcc85f8da58dabc6bbb779fc33bdde8c04df01828eb014880d8`.
- **Excluded** those two (plus the already-excluded `canonical.ts`) from the
  `git diff --name-only HEAD` pre-commit gate via `UNCOMMITTED_AUTHORIZED`, since
  they are uncommitted authorized edits. They remain **byte-for-byte hash-locked**.
- **Added** `src/core/jupPredict.ts` → `d4501297…` to `PROTECTED_FILE_HASHES` so
  all five Phase 13 prohibited files are covered by the guard (strengthening);
  it is unchanged vs HEAD, so it stays in the diff gate. Count
  `toHaveLength(8)` (5 prohibited + pmamm + autoClaim + canonical).
- Prohibited protection preserved: `schema.ts`, `package.json`, `bun.lock`,
  `pythResolver.ts`, `jupPredict.ts` remain in both the sha256 and diff gates.

`tests/phase13.poolSeedCreate.test.ts` (coverage additions):
- Affirmative boundaries: `$2` (`2_000_000n`) and `$10` (`10_000_000n`) seeds are
  accepted (create 1 / seed 1 / market + lp row), and `$1.99`/`$10.01`/`50` are
  rejected with 0 create / 0 seed / 0 DB writes.
- Simulated/dry-run create (`sent:false`, `signature:null`) for both PRICE_PYTH
  and SOCIAL ⇒ `SIMULATED`, **no seed call**, zero DB writes (market-simulation
  contract preserved).

### Validation (this revision)

| Command | Observed outcome |
|---|---|
| `bun run typecheck` | exit **0**, no diagnostics |
| `bun test tests/jupPredict.bots.test.ts tests/phase13.poolSeedCreate.test.ts tests/phase13.poolSeedSpec.test.ts tests/phase13.lpWithdrawCore.test.ts` | **69 pass, 0 fail**, 347 `expect()`, 4 files, exit 0 |
| `bun test tests/jupPredict.bots.test.ts -t "prohibited files"` | **2 pass, 0 fail** (28 filtered), 4 expects |
| In-memory mutation probe (all 5 prohibited files) | each `matches-pin:true`, `mutation-detected:true` (no repo file modified) |
| `git diff --name-only HEAD` prohibited five + diff-gate set | empty (unchanged) |
| `git diff --name-only HEAD` authorized files | only `src/core/autoClaim.ts`, `src/core/pmamm.ts` (hash-locked, diff-excluded) |
| `sha256sum` prohibited five | matches Stage A baseline exactly |

**Protection proof:** the five prohibited files are present in
`PROTECTED_FILE_HASHES` and (except none are in `UNCOMMITTED_AUTHORIZED`) the diff
gate; a SHA-256 content guard fails on any byte change, demonstrated by hashing a
mutated in-memory copy of each file (hash ≠ pin) without touching the working
tree. Full `bun test` was intentionally **not** run here — the test-worker will
re-run it.

### Skill telemetry (this revision)
| Skill | Loading mechanism | Result |
|---|---|---|
| `rabbit_hole_protocol` | `skill` tool, exact ID | SUCCESS |
| `unit_test_engineer` | `skill` tool denied twice; canonical disk fallback (`skills/tests/unit_test_engineer.md`) | SUCCESS via fallback; **SKILL_DRIFT** |

### Flags (this revision)
`SCHEMA_TOUCHED=NO` · `PACKAGE_JSON_TOUCHED=NO` · `JUP_PREDICT_TOUCHED=NO` ·
`PYTH_RESOLVER_TOUCHED=NO` · `MAINNET_BROADCAST=NO` · `BOTS_STARTED=NO` ·
`RAILWAY_TOUCHED=NO` · `GIT_PUSH=NO`

**FIX_CYCLE_1: READY_FOR_STAGE_C_RERUN** — stale guard corrected (re-pin +
diff-gate exclusion, hash-lock retained) and the two coverage gaps closed; full
suite acceptance remains the test-worker/orchestrator's gate.
