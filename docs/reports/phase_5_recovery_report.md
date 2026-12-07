# Phase 5 — Old-DB Position Recovery & Reconciliation Report

**Date:** 2026-12-06 (UTC)
**Scope:** Old `.env` database (`"nurturing compassion"`), `WGN-PEEN` + `WGN-WRVY`, mainnet-beta
**Authorization:** Mainnet spend explicitly authorized for **Resolution / Cancel / Withdraw / Claim only**
**Report status:** Path B recovery executed and independently verified; 100% vault drain is time-locked by the on-chain program until **2026-12-18T20:45:28Z**.

---

## 1. Scope & Gate Status

| Gate / Criterion | Result | Evidence |
|---|---|---|
| Full DB inquiry (`users`, `markets`, `trades`, `lp_positions`, `fee_ledger`, `group_syndications`) | **PASS** | `/tmp/recovery/db_inquiry.ts`; 5 users, 3 markets, 7 trades, 2 LP rows, 28 fee rows, 4 syndications |
| On-chain market/vault/wallet inquiry | **PASS** | `/tmp/recovery/chain_inquiry.ts` + independent RPC re-queries |
| PEEN resolution/claim audit | **PASS** | Already resolved **YES** on-chain Dec 4; resolve/claim txs found; vault = 3 µUSDC dust |
| WRVY early resolve/cancel | **NOT POSSIBLE** | Both simulations → `6003 MarketNotExpired`; no binary cancel instruction |
| WRVY lossless recovery (Path B) | **PASS** | 3 confirmed live txs; vault 12.121962 → 4.746322 USDC |
| HMD 1:1 pair redemption | **PASS** | Confirmed live tx; +2.899574 USDC |
| No lossy swaps executed | **PASS** | Swap quotes only; no swap instruction broadcast |
| No bots / no Railway prod / no tracked-file changes | **PASS** | No bot process; only `.env` DB + RPC; `git status --short` empty |
| 100% vault drain | **BLOCKED** | $4.746322 remains in WRVY vault until **2026-12-18T20:45:28Z** |
| **Overall verdict** | **PARTIAL** | Path B executed; remaining outcome-dependent value `BLOCKED` by program time-lock |

---

## 2. Task Breakdown & Exact Files Changed

### Repository
- **Tracked repo files modified:** **none** (`git status --short` = empty before this report).
- **Frozen files untouched:** `src/db/schema.ts`, `package.json`, `src/workers/cardBroadcaster.ts`, `docs/wagenn_blueprint.md`, `docs/TASK.md`.
- **No commit / no push.**
- **Untracked operational scripts (only in `/tmp/recovery/`):**
  - `db_inquiry.ts`, `chain_inquiry.ts`, `history.ts`, `simulate.ts`, `quotes.ts`, `execute.ts`
  - Logs/JSON: `chain_inquiry.json`, `history.txt`, `simulate.jsonl`, `execute_preflight*.log`, `execute_live.log`, `final_state.json`, `execution_*.json`
- **This report is a new untracked file:** `docs/reports/phase_5_recovery_report.md` (not committed).

### Database writes (old `.env` DB only)
- `markets` `WGN-PEEN`: `status=RESOLVED`, `winning_side=YES`, `resolution_proof_url` = resolve tx + LP claim + trader claim, `unique_traders=1`, `pool_usdc_e6=0`, `updated_at=now()`.
- `lp_positions` `WGN-PEEN`: `lp_shares_raw=0`, `withdrawn=true`, `updated_at=now()`.
- `lp_positions` `WGN-WRVY`: `lp_shares_raw=0`, `withdrawn=true`, `updated_at=now()`.
- `markets` `WGN-WRVY`: `pool_usdc_e6=0`, `updated_at=now()`; status remains `LIVE`, `winning_side=NULL`.
- `fee_ledger`: unchanged (see §6).

### On-chain writes (mainnet-beta)
| # | Action | Signature |
|---|---|---|
| 1 | `withdrawLiquidity` 100% WRVY LP + create 2 outcome ATAs | `2GGwbHTo5SLDiVs1pnKBVAkgTkxDn5qimRWbR8rsdUifVh2hdWAjXUNS11q3aYUSWLYSTGUE3ejtP3vrSNLMmuqT` |
| 2 | `redeemPair` 4,476,066 (relayer) | `2v3jCUDWg27vDJ3atkakrzF8suqvuKn1wNYGpFP2m7ucsi2ohjyAfGTBBs7SgFqGDNxWDwYvhp7XRKgts3jfcpDW` |
| 3 | `redeemPair` 2,899,574 (HMD custodial) | `3zxn4dTHx3dyWtuMAJisPp4U4pbRLKNApSDur1x2qWK25UoTLnXve8SMQCFPj1m7rDdXpsVWkCdYddQdnb6733Xa` |

No PEEN on-chain write was possible/needed (already resolved + claimed). No WRVY resolve/cancel (time-locked). No swap executed.

---

## 3. Grounded Findings / Decisions / Closed Defects

| ID | Finding | Evidence | Disposition |
|---|---|---|---|
| F1 | **PEEN was already resolved YES on-chain** (Dec 4, 19:30:28Z); DB was stale (`LIVE`, null winner) | Market account `resolved=true`, `winningSide=1`; resolve tx `2ahyQu8...` | **CLOSED** — DB reconciled |
| F2 | **PEEN LP and trader already claimed**; no residuals remain | LP claim tx `5PtB38...` (+$5.417157); trader claim tx `6BCNeD...` (+$1.562840); `claimLpResiduals` sim → `6011 NoResidualsToClaim`; vault = 3 µUSDC | **CLOSED** — only dust remains |
| F3 | **PEEN re-resolution impossible** | `resolveMarket` sim → `6000 MarketAlreadyResolved` | **CLOSED** (idempotent guard) |
| F4 | **WRVY early resolve impossible** | `resolveMarket` YES and NO sims → `6003 MarketNotExpired` | **BLOCKED** until expiry; no bypass attempted |
| F5 | **No binary market cancel exists** | SDK/IDL: `cancel_group_market` only for groups; WRVY is a binary market | **CLOSED** — Path B selected |
| F6 | **WRVY LP exit is lossless/payoff-equivalent** | Sim + live: withdraw-all minted 4,476,066 YES + 9,222,387 NO; redeem 4,476,066 → +$4.476066; residual 4,746,321 NO | **CLOSED** — executed |
| F7 | **HMD 1:1 pair redemption is lossless** | Sim + live: burned 2,899,574 YES + 2,899,574 NO → +$2.899574 USDC | **CLOSED** — executed |
| F8 | **Creator fees are already liquid; no SDK claim exists** | Fee router USDC = 72,469 µUSDC = 1% of $7.246899 volume; IDL `swap` pays `creator_usdc` directly; no creator-fee claim instruction | **CLOSED** — no claim tx needed |
| F9 | **Lossy swaps quantified, not executed** | YES sell ≈ −28.5%; NO sell ≈ −80–82% | **CLOSED** — negative invariant respected |
| F10 | **DB wallet-pubkey audit clean** | All 5 `users.wallet_pubkey` match on-chain owners; the apparent `B1Kh...` mismatch was a typo only in an `/tmp` script, corrected before live execution | **CLOSED** |
| F11 | **PEEN on-chain LP position still exists with shares** | Program has no LP close instruction; market reserves/excess = 0; `claimLpResiduals` = `NoResidualsToClaim` | **DEFERRED** — representational only, zero economic value |
| F12 | **Off-chain fee-ledger LP rebate unsettled** | `fee_ledger` LP_PRO_RATA = $0.021740 (relayer); CREATOR+WAGENN = $0.050728; GROUP_ADMIN = 0 | **DEFERRED** — requires authorized wallet transfer (outside resolve/cancel/withdraw/claim scope) |
| F13 | **Remaining WRVY value is outcome-dependent and time-locked** | Vault 4.746322; YES outstanding 4.746317; NO outstanding 4.746321; unlock 2026-12-18T20:45:28Z | **BLOCKED** — next action in §7 |

---

## 4. Exact Verification Commands & Observed Outputs

| Command | Tier | Observed outcome |
|---|---|---|
| `bun /tmp/recovery/db_inquiry.ts` | Read-only old DB | Identity `railway`/Postgres 18.7; 5 users, 3 markets, 7 trades, 2 LP rows, 28 fee rows, 4 syndications; PEEN `LIVE/null`; WRVY `LIVE/null` |
| `bun /tmp/recovery/chain_inquiry.ts` | Read-only mainnet RPC | PEEN `resolved=true/YES`, vault 3 µUSDC; WRVY `resolved=false`, vault 12,121,962 µUSDC; LP shares 100% relayer both markets |
| `bun /tmp/recovery/history.ts` | Read-only mainnet RPC | PEEN resolve `2ahyQu8...`; LP claim `5PtB38...` (+$5.417157); trader claim `6BCNeD...` (+$1.562840); vault → 3 µUSDC |
| `bun /tmp/recovery/simulate.ts` | `$0` `simulateTransaction` | PEEN resolve `6000`; PEEN LP claim `6011`; WRVY resolve `6003`; WRVY withdraw all + redeem `4476066` success; HMD redeem `2899574` success |
| `bun /tmp/recovery/quotes.ts` | Read-only quote math | 5Fg2 YES −28.50%; B1Kh YES −28.82%; HMD YES −28.27%; HMD NO −79.92%; relayer NO −82.17%; **not executed** |
| `LIVE_TRADING_ENABLED=true bun /tmp/recovery/execute.ts` | Preflight (`dryRunOnly`) | Withdraw+ATAs: 533,472 CU / 594 B; HMD redeem: 17,698 CU / 633 B; zero broadcast |
| `LIVE_TRADING_ENABLED=true bun /tmp/recovery/execute.ts --live` | **Live mainnet write** | 3 txs confirmed, all `err=null`; vault 12,121,962 → 4,746,322; LP shares 0; LP position closed |
| Independent `getParsedTransaction` × 3 | Read-only mainnet RPC | `WithdrawLiquidity` success; `Redeemed 4476066 pairs for 4476066 USDC`; `Redeemed 2899574 pairs for 2899574 USDC` |
| Independent final-state query | Read-only mainnet RPC + DB | WRVY vault 4,746,322; YES outstanding 4,746,317; NO 4,746,321; PEEN vault 3; DB PEEN `RESOLVED/YES`, WRVY `LIVE/null`, both LPs `withdrawn/0` |
| `git status --short` | Repository | Empty (no tracked/untracked repo changes except this new report) |

**Transaction fees:** 40,000 + 40,000 + 45,000 = **125,000 lamports** (paid by relayer).
**Relayer SOL delta:** −1,715,040 lamports = −125,000 fees − 2,976,880 new ATA rent + 1,386,840 LP PDA rent refund.
**Rent note:** 2,976,880 lamports of ATA rent remains recoverable by closing empty ATAs after final claims.

---

## 5. Sub-Agent Skill Execution Audit

| Skill | Loaded via `skill` tool | Read from canonical disk path | Missing / skipped | Notes |
|---|---|---|---|---|
| `rabbit_hole_protocol` | **Yes** | No | No | Governing protocol; actively applied |
| `build_memory_keeper` | **Yes** | No | No | Memory method applied; canonical memory file **not modified** (see §8) |
| `reconciliation_engineer` | **Yes** | No | No | Drove the pre/post reconciliation |
| `outcome_verification_engineer` | **Yes** | No | No | Drove the acceptance matrix |
| `arch-worker` / `build-worker` / `test-worker` | Not invoked | N/A | N/A | No subagents dispatched; no code changes were authorized. Live work was executed by the orchestrator and independently verified against RPC + DB. No `SKILL_DRIFT`. |

**Honesty note:** No worker was asked to load a skill; no worker reports are cited. All evidence above is direct orchestrator evidence from commands actually run.

---

## 6. Creator Fees / Fee Ledger

| Bucket | PEEN (µUSDC) | WRVY (µUSDC) | Total (µUSDC) | Beneficiary |
|---|---:|---:|---:|---|
| LP_PRO_RATA | 3,000 | 18,740 | **21,740** | Relayer `J7VG...` (off-chain ledger) |
| CREATOR | 1,000 | 6,246 | **7,246** | Fee router `9F15...` |
| GROUP_ADMIN | 0 | 0 | **0** | — |
| WAGENN | 6,000 | 37,482 | **43,482** | Fee router `9F15...` |
| **Total** | **10,000** | **62,468** | **72,468** | — |

- On-chain fee-router USDC = **72,469 µUSDC** (1 µUSDC rounding), exactly 1% of $7.246899 total volume.
- `@pm-amm/sdk` has **no creator-fee claim instruction**; 50% of each swap's 2% fee is paid directly to `creator_usdc` (market authority = fee router). The balance is already liquid.
- The `fee_ledger` LP_PRO_RATA rebate ($0.021740) is off-chain bookkeeping in the fee router. It was **not transferred** because a plain wallet-to-wallet transfer is outside the authorized resolve/cancel/withdraw/claim scope.

---

## 7. Residual Notes / Next Gate Prerequisites

### Remaining locked value
- **WRVY vault:** **$4.746322** (4,746,322 µUSDC).
- **Outstanding YES:** 4,746,317 µtokens — 5Fg2 `1,563,646` + B1Kh `1,763,371` + HMD `1,419,300`.
- **Outstanding NO:** 4,746,321 µtokens — relayer `J7VG...`.
- **Unlock:** **2026-12-18T20:45:28Z** (on-chain `end_ts=1797626728`).
- **PEEN:** only 3 µUSDC dust; not economically recoverable.

### Required next actions (after expiry)
1. `resolveMarket` WRVY with the fee router authority (choose YES or NO; §7.1).
2. `claimWinnings` from the winning wallets:
   - **YES wins:** 5Fg2, B1Kh, HMD (requires old-DB decryption; or export those keys first).
   - **NO wins:** relayer only (key is in `.env`).
3. Optionally close empty ATAs to reclaim ~0.00298 SOL rent.
4. Update `markets` WRVY to `RESOLVED` + `winning_side` + `resolution_proof_url`.
5. Only then delete `"nurturing compassion"` if desired.

### 7.1 Outcome choice
Total recovery is invariant (~$4.74632). Distribution differs:
- **YES:** 5Fg2 +$1.563646, B1Kh +$1.763371, HMD +$1.419300; relayer's NO worthless.
- **NO:** relayer +$4.746321; YES wallets worthless.
Choose based on which wallet should receive the residual. If deleting the DB is a priority, **NO** requires only the relayer key in `.env`; **YES** requires the DB (or exported keys) for three custodial wallets.

### DB deletion guidance
**Do not delete the old DB yet.** $4.746322 USDC remains locked until 2026-12-18T20:45:28Z, and final claims may require the DB-encrypted keys of 5Fg2/B1Kh/HMD. Keep it until after the final claims (or export those keys first and choose NO).

---

## 8. Durable Memory Draft (Not Written to Tracked Memory File)

> **Constraint:** `docs/wagenn_build_memory.md` is a tracked file and the user explicitly forbade modifying tracked repo files. The canonical memory file was therefore **not updated**. The following entry is preserved here for a later authorized memory update.

### [2026-12-06] Phase 5 — Old-DB Position Recovery (PEEN + WRVY) (`PARTIAL` — Path B `PASS`, remaining value `BLOCKED` until 2026-12-18)

- **Objective/scope:** Recover all USDC-backed positions from the old `.env` DB for `WGN-PEEN` (`HwoBe...`) and `WGN-WRVY` (`DozPPy...`); mainnet spend authorized for resolve/cancel/withdraw/claim only; no bots, no Railway prod, no tracked-file changes.
- **Baseline:** Clean git tree. Old DB: 5 users, 3 markets, 7 trades, 2 LP rows. PEEN DB `LIVE/null`; WRVY DB `LIVE/null`.
- **Findings:** PEEN already resolved YES on-chain Dec 4; LP claimed $5.417157 and trader claimed $1.562840; vault dust 3 µUSDC. WRVY early resolve blocked by `MarketNotExpired` (6003); no binary cancel. Fee router holds $0.072469 (1% volume), no SDK claim method.
- **Decisions/actions:** Executed WRVY LP withdraw-all + `redeemPair` 4,476,066 (+$4.476066) and HMD `redeemPair` 2,899,574 (+$2.899574). No lossy swaps. Reconciled PEEN DB to RESOLVED/YES; marked both LPs withdrawn/0; zeroed both market pools.
- **Validation:** `$0` simulations passed; 3 live txs confirmed with `err=null`; independent RPC/DB state matched; `git status` clean. Tx fees 125,000 lamports; relayer SOL −0.001715040 (incl. 0.002976880 recoverable ATA rent).
- **Residual/blocker:** WRVY vault $4.746322 + outstanding YES 4.746317 / NO 4.746321, locked until 2026-12-18T20:45:28Z. PEEN LP PDA shares remain on-chain (no close instruction) but zero residuals; DB marks withdrawn. Fee-ledger LP rebate $0.021740 unsettled.
- **Status:** `PARTIAL` (Path B `PASS`; 100% drain `BLOCKED` by time-lock).
- **Next action:** After 2026-12-18T20:45:28Z, resolve WRVY (choose YES or NO), claim winning wallets, update DB, then optionally delete the old DB.

---

## 9. Final Reconciliation Tables

### Vault USDC
| Market | Pre-recovery vault | Post-recovery vault | Delta |
|---|---:|---:|---:|
| WGN-PEEN | 0.000003 | 0.000003 | 0.000000 (unrecoverable dust) |
| WGN-WRVY | 12.121962 | 4.746322 | −7.375640 |

**USDC conservation check:** total across all six wallets + both vaults = **15.174177** pre-recovery and **15.174177** post-recovery (Δ **0.000000**). The $4.746322 still in the WRVY vault is collateral for the outstanding YES/NO tokens, not lost value; it becomes claimable by the winning side after Dec 18.

### Wallet balances (USDC / SOL)
| Wallet | Role | Pre USDC | Post USDC | Pre SOL | Post SOL |
|---|---|---:|---:|---:|---:|
| `5Fg2zM9sMj8LDz88PNJjYyrZVBnvebUdcB9MNVD9hpN2` | TG canary-usdc | 0.462840 | 0.462840 | 0.002976880 | 0.002976880 |
| `B1KhqxdiLne8YvxKKBSV7zHE23AdVfS1qZYRLijEsMrw` | TG canary-sol | 0.000000 | 0.000000 | 0.005000000 | 0.005000000 |
| `J7VGjxQD4UDmST94o73jAWVt8VSUFC9nAutStaEiuVPZ` | Relayer + LP | 2.466414 | 6.942480 | 0.013691462 | 0.011976422 |
| `HMDsDJ2ZGa7eQzA8hCH2QuyrHRLcLaUxaTYuih3QKn1n` | Linked TG+Discord user | 0.050489 | 2.950063 | 0.011650608 | 0.011650608 |
| `BaJ92LuzquB45i2DzZxsmvYyofMQw3sjFEfSNxLVpPjW` | TG user (unused) | 0.000000 | 0.000000 | 0.000000000 | 0.000000000 |
| `9F15drRNcZM15TrS2qbdE76pR7kUNTepRAKUirBdqcL8` | Fee Router | 0.072469 | 0.072469 | 0.001776324 | 0.001776324 |

### Outcome tokens
| Wallet | Pre WRVY YES | Pre WRVY NO | Post WRVY YES | Post WRVY NO |
|---|---:|---:|---:|---:|
| 5Fg2 | 1.563646 | 0 | 1.563646 | 0 |
| B1Kh | 1.763371 | 0 | 1.763371 | 0 |
| Relayer | 0 | 0 | 0 | 4.746321 |
| HMD | 4.318874 | 2.899574 | 1.419300 | 0 |
| **Total** | **7.645891** | **2.899574** | **4.746317** | **4.746321** |

### Transactions
| Action | Signature / Solscan |
|---|---|
| PEEN resolve (historical) | `2ahyQu8yhAh1CNqiFoTE2gjWBkAEeQzouLh8VpgW2DsJ7pWEDBbZrRjmaMgsYdK68Eq19zNkj6uBX9cpR7zqP6pR` |
| PEEN LP claim (historical) | `5PtB38Z2mEPL9cotGDkQkcXjAwnhvdEG278bneoQDiCWY1TVhRvBoVLdYw7iZjAdkNn74P3zsNFewHzanfC2Cu5h` |
| PEEN trader claim (historical) | `6BCNeDqRguucD7Q7sqKNwXxnGdURhfrozpozrrG8SRatKt9mRdCDcMFLDhutJZZjnSYbcVbeyJnks9HE1Pm55X8` |
| WRVY LP withdraw-all | `2GGwbHTo5SLDiVs1pnKBVAkgTkxDn5qimRWbR8rsdUifVh2hdWAjXUNS11q3aYUSWLYSTGUE3ejtP3vrSNLMmuqT` |
| WRVY LP pair redeem | `2v3jCUDWg27vDJ3atkakrzF8suqvuKn1wNYGpFP2m7ucsi2ohjyAfGTBBs7SgFqGDNxWDwYvhp7XRKgts3jfcpDW` |
| HMD pair redeem | `3zxn4dTHx3dyWtuMAJisPp4U4pbRLKNApSDur1x2qWK25UoTLnXve8SMQCFPj1m7rDdXpsVWkCdYddQdnb6733Xa` |
| WRVY resolve/cancel | **Not executed** — simulation `6003 MarketNotExpired` |
| Creator-fee claim | **Not applicable** — fees already liquid in fee router |

**All signatures are canonical `https://solscan.io/tx/<signature>`.**

---

## 10. Final Verdict

- **Path B authorized recovery:** **PASS** — simulated first, executed only lossless recoveries, independently verified on-chain.
- **100% fund recovery:** **PARTIAL / BLOCKED** — $4.746322 remains in the WRVY vault until **2026-12-18T20:45:28Z**; final resolution + claims are program-time-locked. PEEN is fully settled (3 µUSDC dust).
- **Do not delete the old DB yet.** Keep it until the Dec 18 resolution/claims, or export the 5Fg2/B1Kh/HMD keys first.
