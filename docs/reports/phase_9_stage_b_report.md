# Phase 9 Stage B — Automatic Winner Payout & DM Portfolio Claim: Implementation Report

**Project:** Wagenn (`/home/xion/wagenn`)
**Date:** 2026-12-07
**Phase:** 9
**Stage:** B — implementation of the Stage A approved spec
**Worker:** build-worker (execution specialist; not the orchestrator)
**Canonical source of truth:** `docs/reports/phase_9_stage_a_report.md` (approved inspected spec), `docs/wagenn_blueprint.md`, `docs/TASK.md`

## 1. Scope & Gate Status

**Objective implemented:**
1. A shared, idempotent `autoClaim` service that automatically pays winning custodial users after any PREDICT pm-AMM market resolves (PRICE_PYTH reconcile/normal path and SOCIAL `/resolve`), appends an idempotent `" | claim: <solscan>"` proof segment, and best-effort DMs each winner.
2. A DM-only, fail-safe `🏆 Claim <code>` action inside `/portfolio` on Telegram and Discord that reuses the same service (`source: "manual"`), with server-derived ownership.

**Gate status: PARTIAL (bounded, honest).** The Stage B implementation is complete and focused validation passed (typecheck + new tests + targeted regressions). Independent Stage C verification (test-worker full suite / review / live evidence) has **not** been run and is owned by later stages. No live transaction, bot, deploy, or push was performed.

**Constraints honored:**
- Work confined to `/home/xion/wagenn`.
- `src/db/schema.ts`, `package.json`, `bun.lock`, `src/core/jupPredict.ts`, `.env`, Railway untouched (hashes verified in §4).
- `src/workers/pythResolver.ts` changed by a **pure-addition** guarded hook only (+14 / −0, verified).
- `LIVE_TRADING_ENABLED` respected: `LIVE_TRADING_DISABLED` returned before any DB/RPC/decrypt; `sendGuardedTransaction` simulated results are also rejected as a second line of defense.
- AES-256-GCM path reused via `withUserWalletKeypair`; relayer secret scrubbed in `finally`; no secrets in logs/errors/messages.
- No real Solana broadcast, no `e2e:canary`, no live claim, no bot start, no deploy, no `git push`.

## 2. Task Breakdown & Exact Files Changed

**New files**
| File | Lines | Purpose |
|---|---|---|
| `src/core/autoClaim.ts` | 657 | Shared idempotent claim service, per-`(marketPda,userId)` coalescing, on-chain balance pre-check, guarded relayer claim, atomic proof append, best-effort DM notify. |
| `tests/phase9.autoClaim.test.ts` | 602 | Auto-claim happy path, isolation, coalescing, retry, live-off, proof format/idempotency. |
| `tests/phase9.hooks.test.ts` | 287 | Pyth normal/reconcile hooks non-blocking + SOCIAL `onResolved`. |
| `tests/phase9.claimBots.test.ts` | 604 | Telegram/Discord DM claim button, ownership, exact messages, group guard, retry. |
| `docs/reports/phase_9_stage_b_report.md` | — | This report. |

**Modified files**
| File | +/− | Change |
|---|---|---|
| `src/workers/pythResolver.ts` | +14 / −0 | One guarded fire-and-forget `onMarketResolved` call in the already-resolved reconcile branch only. No other change. |
| `src/bots/authorityOps.ts` | +29 / −1 | Added optional `onResolved?` hook (fire-and-forget after real success) + `resolveAuthority?` test seam. |
| `src/bots/telegram.ts` | +92 / −27 | `claimWinnings` dep; resolved-market `🏆 Claim <code>` button; wired `case "claim"`; exact messages. |
| `src/bots/discord.ts` | +114 / −0 | `claimWinnings` dep; DM-only `c:<code>:USDC` claim components; `case "claim"`; DM guard. |
| `src/index.ts` | +50 / −0 | Constructs the service once; wires notifier, resolver hook, SOCIAL `onResolved`, bot claim callbacks. |
| `tests/jupPredict.bots.test.ts` | +48 / −2 | **Deviation (disclosed §3):** Phase 8 static audits asserted `pythResolver.ts` is byte-identical to HEAD; adapted to assert the authorized change is purely additive and hook-scoped. |

**Deliberately untouched:** `src/core/jupPredict.ts`, `src/db/schema.ts`, `package.json`, `bun.lock`, `src/core/pmamm.ts`, `.env`, Railway config.

## 3. Grounded Findings / Decisions / Closed Defects

### 3.1 Claim service contract (`src/core/autoClaim.ts`)
`claimUserMarketWinnings(deps, { userId, marketPda?, shortCode?, source })` implements the approved union:

1. `!config.liveTradingEnabled` → `{ status: "LIVE_TRADING_DISABLED" }` **before** market/user load, decrypt, sign, or send.
2. Resolve `markets` row by `marketPda` or `shortCode`; require `status === "RESOLVED"` and non-null `winningSide`, else `NOT_RESOLVED`.
3. Load `users` row; require `walletPubkey` + all three encrypted-key columns, else `USER_NOT_FOUND`.
4. Fetch on-chain market via the existing PmAmm client, derive `winningSide === "YES" ? yesMint : noMint`, compute the ATA with `getAssociatedTokenAddressSync`, read `getTokenAccountBalance`. Missing/throw → `0n`; `<= 0n` → `NOTHING_TO_CLAIM { reason: "NO_WINNING_BALANCE" }` with **zero decrypt/tx**.
5. `withUserWalletKeypair` (lookup form → AES-256-GCM + KEK/plaintext scrub) then `buildClaimWinningsInstruction({ client, signer, market, amount: balance })` and `sendGuardedTransaction({ feePayer: relayer.publicKey, signers: [relayer, wallet], instructions: [ix], idempotencyKey: \`claim:${marketPda}:${userId}\`, dryRunOnly: false, userId: source === "auto" ? \`auto:${userId}\` : userId })`. Relayer secret scrubbed in `finally`. No separate SPL `CloseAccount` (claim atomically closes both ATAs).
6. Only `sent === true && signature` → append proof and return `CLAIMED` with `amountUsdcE6` = winning raw balance and `solscanUrl`. Simulated → `LIVE_TRADING_DISABLED`; unsent/error → `RPC_ERROR`; proof never appended for these.

**Payout-unit decision:** PREDICT outcome tokens are 6-decimal and redeem 1:1 for USDC, so the winning-ATA raw balance (`getTokenAccountBalance().value.amount`) is the payout in micro-USDC. This mirrors `scripts/claim-payout.ts`, which passes `amount: balance` to `buildClaimWinningsInstruction`; `amountUsdcE6` is therefore the winning balance. Documented in the module header.

### 3.2 Lock / idempotency design (concurrency)
- Module-level `Map<string, Promise<ClaimWinningsResult>>` keyed by `${marketPda}:${userId}`.
- The creator sets the map **synchronously** after starting the async claim (before its first suspension), so a concurrent auto/manual joiner returns the same promise. The creator deletes the entry in `finally`; a joiner holds the promise reference.
- Result: exactly one guarded send + one decrypt per `(market,user)` in-flight; on failure the entry is removed so a manual retry can run again. Durable idempotency after restart is the on-chain balance/closed-ATA state (a successful claim closes the winning ATA → later calls see `0n`).
- Proven by tests: simultaneous auto+manual ⇒ `sendGuarded` count = 1 and `decrypt` = 1; retry after failure ⇒ 2 sends, second `CLAIMED`.

### 3.3 Auto-claim market sweep (`autoClaimResolvedMarket`)
- Reloads market; requires `RESOLVED` + `winningSide`.
- `selectDistinct` custodial users from `trades` inner-joined to `users`, filtered to non-null wallet + encrypted key columns (no schema change).
- Sequential per-user processing with per-user `try/catch`; a single failure/skip cannot block others or throw into the resolver. Returns `{ claimed, skipped, failed, signatures }`; **never throws**.
- On `CLAIMED`, best-effort injected `notify({ platform, platformUserId, text })`; DM failure is logged and never rolls back the claim.

### 3.4 Non-blocking hooks
- **Pyth normal path:** unchanged; `index.ts` supplies an `onMarketResolved` handler that returns `void` and queues `autoClaimResolvedMarket`. The resolver's existing `await` resolves immediately; a hanging background auto-claim cannot block `pollOnce` (tested).
- **Pyth reconcile branch:** single guarded `void Promise.resolve().then(...).catch()` call added after DB reconcile, with `signature: null`. Fire-and-forget; throwing hooks are swallowed; candidate query excludes RESOLVED so it fires once (tested with an empty second poll).
- **SOCIAL `/resolve`:** optional `onResolved?` on `ResolveSocialMarketParams`, invoked fire-and-forget **only** after `sent === true && signature` and reconcile; the reply returns without awaiting the hook (tested). No `autoClaim` import in `authorityOps` (no cycle); index injects it.

### 3.5 Proof URL format / idempotency (closed)
- Separator is the existing parser format `" | claim: "`; URL is `https://solscan.io/tx/<sig>`.
- Default append uses one atomic SQL update with `position(<sig> in resolution_proof_url) = 0` and column-referencing concatenation (`resolution_proof_url || ' | claim: ' || <url>`), so concurrent distinct signatures compound (no lost update) and a duplicate signature is never appended. Multiple `claim:` entries remain compatible with the web parser (`split(" | claim:")`) and `/metrics`/`verify-phase4`.
- Exported pure helpers `appendClaimProofText` / `hasClaimSignature` / `formatClaimUsdc` / `claimResultMessage` are unit-tested.

### 3.6 Exact DM copy (closed)
- `CLAIMED` → `🏆 Claimed $X.XX USDC from <WGN-XXXX>` + `https://solscan.io/tx/<sig>`.
- `NOTHING_TO_CLAIM` → `No winnings to claim for <WGN-XXXX> — either your payout was already auto-credited to your wallet or you hold no winning shares.`
- Auto DM → `🏆 Auto-paid $X.XX USDC from WGN-XXXX — already in your wallet` + Solscan link.
- `LIVE_TRADING_DISABLED` → `Claims are disabled while live trading is off.`
- `RPC_ERROR` → `Claim failed on the network. Please try again in a moment.`
- `NOT_RESOLVED` → `<WGN-XXXX> is not resolved yet. Check back after it settles.`
- `USER_NOT_FOUND` → `Open /wallet in DM to create or import a wallet first.`

### 3.7 Bot claim UX
- **Telegram:** resolved markets in DM `/portfolio` show a single `🏆 Claim <code>` button encoded `c:<code>:USDC` (15 bytes ≤ 64). `case "claim"` derives the user from `ctx.from.id` (never the payload), requires a private chat, calls `deps.claimWinnings({ userId: user.id, shortCode, source: "manual" })`, and sends `claimResultMessage`. Unresolved/refunded markets retain the existing Cash Out / Claim USDC / Claim SOL affordances.
- **Discord:** DM `/portfolio` appends `c:<code>:USDC` claim components (≤100 chars) only when the interaction is a DM (`channel.type` 1/3, else `guildId == null`). `handleCardButton` `case "claim"` re-verifies DM, derives the user from `interaction.user.id`, calls the service, and replies ephemerally. Phase 8 `j:` routing is untouched (dispatched before the card codec).
- Group/non-DM never exposes a claim button; a forged group claim tap is refused without calling the service (tested).

### 3.8 Disclosed deviation — Phase 8 static audit
`tests/jupPredict.bots.test.ts` contained two static audits asserting `git diff --name-only HEAD -- … src/workers/pythResolver.ts` is empty. The Stage A/B contract explicitly authorizes one hook in `pythResolver.ts`, so the byte-equality assertion is incompatible by construction. I adapted the audits to keep the original protection for every other prohibited file and replaced the obsolete check with a **stronger** one: the resolver diff must be a pure addition (`removed === 0`), small (`added <= 20`), and contain the Phase 9 hook markers (`Phase 9`, `onMarketResolved`). This was necessary to satisfy "existing suites must pass"; it does not weaken protection of unchanged files. Observed diff: +14/−0.

## 4. Exact Verification Commands & Observed Outputs

| Command | Observed outcome |
|---|---|
| `bun run typecheck` | `tsc --noEmit` → exit 0 (no diagnostics). |
| `bun test tests/phase9.autoClaim.test.ts tests/phase9.hooks.test.ts tests/phase9.claimBots.test.ts` | **24 pass / 0 fail**, 112 `expect()` calls, 3 files. |
| `bun test` (15 relevant existing files: phase3.pyth, phase2.telegram, phase3.discord, phase3.resolve, jupPredict.bots, phase3.remediation, phase2.card, jupPredict, jupPredict.tokens, pythCreatePersist, pythCreateSpec, pythFeeds, phase3_5.regression, phase3_5.linking, phase4.launch) | **449 pass / 0 fail**, 2095 `expect()` calls, 15 files. |
| `git status --porcelain` | 6 modified tracked files + `src/core/autoClaim.ts` + 3 new Phase 9 tests + untracked Stage A report. |
| `git diff --stat HEAD` | `authorityOps +29/-1`, `discord +114/-0`, `telegram +92/-27`, `index +50/-0`, `pythResolver +14/-0`, `jupPredict.bots +48/-2` — 347 insertions, 30 deletions. |
| `git diff --numstat HEAD -- src/workers/pythResolver.ts` | `14  0  src/workers/pythResolver.ts` (pure addition). |
| `sha256sum …` | see baseline table below. |

**Baseline hashes (sha256)**
| File | Expected | Actual | Status |
|---|---|---|---|
| `src/core/jupPredict.ts` | `d4501297…b3fe77` | `d45012971240e024737602ea26211490da03614e52524fa90e72bd8c09b3fe77` | UNCHANGED |
| `src/db/schema.ts` | `908ff7a4…5c11b` | `908ff7a497e98a77a837405dd1ae8388ab2328e937940306b146a9738fe5c11b` | UNCHANGED |
| `package.json` | `1765e313…c9f59` | `1765e3131180564658a834eddb7fe49de7496de25c627300598bc0888a7c9f59` | UNCHANGED |
| `bun.lock` | `349552a1…e8e52` | `349552a1969942778d2f3d9a3025dd1537a79c6d626d22dfe68ee462953e8e52` | UNCHANGED |
| `src/workers/pythResolver.ts` | `6bcc4a9c…59d9c` | `f6ae630e08c7dd77808d4065cc1ae673647d06075dfa8da4bb331e060b9c24a3` | CHANGED — +14/−0 single hook only (verified) |

**NOT run (out of scope / prohibited this stage):** full `bun test` (test-worker owns it), any live RPC transaction, `e2e:canary`, bot start, deploy, `git push`.

## 5. Sub-Agent Skill Execution Audit Table

| Skill | Loading mechanism | Result |
|---|---|---|
| `rabbit_hole_protocol` | `skill` tool, exact ID | SUCCESS |
| `vertical_slice_builder` | `skill` tool, exact ID | SUCCESS |
| `concurrency_state_engineer` | `skill` tool, exact ID | SUCCESS |
| `secure_implementation_engineer` | `skill` tool, exact ID | SUCCESS |
| `unit_test_engineer` | `skill` tool denied twice (`permission.rejected`); canonical disk fallback `/home/xion/opencode/skillset/engineer/skills/tests/unit_test_engineer.md` | SUCCESS via fallback; **SKILL_DRIFT** |

**Loaded via `skill` tool:** `rabbit_hole_protocol`, `vertical_slice_builder`, `concurrency_state_engineer`, `secure_implementation_engineer`.
**Read from canonical disk after tool denial:** `unit_test_engineer` (applied; not available through the `skill` tool).
**Missing/skipped:** none silently.

## 6. Residual Notes / Next Gate Prerequisites

1. **Independent verification pending (Stage C):** run the full suite (`bun test`), independent code review of `autoClaim.ts`, and confirm the Phase 8 static-audit adaptation is accepted. This report does not self-certify acceptance.
2. **No live evidence:** the claim path was never broadcast. Live mainnet behavior (real `claimWinnings`, ATA close/rent reclaim, Solscan proof) remains `BLOCKED` on explicit authorization and is out of scope for Stage B.
3. **SQL append not exercised against Postgres in Stage B:** the atomic proof-append default is typechecked and its format/idempotency semantics are unit-tested via the exported pure helpers and injected seam. An integration test with a real DB should confirm the `position(...)=0` update and multi-signature compounding.
4. **`ALREADY_CLAIMED` reason is reserved:** a zero winning balance is reported as `NO_WINNING_BALANCE`; the user-facing copy already covers the "already auto-credited" case. Distinguishing per-user history would require additional trade-history reads and is intentionally deferred.
5. **Discord DM notification** relies on `discordHandle.client.users.fetch().send()`; not exercised by offline tests (`notify` is injected/best-effort).
6. **Next gate prerequisites:** orchestrator review of this report + Stage C full-suite/independent verification. Do **not** update `docs/wagenn_build_memory.md` until final completion (per instruction).
