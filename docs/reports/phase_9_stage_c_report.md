# Phase 9 Stage C — Independent Verification: Automatic Winner Payout & DM Portfolio Claim

**Project:** Wagenn (`/home/xion/wagenn`)
**Date:** 2026-12-07
**Phase:** 9
**Stage:** C — independent verification (test-worker; not the orchestrator)
**Performed by:** test-worker (independent verifier). This report does **not** self-certify overall task acceptance; that is the orchestrator's authority.
**Canonical inputs:** `docs/reports/phase_9_stage_a_report.md`, `docs/reports/phase_9_stage_b_report.md`, actual working tree, `git diff`, and executed quality gates.
**Workspace:** `/home/xion/wagenn` only. No source/test edits (only this report written). No installs, no package/schema changes, no mainnet transaction, no `e2e:canary`, no bot start, no Railway change, no `git push`. All claim-path verification used injected fakes; `LIVE_TRADING_ENABLED=false` is exercised.

**`STAGE_C_GATE: PASS`** — bounded to offline/static evidence under the stated criteria. See §1 for the gate matrix and §8 for the live-evidence boundary.

---

## 1. Scope & Gate Status

| Gate | Command | Result | Status |
|---|---|---|---|
| Typecheck | `bun run typecheck` (`tsc --noEmit`) | exit 0, no diagnostics | **PASS** |
| FULL suite | `bun test` (no filter) | **808 pass / 0 fail**, 4720 `expect()`, 28 files, 2.64s, exit 0 | **PASS** |
| Focused Phase 9 | `bun test tests/phase9.autoClaim.test.ts tests/phase9.hooks.test.ts tests/phase9.claimBots.test.ts` | **24 pass / 0 fail**, 112 `expect()`, 3 files, 2.29s, exit 0 | **PASS** |
| Baseline hash audit | `sha256sum …` | all four prohibited files match Stage A; pythResolver changed only by the authorized hook | **PASS** |
| Diff / guardrail audit | `git status --porcelain`, `git diff --stat`, `git diff --numstat` | only the authorized Phase 9 file set changed; HEAD `ab0bf64` unchanged | **PASS** |
| Code / security / race review | static inspection of `autoClaim.ts`, hooks, bots, tests | no critical/high defects; required invariants hold | **PASS** |

No regressions: the full suite (28 files / 808 tests) is green with 0 fail and 0 skip. No test was filtered. Pre-existing reports A/B are preserved (untracked, untouched).

**Bounded claim:** PASS covers static inspection + offline tests + integrity/hash audit. It does **not** cover live Solana behavior (real `claimWinnings`, ATA close/rent reclaim, Solscan proof), which is explicitly out of scope / `BLOCKED` on authorization (§8).

---

## 2. Task Breakdown & Exact Files Verified

**New files (untracked):**
| File | Purpose | Verified |
|---|---|---|
| `src/core/autoClaim.ts` (657 lines) | shared idempotent claim service, per-`(marketPda,userId)` coalescing, on-chain balance pre-check, guarded relayer claim, atomic proof append, best-effort DM notify | full read + invariant review |
| `tests/phase9.autoClaim.test.ts` (602 lines) | auto/manual claim, isolation, coalescing, retry, live-off, proof format | full read + executed |
| `tests/phase9.hooks.test.ts` (287 lines) | non-blocking Pyth normal/reconcile hooks + SOCIAL `onResolved` | full read + executed |
| `tests/phase9.claimBots.test.ts` (604 lines) | Telegram/Discord DM claim button, ownership, exact copy, group guard, retry | full read + executed |
| `docs/reports/phase_9_stage_a_report.md`, `phase_9_stage_b_report.md` | prior stage reports (preserved) | read, not modified |

**Modified files (working tree vs HEAD):**
| File | numstat (+/−) | Change |
|---|---|---|
| `src/workers/pythResolver.ts` | **+14 / −0** | single guarded fire-and-forget reconcile-branch hook |
| `src/bots/authorityOps.ts` | +29 / −1 | optional `onResolved?` hook + `resolveAuthority?` test seam |
| `src/bots/telegram.ts` | +92 / −27 | DM claim button for RESOLVED markets; `case "claim"` wired; exact copy |
| `src/bots/discord.ts` | +114 / −0 | DM-only `c:<code>:USDC` components; `case "claim"`; DM guard |
| `src/index.ts` | +50 / −0 | service construction, notifier, resolver/SOCIAL/bot wiring |
| `tests/jupPredict.bots.test.ts` | +48 / −2 | adapts Phase 8 static audit to the authorized pythResolver hook |

**Deliberately untouched (verified):** `src/core/jupPredict.ts`, `src/db/schema.ts`, `package.json`, `bun.lock`, `src/core/pmamm.ts`, `src/workers/cardBroadcaster.ts`, `.env`, Railway/deploy/scripts.

---

## 3. Grounded Findings / Decisions / Closed Defects

### 3.1 Baseline hashes & diff scope (PROVEN)
```
d45012971240e024737602ea26211490da03614e52524fa90e72bd8c09b3fe77  src/core/jupPredict.ts      (== Stage A expected)
908ff7a497e98a77a837405dd1ae8388ab2328e937940306b146a9738fe5c11b  src/db/schema.ts            (== Stage A expected)
1765e3131180564658a834eddb7fe49de7496de25c627300598bc0888a7c9f59  package.json                (== Stage A expected)
349552a1969942778d2f3d9a3025dd1537a79c6d626d22dfe68ee462953e8e52  bun.lock                    (== Stage A expected)
f6ae630e08c7dd77808d4065cc1ae673647d06075dfa8da4bb331e060b9c24a3  src/workers/pythResolver.ts (CHANGED — +14/−0 hook only)
fe29340457097844fc133097f37d1d96c113291c33885708387fcc973cdfd083  src/core/pmamm.ts           (unchanged; empty `git diff`)
9e5eb01a68fddd01bffb021cc65e00f855b09700a58ca694563627e86c99445b  src/workers/cardBroadcaster.ts (unchanged; empty `git diff`)
```
`git diff --numstat HEAD -- src/workers/pythResolver.ts` → `14	0	src/workers/pythResolver.ts` (pure addition).

### 3.2 `pythResolver.ts` change is the single allowed hook (PROVEN)
Exact diff (only hunk, inserted after `await this.reconcile(...)` inside `tryResolve`'s `if (onChainSide)` already-resolved branch):
```ts
      // Phase 9: cover crash/reconcile cases (no signature available) with a
      // guarded, fire-and-forget auto-payout trigger. Never awaited, never
      // allowed to break the resolver loop.
      if (this.deps.onMarketResolved) {
        const event: MarketResolvedEvent = {
          marketPda: market.marketPda,
          shortCode: market.shortCode,
          winningSide: onChainSide,
          signature: null,
        };
        void Promise.resolve()
          .then(() => this.deps.onMarketResolved!(event))
          .catch(() => undefined);
      }
```
- Placed at lines ~448–459, **after** `await this.reconcile(...)`, **inside** the `if (onChainSide)` reconcile branch — not the normal path and not the loop.
- Fire-and-forget: `void Promise.resolve().then(...).catch(...)`; never awaited, errors swallowed. Cannot block/throw into the `setInterval` loop.
- Normal path unchanged: the existing `await this.deps.onMarketResolved({...signature})` (lines ~525–536) is untouched; `index.ts` supplies a `void`-returning handler so the await resolves immediately.
- Candidate query excludes `RESOLVED`/`REFUNDED` and `winningSide IS NULL`, so the reconcile hook fires once per market (test: second poll `checked === 0`, `hookCalls === 1`).

### 3.3 `jupPredict.bots.test.ts` audit adaptation is legitimate (PROVEN, with a disclosed limitation)
- It removed `src/workers/pythResolver.ts` from two byte-equality lists (kept `package.json`, `bun.lock`, `src/core/pmamm.ts`, `src/workers/cardBroadcaster.ts`, `src/core/pythFeeds.ts`, `src/core/pythCreateSpec.ts`).
- It added a dedicated test asserting the resolver diff is a **pure addition** (`removed === 0`), **already > 0**, **capped** (`added <= 20`), and contains the **Phase 9 hook markers** (`"Phase 9"`, `"onMarketResolved"`).
- Judgement: this is a legitimate adaptation — it still prohibits removed lines, caps added lines, and requires the hook marker. It does **not** simply allow arbitrary pythResolver edits. Residual limitation (Low): a purely textual audit cannot prove semantic placement; actual placement was verified manually in §3.2 (addition is confined to the reconcile branch).

### 3.4 `src/core/autoClaim.ts` invariant review (PROVEN)
- **Live guard first:** `if (!deps.config.liveTradingEnabled) return { status: "LIVE_TRADING_DISABLED" }` at `claimUserMarketWinnings` entry (line 514), before `resolveSeams`, DB, decrypt, sign, or send. Zero tx/decrypt/read when off.
- **Market gate:** requires `status === "RESOLVED"` and non-null `winningSide`; else `NOT_RESOLVED`.
- **User gate:** requires `walletPubkey` + all three encrypted-key columns; else `USER_NOT_FOUND`.
- **Balance-before-decrypt:** fetches on-chain `MarketAccount`, derives winning mint (`winningSide === "YES" ? yesMint : noMint`), computes ATA via `getAssociatedTokenAddressSync`, reads `getTokenBalance`. Missing/throw → `0n`; `<= 0n` → `NOTHING_TO_CLAIM { reason: "NO_WINNING_BALANCE" }` with **zero decrypt/tx**.
- **Key handling:** default `withUserWallet` = `withUserWalletKeypair(db, config, userId, fn)` (lookup form; AES-256-GCM + KEK/plaintext scrub in `finally`). Not bypassed.
- **Relayer scrub:** inside `withUserWallet` callback: `try { await sendGuarded(...) } finally { relayer.secretKey.fill(0) }`. Safe: `loadRelayerKeypair` → `decodeKeypairSecret` builds a fresh `Keypair` per call from an owned copy, so zeroing the local `secretKey` cannot corrupt a shared/cached key.
- **No separate SPL `CloseAccount`:** uses `buildClaimWinningsInstruction` only; `pmamm.ts` documents that `claimWinnings` atomically closes both outcome ATAs; separate `CloseAccount` would fail `InvalidAccountData`.
- **Success only on real send:** `if (outcome.sent === true && outcome.signature)`; simulated → `LIVE_TRADING_DISABLED`; otherwise `RPC_ERROR`. No proof appended and no false `CLAIMED` for simulated/unsent.
- **Amount:** `amountUsdcE6 = balance` (winning raw 6-decimal balance), mirroring `scripts/claim-payout.ts` which passes `amount: balance`. `formatClaimUsdc` renders exact `$X.XX` (display truncates sub-cent; payout uses raw balance).
- **Proof URL:** separator `" | claim: "`; `defaultAppendProofUrl` is one atomic SQL update: `CASE WHEN null/'' THEN new ELSE col || ' | claim: ' || url END` with `position(signature in resolution_proof_url) = 0` duplicate guard. Base proof is never overwritten; distinct signatures compound; duplicate never re-appended. Format matches `src/web/server.ts` (`split(" | claim:")`) and `verify-phase4`/`/metrics` (`.length > 0`).
- **Coalescing:** module-level `Map<key,Promise>` keyed `${market.marketPda}:${user.id}`. Get-check and `set` occur with no `await` between them, so concurrent auto/manual joiners share one promise → exactly one decrypt/send. Creator deletes the entry in `finally` only if it still owns it; a failed claim frees the key for a manual retry.
- **Market sweep:** `autoClaimResolvedMarket` requires RESOLVED+winningSide; `listClaimableUsers` = `selectDistinct` over `trades` inner-join `users` filtered to non-null wallet+encrypted columns; sequential loop with per-user `try/catch`; wrapped in an outer `try/catch`; **never throws**. DM `notify` is best-effort after `CLAIMED`; DM failure is logged and never rolls back.
- **Velocity pseudo-key:** `userId: source === "auto" ? \`auto:${user.id}\` : user.id` keeps auto payouts off the human trade budget.
- **No cycles / key-free bots:** `autoClaim.ts` imports only `@solana/spl-token`, `@solana/web3.js`, `@pm-amm/sdk`, `drizzle-orm`, config/db/schema, wallet/manager, `./pmamm`. It does **not** import bots or `pythResolver`. `pythResolver.ts` and `authorityOps.ts` do **not** import `autoClaim` (no cycle). Bots receive `claimWinnings` injected and do not touch decrypt/relayer/key material directly.

### 3.5 Hooks review (PROVEN)
- `authorityOps.ts`: `onResolved` fires only **after** the `result.sent !== true || !result.signature` simulated-guard early-returns and after `reconcileSocialMarket`; fire-and-forget `void Promise.resolve().then(...).catch()`. No `autoClaim` import.
- `index.ts`: constructs `autoClaimDeps` once; notifier resolves bot handles lazily; wires `claimWinnings` into both bots, `onResolved` into both SOCIAL resolve paths, and `onMarketResolved` into `PythResolver` via a `void`-returning `triggerAutoClaim`. Phase 7/8 wiring (prediction, cards, refresh) is preserved (additive-only diff).
- `pythResolver` normal-path hook already awaited by design; index handler returns `void` after scheduling `void autoClaimResolvedMarket(...)`, so a hanging auto-claim cannot block `pollOnce` (tested).

### 3.6 Bots review (PROVEN by code + tests)
- **Telegram:** resolved markets in DM `/portfolio` show one `🏆 Claim <code>` button (`c:<code>:USDC`, 15 bytes ≤ 64); unresolved markets retain CASHOUT / Claim USDC / Claim SOL unchanged. `case "claim"` requires `ctx.chat.type === "private"` and derives user from `ctx.from.id` (never the payload). Group `/portfolio` exposes no claim callback; forged group taps are refused (`calls === 0`).
- **Discord:** DM-only (`channel.type` 1/3 else `guildId == null`); DM `/portfolio` appends `c:<code>:USDC` (≤100 chars); `case "claim"` re-verifies DM, derives user from `interaction.user.id`, replies ephemerally; Phase 8 `j:` routing untouched.
- **Codec:** `decodeCallbackData("c:<code>:<asset>")` (3 parts) → `{type:"claim"}`, (2 parts) → `cohost`; `isShortCode` rejects `:` and > 32 chars; `assertCallbackSize` ≤ 64 bytes.
- **Exact copy (asserted verbatim in tests):**
  - `No winnings to claim for <WGN-XXXX> — either your payout was already auto-credited to your wallet or you hold no winning shares.`
  - `🏆 Claimed $X.XX USDC from <WGN-XXXX>` + `https://solscan.io/tx/<sig>`
  - auto DM `🏆 Auto-paid $X.XX USDC from WGN-XXXX — already in your wallet` + Solscan
- **RPC failure:** clean retryable copy (`Claim failed on the network. Please try again in a moment.`); no crash (bot handlers wrap `claimWinnings` in try/catch).

### 3.7 Tests review (PROVEN)
- Race: simultaneous auto+manual → `inFlightClaimCount() === 1` while pending, `sendCalls === 1`, `decrypt === 1`, both results `CLAIMED`.
- 0 balance / closed ATA → `NOTHING_TO_CLAIM`, `send === 0`, `decrypt === 0`; balance-throw path also zero tx/decrypt.
- Failure isolation: user A throws, user B claims; only B's DM sent.
- Retry: auto `RPC_ERROR` frees the key (`inFlightClaimCount() === 0`) then manual `CLAIMED` (2 sends).
- `LIVE_TRADING_ENABLED=false` → `LIVE_TRADING_DISABLED`, `send/decrypt/fetchMarket/balance === 0`.
- Simulated guard: `simulated/sent:false` → `LIVE_TRADING_DISABLED`, no proof append.
- Hooks: hanging hook does not block `pollOnce`; throwing hook does not break reconcile; SOCIAL `onResolved` fires after real success without delaying reply.
- No `.skip`/`.only`/`todo`/`as any`/`@ts-ignore`/lint-disable; no live network/live tx (only literal `https://base`/`example.test` fixtures). The only grep hit for `skip` was `expect(first.skipped)`, a test counter property, not a `.skip` modifier.

---

## 4. Exact Verification Commands & Observed Outputs

| Command | Observed output |
|---|---|
| `git rev-parse HEAD` | `ab0bf64c06190bd236cb00bb945e342c7551ca38d67d07f6b047d03a2cf243a2` |
| `git branch --show-current` | `main` (Phase 9 changes uncommitted) |
| `bun run typecheck` | `$ tsc --noEmit` → exit **0**, no diagnostics |
| `bun test tests/phase9.autoClaim.test.ts tests/phase9.hooks.test.ts tests/phase9.claimBots.test.ts` | **24 pass / 0 fail / 112 expect() / 3 files / 2.29s**, exit 0 |
| `bun test` | **808 pass / 0 fail / 4720 expect() / 28 files / 2.64s**, exit 0 |
| `sha256sum src/core/jupPredict.ts src/db/schema.ts package.json bun.lock src/workers/pythResolver.ts src/core/pmamm.ts src/workers/cardBroadcaster.ts` | hashes in §3.1 (all expected; pmamm/cardBroadcaster unchanged) |
| `git diff --numstat HEAD -- src/workers/pythResolver.ts` | `14	0	src/workers/pythResolver.ts` |
| `git diff --numstat HEAD` | `29 1 authorityOps`, `114 0 discord`, `92 27 telegram`, `50 0 index`, `14 0 pythResolver`, `48 2 jupPredict.bots` |
| `git diff --stat HEAD` | 6 files changed, **347 insertions(+), 30 deletions(-)** |
| `git status --porcelain` | 6 modified tracked files + 6 untracked (`autoClaim.ts`, 3 phase9 tests, Stage A/B reports) — nothing else |
| `git diff HEAD -- src/core/pmamm.ts` / `-- src/workers/cardBroadcaster.ts` | empty (unchanged) |

**Not run (out of scope / prohibited):** any live RPC/mainnet transaction, `bun run e2e:canary`, bot start, deploy, Railway change, `git push`.

---

## 5. Sub-Agent Skill Execution Audit Table

| Skill | Mechanism | Result |
|---|---|---|
| `rabbit_hole_protocol` | `skill` tool, exact ID | **SUCCESS** (loaded via skill tool) |
| `quality_gate_engineer` | `skill` tool, exact ID | **SUCCESS** (loaded via skill tool) |
| `outcome_verification_engineer` | `skill` tool, exact ID | **SUCCESS** (loaded via skill tool) |
| `reconciliation_engineer` | `skill` tool, exact ID | **SUCCESS** (loaded via skill tool) |
| `code_review_engineer` | `skill` tool, exact ID | **SUCCESS** (loaded via skill tool) |
| `security_validation_engineer` | `skill` tool, exact ID | **SUCCESS** (loaded via skill tool) |
| `adversarial_test_engineer` | `skill` tool, exact ID | **SUCCESS** (loaded via skill tool) |

**Loaded via `skill` tool:** all seven above (no denials, no retries needed).
**Read from canonical disk path:** none.
**Missing or skipped:** none.
**SKILL_DRIFT:** none for this stage.

---

## 6. Guardrail & Prohibited-File Audit

- `git status --porcelain`: only the authorized Phase 9 set (6 modified tracked; `src/core/autoClaim.ts` + 3 `tests/phase9.*.test.ts` + Stage A/B reports untracked).
- No `.env`, Railway, deploy, `scripts/`, mainnet/canary artifacts changed/added.
- HEAD `ab0bf64` unchanged; no commit, no push, no stash.
- Prohibited files: `src/core/jupPredict.ts`, `src/db/schema.ts`, `package.json`, `bun.lock` all match Stage A hashes; `src/core/pmamm.ts` and `src/workers/cardBroadcaster.ts` unchanged (empty diff).
- `src/workers/pythResolver.ts` changed only by the +14/−0 hook (§3.2).

**Flags:** `JUP_PREDICT_TOUCHED=NO`, `SCHEMA_TOUCHED=NO`, `PACKAGE_JSON_TOUCHED=NO`, `PMMAM_TOUCHED=NO`, `CARD_BROADCASTER_TOUCHED=NO`, `PYTH_RESOLVER_TOUCHED=YES (allowed reconcile hook only)`, `MAINNET_BROADCAST=NO`, `BOTS_STARTED=NO`, `RAILWAY_TOUCHED=NO`, `GIT_PUSH=NO`.

---

## 7. Acceptance Matrix

| # | Criterion | Evidence | Result |
|---|---|---|---|
| 1 | Typecheck clean | `tsc --noEmit` exit 0 | PASS |
| 2 | 100% test pass, no regressions | `bun test` 808/0, 28 files | PASS |
| 3 | Focused Phase 9 matrix | 24/0, 112 expect, 3 files | PASS |
| 4 | Prohibited files unchanged | hashes match Stage A; empty diffs | PASS |
| 5 | pythResolver single guarded hook | +14/−0, fire-and-forget in reconcile branch | PASS |
| 6 | jupPredict audit not weakened | removed=0/cap≤20/marker required retained | PASS |
| 7 | LIVE guard before decrypt/sign/send | code line 514 + test zero tx/decrypt/read | PASS |
| 8 | Balance-before-decrypt, 0 → no tx | code + tests | PASS |
| 9 | Race → exactly one send | test + coalescing design | PASS |
| 10 | Failure isolation + retry | tests | PASS |
| 11 | Success only on sent===true+signature | code + simulated test | PASS |
| 12 | Proof format + atomic duplicate guard | code + pure-helper tests | PASS |
| 13 | DM-only + server-derived ownership | code + bot tests | PASS |
| 14 | Exact user copy | verbatim assertions | PASS |
| 15 | No key/resolver imports; bots key-free | import graph | PASS |
| 16 | Live mainnet claim/ATA-close/Solscan | not executed (unauthorized) | **BLOCKED (out of scope)** |
| 17 | Proof-append SQL against real Postgres | not executed (no DB integration test) | **NOT VERIFIED (residual, §8)** |

---

## 8. Residual Notes / Next Gate Prerequisites

1. **Live evidence BLOCKED (by design):** no real `claimWinnings` broadcast, ATA close/rent reclaim, or Solscan proof was observed. Established only at the offline tier (injected fakes + `LIVE_TRADING_ENABLED=false`). Requires explicit authorization for a controlled live test.
2. **Proof-append SQL integration gap (Medium, disclosed):** `defaultAppendProofUrl`'s `CASE … || ' | claim: ' || …` + `position(sig in col) = 0` is typechecked and its format/idempotency semantics are unit-tested via pure helpers and the injected seam, but the actual Postgres statement is not exercised by the suite. A failed proof append is caught+logged and never loses funds, but an integration test against a real DB should confirm multi-signature compounding and the duplicate guard before release.
3. **Discord DM notification (Low):** `client.users.fetch().send()` is injected/best-effort and not exercised offline.
4. **`ALREADY_CLAIMED` unused (Low/cosmetic):** declared in the result union but zero balance always maps to `NO_WINNING_BALANCE`; the user-facing copy already covers the "already auto-credited" case.
5. **`formatClaimUsdc` truncates sub-cent remainders (Low, display only):** payout is the raw winning balance; the receipt shows a truncated `$X.XX`.
6. **Payout-unit assumption inherited (informational):** `amountUsdcE6 = winning raw balance` relies on PREDICT outcome tokens being 6-decimal and redeeming 1:1 for USDC, consistent with `scripts/claim-payout.ts`; not re-proven on mainnet here.
7. **Audit-text limitation (Low):** the `jupPredict.bots` static test is textual; correctness of hook placement was confirmed by manual diff review (§3.2).

**Fix list if stricter gate is required:** add a Postgres-backed integration test for `defaultAppendProofUrl` (duplicate + compounding); optionally exercise the Discord DM notifier with a fake `users.fetch`. Neither is required to accept the Phase 9 implementation at the offline tier.

**Next gate:** orchestrator review of this report and Phase 9 overall acceptance. Do not update `docs/wagenn_build_memory.md` until final completion.

**STAGE_C_GATE: PASS** (bounded to static + offline evidence; live mainnet claim remains `BLOCKED` on authorization).
