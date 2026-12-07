# Phase 9 — Automatic Winner Payout & DM Portfolio Claim: Final Orchestrator Report

**Project:** Wagenn (`/home/xion/wagenn`)
**Date:** 2026-12-07
**Phase:** 9
**Author of record:** Flash-Orchestrator
**Evidence basis:** `arch-worker` read-only investigation; `build-worker` implementation; `test-worker` independent Stage C verification; orchestrator final hash/diff reconciliation.
**Persisted stage reports:** `docs/reports/phase_9_stage_a_report.md`, `docs/reports/phase_9_stage_b_report.md`, `docs/reports/phase_9_stage_c_report.md`.

## 1. Scope & Gate Status

**Objective:**
1. Automatic background winner payout (`auto-claim`) immediately after PREDICT pm-AMM resolution — `PRICE_PYTH` via `pythResolver.ts` or `SOCIAL` via `/resolve` — crediting winning custodial DM users and reclaiming ATA rent without waiting for user action.
2. A non-blocking fail-safe `[ 🏆 Claim ]` action inside DM `/portfolio` on Telegram and Discord, with a clean no-winnings reply or a claim receipt.

**Overall status: `PASS` (bounded to offline/static evidence).** Typecheck, full suite, focused tests, hash/diff audit, race/idempotency, zero-tx safety, and DM-only ownership all pass. Two residuals remain outside the authorized evidence tier:
- **Live mainnet claim/ATA-close/Solscan is `BLOCKED` by the `$0` authorization** — no live transaction was executed.
- **Proof-append SQL has not been exercised against real Postgres** (Medium integration residual; pure-helper/injected-seam semantics are tested; funds are safe on failure).

**Baseline (PROVEN):**
- HEAD `ab0bf64c06190bd236cb00bb945e342c7551ca38d67d07f6b047d03a2cf243a2` (`commit untracked files`), clean working tree before Phase 9.
- Phase 8 is committed at `7a4bfb4`; Phase 7 at `e1e6f99`. This corrects the earlier Phase 8 memory entry that described Phase 8 as uncommitted.
- Baseline SHA-256 preserved:
  - `src/core/jupPredict.ts` `d45012971240e024737602ea26211490da03614e52524fa90e72bd8c09b3fe77`
  - `src/db/schema.ts` `908ff7a497e98a77a837405dd1ae8388ab2328e937940306b146a9738fe5c11b`
  - `package.json` `1765e3131180564658a834eddb7fe49de7496de25c627300598bc0888a7c9f59`
  - `bun.lock` `349552a1969942778d2f3d9a3025dd1537a79c6d626d22dfe68ee462953e8e52`
  - `src/workers/pythResolver.ts` baseline `6bcc4a9c…` → final `f6ae630e…` with exactly `+14/−0` hook only.

## 2. Task Breakdown & Exact Files Changed

**New source:**
- `src/core/autoClaim.ts` (657 lines) — shared idempotent claim service, per-`(marketPda,userId)` coalescing, on-chain winning balance check, guarded relayer claim, atomic proof append, best-effort DM notifier.

**New tests:**
- `tests/phase9.autoClaim.test.ts` (602 lines)
- `tests/phase9.hooks.test.ts` (287 lines)
- `tests/phase9.claimBots.test.ts` (604 lines)

**Modified tracked (`git diff --stat`):**
```text
 src/bots/authorityOps.ts  |  29 +-
 src/bots/discord.ts       | 114 ++++++++++
 src/bots/telegram.ts      |  92 ++++++----
 src/index.ts              |  50 +++++
 src/workers/pythResolver.ts | 14 ++++
 tests/jupPredict.bots.test.ts | 48 +++++-
 6 files changed, 347 insertions(+), 30 deletions(-)
```

**Final docs-inclusive tracked diff:** `docs/wagenn_build_memory.md` adds 42 lines, so the final `git diff --stat` is 7 files, **+389/−30** (the six code/test files above plus the memory append). The Phase 9 reports are untracked.

**Docs:** `phase_9_stage_a_report.md`, `phase_9_stage_b_report.md`, `phase_9_stage_c_report.md`, this final report; `docs/wagenn_build_memory.md` Phase 9 entry appended.

**Prohibited/untouched (hashes/diff verified):** `src/core/jupPredict.ts`, `src/db/schema.ts`, `package.json`, `bun.lock`, `src/core/pmamm.ts`, `src/workers/cardBroadcaster.ts`, `.env`, Railway.

## 3. Grounded Findings / Decisions / Closed Defects

### Existing claim flow
- `scripts/claim-payout.ts` contains the only prior claim implementation: winning mint from `client.fetchMarket`, winning ATA balance check (0/missing → skip with zero tx), `withUserWalletKeypair` AES-256-GCM decrypt/sign, `buildClaimWinningsInstruction`, `sendGuardedTransaction` with relayer fee payer, proof append, and `finally` secret scrub.
- `src/core/pmamm.ts` `claimWinnings` **atomically closes both outcome ATAs** and reclaims rent; a separate SPL `CloseAccount` would fail (`InvalidAccountData`). The new service uses the existing instruction only.

### Auto-claim service
- `claimUserMarketWinnings` order: `LIVE_TRADING_ENABLED` guard first (zero DB/RPC/decrypt when false) → require RESOLVED + winningSide → require custodial wallet/encrypted columns → fetch on-chain market/winning mint → read winning ATA balance → zero/throw → `NOTHING_TO_CLAIM` with zero decrypt/tx → `withUserWalletKeypair` + `buildClaimWinningsInstruction` + `sendGuardedTransaction`; success only on `sent === true && signature`.
- `amountUsdcE6` is the winning raw 6-decimal balance, matching `scripts/claim-payout.ts` (1:1 USDC redemption assumption inherited).
- Proof append uses the existing `" | claim: "` delimiter and an atomic SQL duplicate guard (`position(sig in col) = 0`); multiple entries are supported by `/metrics`/`verify-phase4.ts`, and cards strip the claim segment.
- Per-`(marketPda,userId)` in-flight promise map coalesces simultaneous auto/manual claims; the map entry is removed on settle so a failed auto-claim can be retried manually. On-chain balance/closed-ATA state is the durable idempotency after restart.
- `autoClaimResolvedMarket` queries distinct custodial participants from `trades` joined to `users`, processes sequentially with per-user `try/catch`, never throws into the resolver, and sends best-effort DM receipts after a successful claim. DM failures never roll back the claim.
- Auto claims use the `auto:<userId>` velocity/idempotency pseudo-key so automation does not consume the human trade budget.

### Hooks
- `PRICE_PYTH`: the normal resolver path already exposes `onMarketResolved`; `src/index.ts` wires it to `autoClaimResolvedMarket` without awaiting it in the loop. The already-resolved reconcile branch gets one guarded `+14/−0` fire-and-forget hook so crash/reconcile cases are covered. No loop/timing/query changes.
- `SOCIAL`: `authorityOps.resolveSocialMarket` accepts an injected optional `onResolved` hook, invoked only after `sent === true && signature`, fire-and-forget; no `autoClaim` import (no cycle).
- Both hooks catch/log errors and never block or throw into the resolver/reply path.

### DM `/portfolio` claim
- Telegram DM-only claim action uses existing `c:<shortCode>:USDC` (15 bytes ≤64); Discord DM-only components use the same callback (≤100). Group/non-DM surfaces expose no claim button and forged taps are refused.
- Ownership is server-derived from `ctx.from.id` / `interaction.user.id`; callback payloads contain no user IDs.
- Exact messages verified verbatim:
  - `No winnings to claim for <WGN-XXXX> — either your payout was already auto-credited to your wallet or you hold no winning shares.`
  - `🏆 Claimed $X.XX USDC from <WGN-XXXX>` + Solscan link.
  - Auto DM: `🏆 Auto-paid $X.XX USDC from WGN-XXXX — already in your wallet` + Solscan link.
- RPC failures return a clean retryable message; bot handlers do not crash.
- Existing unresolved-market CASHOUT/Claim USDC/Claim SOL behavior was preserved; resolved markets gain the single `🏆 Claim <code>` action.

### Test-audit adaptation
- `tests/jupPredict.bots.test.ts` previously required `pythResolver.ts` byte-identical to HEAD. The authorized Phase 9 hook makes that impossible. The adaptation removes only that byte-equality assertion, keeps byte-equality for all other prohibited files, and adds a stronger check: `removed === 0`, `added ≤ 20`, and the `Phase 9`/`onMarketResolved` markers. Manual diff review confirms the hook is confined to the reconcile branch. This is accepted, not a weakened test.

## 4. Exact Verification Commands & Observed Outputs

All commands run from `/home/xion/wagenn` by the independent `test-worker` on the final tree (Bun 1.4.5).

| Command | Exit | Observed output |
|---|---:|---|
| `bun run typecheck` (`tsc --noEmit`) | 0 | No diagnostics. |
| `bun test` (full, no filter) | 0 | **808 pass, 0 fail**, 4,720 expect() calls, **28 files**, **2.64s**. |
| `bun test tests/phase9.autoClaim.test.ts tests/phase9.hooks.test.ts tests/phase9.claimBots.test.ts` | 0 | **24 pass, 0 fail**, 112 expect() calls, 3 files, 2.29s. |
| `git diff --numstat HEAD -- src/workers/pythResolver.ts` | 0 | `14  0 src/workers/pythResolver.ts` (pure addition, single reconcile hook). |
| `git diff --stat HEAD` | 0 | 6 files changed, **347 insertions(+), 30 deletions(-)**. |
| `git status --porcelain` | 0 | Authorized Phase 9 set only (see §5). |
| `sha256sum …` | 0 | `jupPredict.ts`, `schema.ts`, `package.json`, `bun.lock` match baseline; `pmamm.ts`/`cardBroadcaster.ts` empty diff. |

**Race / idempotency / safety evidence:**
- Simultaneous auto + manual → `inFlightClaimCount() === 1`, **1 `sendGuarded`**, **1 decrypt**, both results `CLAIMED`.
- 0 winning balance / closed ATA → `NOTHING_TO_CLAIM`, **0 send, 0 decrypt**.
- `LIVE_TRADING_ENABLED=false` → `LIVE_TRADING_DISABLED`, **0 send/decrypt/fetchMarket/balance**.
- Simulated/sent:false → `LIVE_TRADING_DISABLED`, no proof append.
- Failure isolation: User A throws, User B claims; manual retry after auto failure succeeds (2 sends).
- Exact messages, DM-only ownership, `c:<code>:USDC` 15 bytes, group refusal, and Phase 8 `j:` routing all verified.

**Final `git status --porcelain`:** see the orchestrator completion report; the working tree contains only the authorized Phase 9 source/test/docs changes. The Phase 5/7/8 baseline is committed at `ab0bf64`; no commit/push.

## 5. Sub-Agent Skill Execution Audit Table

| Worker / skill | Mechanism | Result |
|---|---|---|
| arch-worker — `rabbit_hole_protocol`, `repository_investigator`, `implementation_blueprinter`, `security_architect` | `skill` tool | SUCCESS |
| arch-worker — `concurrency_state_engineer` | `skill` tool denied twice; canonical disk fallback | SUCCESS via fallback; **SKILL_DRIFT** |
| build-worker — `rabbit_hole_protocol`, `vertical_slice_builder`, `concurrency_state_engineer`, `secure_implementation_engineer` | `skill` tool | SUCCESS |
| build-worker — `unit_test_engineer` | `skill` tool denied twice; canonical `skills/tests/unit_test_engineer.md` fallback | SUCCESS via fallback; **SKILL_DRIFT** |
| test-worker — `rabbit_hole_protocol`, `quality_gate_engineer`, `outcome_verification_engineer`, `reconciliation_engineer`, `code_review_engineer`, `security_validation_engineer`, `adversarial_test_engineer` | `skill` tool | SUCCESS; no SKILL_DRIFT |
| orchestrator — `rabbit_hole_protocol`, `build_memory_keeper` | `skill` tool | SUCCESS |

**Loaded via `skill` tool:** all rows except the two disclosed fallbacks.
**Read from canonical disk path after denial:** `concurrency_state_engineer`, `unit_test_engineer`.
**Missing/skipped:** none silently; both denials are disclosed SKILL_DRIFT.

## 6. Residual Notes / Next Gate Prerequisites

1. **Live mainnet claim/ATA-close/Solscan (`BLOCKED` by authorization):** no real claim was broadcast; evidence is offline/static with injected fakes and `LIVE_TRADING_ENABLED=false`. A controlled live claim canary requires explicit spend authorization, monitoring, and rollback notes.
2. **Proof-append SQL real Postgres (`NOT VERIFIED`, Medium):** the atomic `CASE … || ' | claim: '` + `position(sig)=0` update is typechecked and pure-helper tested, but not exercised against a real DB. Funds are safe on failure (caught/logged), but multi-signature compounding/duplicate guard should be integration-tested before release.
3. **Discord DM notifier (`NOT EXERCISED`, Low):** `client.users.fetch().send()` is injected/best-effort; offline tests do not exercise the real DM sender.
4. **Minor (Low/cosmetic):** `ALREADY_CLAIMED` reason is declared but unused (zero balance → `NO_WINNING_BALANCE`); receipt formatting truncates sub-cent remainders; payout-unit 1:1 assumption inherited from `claim-payout.ts`.
5. **Restart safety:** in-process lock is lost on restart; on-chain closed ATAs + mandatory simulation keep the claim effectively-once. Pure-losing users' ATAs remain open (matches existing CLI); winners' ATAs close.
6. **No commit/push/deploy/mainnet/bot:** HEAD remains `ab0bf64`; Phase 9 changes are uncommitted.

## 7. Final Verdict

**Overall Phase 9 status: `PASS` (bounded to offline/static verification).** The auto-claim service, PRICE_PYTH/SOCIAL hooks, proof append, DM fail-safe claim, exact messages, race coalescing, zero-tx safety, and prohibited-file integrity are implemented and independently verified. Live mainnet claim/ATA-close/Solscan remains `BLOCKED` by the `$0` authorization; real-Postgres proof-append integration is a disclosed residual to close before release. No push, deploy, bot start, or mainnet spend was performed.
