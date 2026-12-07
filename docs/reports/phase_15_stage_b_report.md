# Phase 15 Stage B — Implementation Report (Three Approved Fixes)

**Project:** `/home/xion/wagenn`
**Date:** 2026-12-07
**Phase:** 15 — Stage B (implementation + focused validation)
**Worker:** `build-worker`
**Baseline:** HEAD `e0a5d2c` (`git diff --stat` empty; only audit/Stage A untracked)
**Canonical inputs:** `docs/reports/phase_15_stage_a_report.md`, `docs/reports/wagenn_reality_audit_e0a5d2c.md`

---

## 1. Scope & Gate Status

**Implemented (only the 3 approved fixes):**
1. Valid `executeDepositLiquidity` transaction (compute budget + priority fee + idempotent USDC ATA create + conditional atomic LpPosition rent funding).
2. Shared secret-free redaction + logging at every audited high/medium catch.
3. `/predict` user-paid SOL preflight for Telegram + Discord buy/sell/claim.

**Non-goals honored:** no schema, package, `bun.lock`, `src/workers/pythResolver.ts`, `src/core/jupPredict.ts`, `.env`, Railway, new commands/UX, or dependency changes. No live Solana tx, bot start, canary, deploy, or `git push`.

**Stage B gate status: PASS (bounded to the tested scope).** All focused checks pass; no in-scope critical/high defect remains open. Independent Stage C review/validation is still required by the orchestrator.

**Baseline/prohibited hashes (verified unchanged at the end of the work):**

| File | sha256 |
|---|---|
| `src/db/schema.ts` | `908ff7a497e98a77a837405dd1ae8388ab2328e937940306b146a9738fe5c11b` |
| `package.json` | `1765e3131180564658a834eddb7fe49de7496de25c627300598bc0888a7c9f59` |
| `bun.lock` | `349552a1969942778d2f3d9a3025dd1537a79c6d626d22dfe68ee462953e8e52` |
| `src/workers/pythResolver.ts` | `f6ae630e08c7dd77808d4065cc1ae673647d06075dfa8da4bb331e060b9c24a3` |
| `src/core/jupPredict.ts` | `d45012971240e024737602ea26211490da03614e52524fa90e72bd8c09b3fe77` |

---

## 2. Task Breakdown & Exact Files

### New files
- `src/core/safeError.ts` — one shared redactor/logger:
  - `safeErrorMessage(error)`: extracts `Error.message` / `object.message` / string; redacts PEM blocks, Postgres URLs, HTTP(S)/WS URLs, `api_key|token|secret|private_key|authorization` assignments (and any `*key*` assignment), Bearer tokens, long integer arrays, 64+ hex, 80+ base64, 43–90 base58; caps at 200 chars.
  - `logSafeError(logger, message, error, meta?)`, `logSafeWarn(...)`: inject a redacted `reason` into the structured meta, tolerate a missing logger (console fallback), and never throw.
  - `redactErrorText(raw)` exported for the matrix test.
- `src/core/predictSolPreflight.ts` — `PREDICT_MIN_SOL_LAMPORTS = 5_000_000n`, the exact gas message, a fail-closed retry message, and `checkPredictSolBalance()` (skips when no connection/seam is injected).
- `tests/phase15.depositTx.test.ts` — 10 tests.
- `tests/phase15.logging.test.ts` — 9 tests.

### Modified files
| File | Change |
|---|---|
| `src/core/pmamm.ts` | Rebuilt `executeDepositLiquidity`; added test seams + constants; redacted logging; ledger guard. |
| `src/core/autoClaim.ts` | Removed private `safeErrorMessage`; imports the shared module (no cycle). |
| `src/bots/telegram.ts` | Redacted logging at Co-Host/`/join cohost`/`/resolve`/`/create`/balance-read catches; `/predict` SOL preflight in buy + position actions. |
| `src/bots/discord.ts` | Same set of catches; `/predict` SOL preflight in buy + position actions. |
| `src/index.ts` | Distinguishes DB lookup failure from “No wallet linked”, logs relayer-load failure, wraps `withUserWalletKeypair`/deposit with logging + `finally` scrub; threads `logger` into authority ops. |
| `src/bots/authorityOps.ts` | Optional `SafeLogger`; logs pool-seed and syndication-upsert failures (seed reason is redacted/bounded). |
| `tests/phase14.cohostLedger.test.ts` | Added Phase 15 on-chain read seams; meta-key assertion now includes `reason`. |
| `tests/jupPredict.bots.test.ts` | Added `connection` seam + SOL preflight tests (Telegram buy/claim, Discord buy/claim, funded + read-error); re-pinned `pmamm.ts` / `autoClaim.ts` hashes (9 entries kept). |

**Diff stat (tracked files):** 8 files changed, 633 insertions(+), 74 deletions(-); plus 4 new files (2 src, 2 tests).

---

## 3. Fix 1 — `executeDepositLiquidity` transaction

**Instruction order (verified by test):**
```
[ ComputeBudget.setComputeUnitLimit(1_400_000),
  ComputeBudget.setComputeUnitPrice(priorityMicroLamports),
  createAssociatedTokenAccountIdempotent(USDC, payer=relayer, owner=user)?,
  SystemProgram.transfer(relayer → user, exact shortfall)?,
  ix.depositLiquidity(signer=user, market, amount) ]
```

- **Priority fee:** `getPriorityFeeMicroLamports(...)`; on throw or non-finite/≤0, log `DEPOSIT_PRIORITY_FEE_FALLBACK` (redacted) and use **25,000** µLamports/CU. A fee RPC failure never fails the deposit.
- **ATA create:** idempotent USDC ATA create (payer = relayer) is prepended **only when `getAccountInfo(usdcAta)` is null**.
- **Rent funding:** derives the 145-byte `LpPosition` PDA via `deriveLpPosition(programId, market, user)`. Transfer is prepended **only when the PDA is absent AND user lamports < dynamic rent**; amount = exact shortfall; **cap `<= 2_000_000` lamports**. If the shortfall exceeds the cap, the call returns `RENT_SUBSIDY_EXCEEDS_CAP` before any send/ledger write. No transfer when the PDA exists or the user already has enough.
- **Fee payer/signers:** relayer fee payer, signers `[relayer, user]`; the guarded-send `MAX_TX_BYTES = 1,232` guard is unchanged.
- **Worst-case serialized size:** measured **746 bytes** in the test (full ATA + rent + deposit shape with a 7-key deposit instruction), well under 1,232.
- **Failure handling:** fetch/build/rent/send wrapped in try/catch; logs a single `DEPOSIT_EXECUTION_FAILED` with a redacted `reason`/meta and returns a stable reason (`DEPOSIT_EXECUTION_FAILED`). `BlockhashExpired`/`TransactionExpired` map to `DEPOSIT_UNCONFIRMED` (never claims “no funds moved” after a possible broadcast).
- **Ledger:** `persistLiquidityContribution` is wrapped; a throw is converted to `{ persisted:false, error }`. On `persisted:false`, logs `LIQUIDITY_LEDGER_WRITE_FAILED` including redacted `ledger.error` and returns `executed:true, signature, ledgerPersisted:false, reason:"LEDGER_WRITE_FAILED"`. A confirmed signature is never reported as a failed deposit.
- **LP share read:** failure logs `DEPOSIT_LP_SHARES_READ_FAILED` and keeps `sharesRaw = 0n` (advisory only).
- **Test seams added (production defaults unchanged):** `getAccountInfo`, `getBalanceLamports`, `getRentLamports`, `getPriorityFee`, `persistLedger` (alongside existing `createClient`/`sendGuarded`).

---

## 4. Fix 2 — Logging closure list

All audited catches now call `logSafeError`/`logSafeWarn` (redacted) while preserving user-facing strings:

| Location | Stable log message |
|---|---|
| `telegram.ts` Co-Host | `telegram: cohost deposit failed` |
| `telegram.ts` `/join cohost` | `telegram: join cohost deposit failed` |
| `telegram.ts` `/resolve` | `telegram: resolve failed` |
| `telegram.ts` `/create` | `telegram: create market failed` |
| `telegram.ts` balance read | `telegram: cohost balance read failed` |
| `discord.ts` Co-Host | `discord: cohost deposit failed` |
| `discord.ts` `/join` | `discord: join cohost deposit failed` |
| `discord.ts` `/resolve` | `discord: resolve failed` |
| `discord.ts` `/create` | `discord: create market failed` |
| `discord.ts` balance read | `discord: cohost balance read failed` |
| `index.ts` wallet lookup | `cohost: wallet lookup failed` (now returns `Wallet lookup failed`, not “No wallet linked”) |
| `index.ts` relayer load | `cohost: relayer key load failed` |
| `index.ts` deposit wrapper | `cohost: deposit execution failed` + `finally` key scrub |
| `authorityOps.ts` pool seed | `authorityOps: pool seed failed` (seed reason = `safeErrorMessage`) |
| `authorityOps.ts` syndication upsert | `authorityOps: syndication upsert failed` |

**Redaction proof:** `tests/phase15.logging.test.ts` exercises PEM, Postgres/HTTP/WS URLs, credential assignments, Bearer, integer arrays, 64-hex, 80-base64, 43–90 base58 and the 200-char cap; the Co-Host handler test proves the logged `reason` contains `insufficient lamports` but not the injected URL/API key; logger-throws is swallowed. A static guard asserts every audited site still calls the shared helper and that `autoClaim.ts` no longer defines a private duplicate.

---

## 5. Fix 3 — `/predict` SOL preflight

- Threshold `PREDICT_MIN_SOL_LAMPORTS = 5_000_000n` (0.005 SOL; intentional headroom).
- Exact message: `Jupiter /predict trades require user-paid Solana gas. Deposit at least 0.01 SOL to your /wallet address to trade global markets.`
- Telegram + Discord `handlePredictBuy` and `handlePredictPositionAction` (sell/claim): after the wallet check and before any `getMarket`/`prepareBuyOrder`/`submitOrder`/`buildClosePosition`/`buildClaimPosition`, if `deps.connection` is present the bot reads `getBalance(walletPubkey)`.
  - `< 5_000_000` → alert the exact message and return (0 Jupiter mutations).
  - balance-read error → fail closed with `Could not read your Solana balance to check gas. Please try again in a moment.`
  - no `connection` (unit fakes) → preflight skipped; funded wallets proceed unchanged.
- `src/core/jupPredict.ts` untouched.

---

## 6. Exact Commands / Outputs

| Command | Result |
|---|---|
| `bun run typecheck` | PASS (`tsc --noEmit`, no output) |
| `bun test tests/phase15.depositTx.test.ts tests/phase15.logging.test.ts tests/phase14.cohostLedger.test.ts tests/jupPredict.bots.test.ts tests/phase13.poolSeedCreate.test.ts tests/phase13.poolSeedCard.test.ts` | **84 pass / 0 fail**, 412 expect() calls, 6 files |
| `bun test tests/phase2.telegram.test.ts tests/phase3.discord.test.ts tests/phase3.resolve.test.ts tests/phase9.claimBots.test.ts tests/phase14.cohostEphemeral.telegram.test.ts tests/phase14.cohostEphemeral.discord.test.ts tests/phase14.cohostCard.test.ts` | **191 pass / 0 fail**, 760 expect() calls, 7 files |
| `bun test tests/phase4.launch.test.ts tests/phase13.lpWithdrawBots.test.ts tests/phase14.multiLpSettlement.test.ts tests/phase13.poolSeedSpec.test.ts tests/phase3_5.linking.test.ts tests/phase3_5.regression.test.ts` | **109 pass / 0 fail**, 517 expect() calls, 6 files |
| worst-case deposit tx size (test log) | **746 bytes** (≤ 1,232) |

Full `bun test` was intentionally **not** run (owned by test-worker).

**Repository state (`git status --porcelain`):** only the 8 modified + 4 new implementation/test files and the 2 pre-existing untracked reports. `git diff --stat`: 8 files, +633 / −74 (plus new files).

**Prohibited files:** all five hashes above unchanged; `src/core/pmamm.ts`/`autoClaim.ts` match the re-pinned Phase 15 hashes.

---

## 7. Findings / Decisions / Closed Defects

| ID | Finding | Disposition |
|---|---|---|
| P15-1 | Deposit omitted compute budget (default ~200k → `ComputationalBudgetExceeded`) | **CLOSED** — 1.4M CU + priority fee; tests decode both instructions. |
| P15-2 | Fresh 0-SOL user cannot pay LpPosition PDA rent (`payer = signer`) | **CLOSED** — conditional exact-shortfall relayer transfer in the same tx, capped 2M. |
| P15-3 | Deposit omitted USDC ATA create (fresh wallet `AccountNotInitialized`) | **CLOSED** — idempotent create only when missing. |
| P15-4 | Deposit/preflight/send errors swallowed; no diagnostic | **CLOSED** — shared redacted `DEPOSIT_EXECUTION_FAILED`/`DEPOSIT_UNCONFIRMED` logging. |
| P15-5 | Confirmed signature could be reported as “deposit failed” if ledger threw | **CLOSED** — ledger guarded; returns `executed:true`, `ledgerPersisted:false`. |
| P15-6 | `ledger.error` omitted from the loud ledger log | **CLOSED** — redacted `reason` now carries it. |
| P15-7 | Bot/index/authorityOps catches logged nothing | **CLOSED** — all audited catches wired to `logSafeError`/`logSafeWarn`. |
| P15-8 | `autoClaim` private redactor diverges from the rest of the app | **CLOSED** — one shared `safeError.ts`; no import cycle. |
| P15-9 | Fresh 0-SOL wallets hit opaque Jupiter simulation failures | **CLOSED** — explicit SOL preflight with the exact message; balance errors fail closed. |

**Decisions:** priority fallback 25k (matches existing SDK/manager floor); rent cap 2,000,000 lamports; threshold 0.005 SOL with 0.01 SOL message headroom; DB lookup failure returns a distinct `Wallet lookup failed` reason rather than falsely claiming “No wallet linked”.

---

## 8. Skill Audit

| Skill | Mechanism | Result |
|---|---|---|
| `rabbit_hole_protocol` | OpenCode `skill` tool | SUCCESS |
| `vertical_slice_builder` | OpenCode `skill` tool | SUCCESS |
| `concurrency_state_engineer` | OpenCode `skill` tool | SUCCESS |
| `secure_implementation_engineer` | OpenCode `skill` tool | SUCCESS |
| `unit_test_engineer` | `skill` tool denied (not in `build` library); read canonical `/home/xion/opencode/skillset/engineer/skills/tests/unit_test_engineer.md` | SUCCESS via file read |

**SKILL_DRIFT:** `unit_test_engineer` is a `tests/` skill and was not available through the skill tool; its canonical Markdown was read directly instead. No other drift.

---

## 9. Residual Notes / Next Required Review

- **Evidence tier:** all validation is offline/fake-seam (unit + static guard). No live `simulateTransaction`, no broadcast; the real 0-SOL/1.4M-CU behavior is not live-proven.
- The rent subsidy is bounded per tx (≤2M lamports) but not per day beyond existing velocity limits; monitor the relayer low-balance alert.
- `DEPOSIT_UNCONFIRMED` is intentionally ambiguous (a pre-broadcast build failure that happens to mention expiry could be labelled unconfirmed); it never claims “no funds moved”.
- LpPosition race can over-fund a bounded shortfall; the surplus stays with the user.
- Phase 14/13 behavior preserved; only `plans`/`logger` plumbing changed.
- **Next:** test-worker full suite; Stage C independent code/security review; then an authorized `$0` simulate and a `$2` Co-Host canary before any live claim.

---

## 10. Deliverable Flags

| Flag | Value |
|---|---|
| `SCHEMA_TOUCHED` | **NO** |
| `PACKAGE_JSON_TOUCHED` | **NO** |
| `PYTH_RESOLVER_TOUCHED` | **NO** |
| `JUP_PREDICT_TOUCHED` | **NO** |
| `MAINNET_BROADCAST` | **NO** |
| `BOTS_STARTED` | **NO** |
| `RAILWAY_TOUCHED` | **NO** |
| `GIT_PUSH` | **NO** |

**PHASE15_BUILD: READY_FOR_STAGE_C**

---

## Revision 2 — Stage C P15-C1 / P15-C2 fixes

**Date:** 2026-12-07
**Trigger:** `docs/reports/phase_15_stage_c_report.md` (`STAGE_C_GATE: PARTIAL`) — P15-C1 (Medium, redaction ordering) and P15-C2 (Low, test coverage).
**Scope:** redaction ordering + tests only. No behavior change outside `redactErrorText`; no schema/package/prohibited files, no push/deploy/bots/mainnet.

### P15-C1 — labeled integer-array leak (CLOSED)

**Root cause (PROVEN):** `SECRET_ASSIGNMENT` ran before `LONG_INT_ARRAY`; its value pattern `[^\s,;]+` matched only `[1` of `secretKey=[1,2,…,64]`, so the array regex never saw a full bracket and 63/64 key bytes survived. Bare `arr=[…]` redacted correctly, which the old matrix covered.

**Fix (`src/core/safeError.ts`):**
1. `LONG_INT_ARRAY` now runs **before** `SECRET_ASSIGNMENT`.
2. `SECRET_ASSIGNMENT` value alternatives now consume bracket/brace payloads whole: `\[[^\]]*\]` and `\{[^}]*\}` before the generic `[^\s,;\[\{]+`.

```ts
.replace(BEARER_TOKEN, "Bearer [redacted-bearer]")
.replace(LONG_INT_ARRAY, "[redacted-array]")   // moved BEFORE assignment
.replace(SECRET_ASSIGNMENT, (_m, key) => `${key}=${REDACTED}`)
.replace(LONG_HEX, "[redacted-hex]")
…
```

**Proof (measured, `bun -e` against the real module):**

| Input | Output | digits left |
|---|---|---|
| `secretKey=[1,2,…,64]` | `secretKey=[redacted]` | **0** |
| `privateKey: [1,2,…,64]` | `privateKey=[redacted]` | **0** |
| `key=[1,2,…,64]` | `key=[redacted]` | **0** |
| `secretKey=[0x1,…,0x8]` | `secretKey=[redacted]` | **0** |
| old regex (reference) `secretKey=[1…64]` | `secretKey=[redacted],2,3,…` | **118** |

**New test (`tests/phase15.logging.test.ts`):** `redacts labeled integer arrays without leaking any key bytes` — asserts `secretKey=`, `privateKey:`, `secret_key =`, `key=`, `token:` 64-element arrays leave **zero digits**, no `secretKey=[1,`, no `1,2,3`; plus `secretKey=[0x…]` and `privateKey={a:1,b:2}` leave zero digits. Existing matrix (PEM, DB/HTTP/WS URLs, assignments, Bearer, bounded array, hex, base64, base58, 200 cap) re-ran green — no regression.

### P15-C2 — zero-call coverage (CLOSED)

- **Telegram 0-SOL buy:** snapshot `calls.markets` after navigation, assert **unchanged** at confirm (getMarket skipped) in addition to `prepare=0`, `submit=0`.
- **Telegram 0-SOL claim:** now asserts `claim=0`, **`close=0`**, `submit=0`.
- **Telegram 0-SOL sell (new test):** click Sell, assert **`close=0`**, `claim=0`, `submit=0`, exact gas message.
- **Discord 0-SOL buy:** snapshot `calls.markets` at confirm, assert unchanged + `prepare=0`, `submit=0`.
- **Discord 0-SOL claim:** now asserts `claim=0`, **`close=0`**, `submit=0`.
- **Discord 0-SOL sell (new test):** click Sell, assert **`close=0`**, `claim=0`, `submit=0`, exact message.
- Funded buy paths still assert `prepare=1`, `submit=1` and the success receipt.

### Validation (Revision 2)

| Command | Result |
|---|---|
| `bun run typecheck` | **exit 0** (`tsc --noEmit`, no diagnostics) |
| `bun test tests/phase15.logging.test.ts tests/jupPredict.bots.test.ts tests/phase15.depositTx.test.ts` | **59 pass / 0 fail**, 273 expect() calls, 3 files |

Full `bun test` intentionally not run (test-worker owns the re-run).

### Hashes / scope reconciliation

- Five prohibited files byte-identical: `schema.ts 908ff7a4…`, `package.json 1765e313…`, `bun.lock 349552a1…`, `pythResolver.ts f6ae630e…`, `jupPredict.ts d4501297…`.
- `pmamm.ts 53f1b9ba…`, `autoClaim.ts ff70b54d…` unchanged from Stage B.
- `safeError.ts` now `4b4daae41f367e430ff3379c19b7ae2daee751265cc75e4aaf7a2bcfc4f23652`.
- `git diff --stat`: 8 tracked files, +694 / −74 (delta from Revision 2 = test additions only; `safeError.ts`/`phase15.*.test.ts` are untracked).
- No source behavior change beyond `redactErrorText` ordering/value handling.

### Revision 2 telemetry / flags

| Skill | Mechanism | Result |
|---|---|---|
| `rabbit_hole_protocol` | OpenCode `skill` tool | SUCCESS |
| `unit_test_engineer` | `skill` tool denied (tests-library ID); read canonical `/home/xion/opencode/skillset/engineer/skills/tests/unit_test_engineer.md` | SUCCESS via file read |

**SKILL_DRIFT:** `unit_test_engineer` required the canonical-file fallback again (tool permission denied); no other drift.

`SCHEMA_TOUCHED` NO · `PACKAGE_JSON_TOUCHED` NO · `PYTH_RESOLVER_TOUCHED` NO · `JUP_PREDICT_TOUCHED` NO · `MAINNET_BROADCAST` NO · `BOTS_STARTED` NO · `RAILWAY_TOUCHED` NO · `GIT_PUSH` NO

**FIX_CYCLE_1: READY_FOR_STAGE_C_RERUN**
