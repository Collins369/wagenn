# Phase 9 Stage A — Automatic Winner Payout & DM Portfolio Claim: Architecture & Spec

**Project:** Wagenn (`/home/xion/wagenn`)
**Date:** 2026-12-07
**Phase:** 9
**Stage:** A — read-only investigation and implementation specification
**Author of record:** Flash-Orchestrator, synthesized from `arch-worker` evidence (arch-worker did not write this file)
**Canonical sources:** `docs/wagenn_blueprint.md`, `docs/TASK.md`, `docs/wagenn_build_memory.md`

## 1. Scope & Gate Status

**Objective:**
1. Automatic background winner payout (`auto-claim`) immediately after any PREDICT pm-AMM market resolves — `PRICE_PYTH` via `src/workers/pythResolver.ts` or `SOCIAL` via the manual `/resolve` path — crediting winning custodial DM users automatically and reclaiming ATA rent without waiting for user action.
2. A non-blocking fail-safe `[ 🏆 Claim ]` action inside DM `/portfolio` on Telegram and Discord. If nothing remains to claim, reply cleanly; otherwise execute the same claim service and return a receipt.

**Constraints honored in Stage A:**
- Read-only investigation in `/home/xion/wagenn` only; no file edits, builds/tests, installs, bot starts, broadcasts, or Railway changes.
- `src/db/schema.ts`, `package.json`, `bun.lock`, `src/core/jupPredict.ts`, and Railway untouched.
- `src/workers/pythResolver.ts` scope is limited to one guarded, fire-and-forget post-resolve trigger in the already-resolved reconcile branch; the normal path uses the existing `onMarketResolved` hook.
- No live Solana transaction; `LIVE_TRADING_ENABLED` respected; AES-256-GCM and `finally` scrubbing preserved.

**Baseline (PROVEN, read-only):**
- `git status --porcelain` → **empty** (clean working tree).
- HEAD `ab0bf64c06190bd236cb00bb945e342c7551ca38d67d07f6b047d03a2cf243a2` (`commit untracked files`), two commits after Phase 7 `e1e6f99`.
- The brief described Phase 8 as uncommitted; actual repo state has Phase 8 committed at `ab0bf64` (including tracked `src/core/jupPredict.ts`). The preservation instruction is still honored.
- Baseline SHA-256 (must remain unchanged):
  - `src/core/jupPredict.ts` — `d45012971240e024737602ea26211490da03614e52524fa90e72bd8c09b3fe77`
  - `src/db/schema.ts` — `908ff7a497e98a77a837405dd1ae8388ab2328e937940306b146a9738fe5c11b`
  - `package.json` — `1765e3131180564658a834eddb7fe49de7496de25c627300598bc0888a7c9f59`
  - `bun.lock` — `349552a1969942778d2f3d9a3025dd1537a79c6d626d22dfe68ee462953e8e52`
  - `src/workers/pythResolver.ts` — `6bcc4a9c7039d80922514e8382655ec94792802abe4baad206403962f8759d9c`

**Stage A gate status: PASS (bounded).** The investigation and spec are fully supported. One disclosed SKILL_DRIFT: `concurrency_state_engineer` was denied by the `skill` tool twice and loaded from its canonical disk file; it was applied but not via the skill tool.

## 2. Task Breakdown & Exact Files Changed

**Files changed by Stage A: NONE.** Read-only investigation only.

**Approved Stage B file set:**
- **New `src/core/autoClaim.ts`** — shared idempotent claim service, per-`(marketPda,userId)` in-flight coalescing, on-chain winning-balance check, guarded relayer claim, proof URL append, best-effort DM notifier.
- `src/workers/pythResolver.ts` — **only** one guarded, fire-and-forget `onMarketResolved` call in the already-resolved reconcile branch. No other resolver change.
- `src/bots/authorityOps.ts` — optional injected `onResolved` hook on `ResolveSocialMarketParams`; fire-and-forget after successful SOCIAL resolve.
- `src/index.ts` — construct `autoClaim` deps; wire resolver normal/reconcile hooks, SOCIAL wrappers, bot claim callbacks, and Telegram/Discord DM notifiers.
- `src/bots/telegram.ts` — DM `/portfolio` claim action, `case "claim"` handler, exact user messages, callback ≤64 bytes.
- `src/bots/discord.ts` — DM `/portfolio` claim action/components, `case "claim"` handler, exact user messages.
- `tests/phase9.autoClaim.test.ts`, `tests/phase9.hooks.test.ts`, `tests/phase9.claimBots.test.ts` — required matrix.
- `docs/reports/phase_9_stage_b_report.md`, `phase_9_stage_c_report.md`, `phase_9_report.md` — later audit reports.
- `docs/wagenn_build_memory.md` — append at final completion.

**Prohibited/untouched:** `src/db/schema.ts`, `package.json`, `bun.lock`, `src/core/jupPredict.ts`, `.env`, Railway.

## 3. Grounded Findings / Decisions / Closed Defects

### Existing claim machinery (PROVEN)
- `scripts/claim-payout.ts` contains the only current claim flow:
  - Winning mint from `client.fetchMarket(marketPda)` (`winningSide === "YES" ? yesMint : noMint`).
  - Distinct participants via `trades.userId`; optional LP positions.
  - Decrypt/sign via `withUserWalletKeypair`.
  - Winning ATA balance check before building: missing ATA/throw → `0n`; `<= 0n` → skip with no tx.
  - `buildClaimWinningsInstruction({ client, signer: wallet.publicKey, market, amount: balance })`.
  - `sendGuardedTransaction({ feePayer: relayer.publicKey, signers: [relayer, wallet], idempotencyKey: claim:${marketPda}:${userId}, dryRunOnly, userId })`.
  - Proof append: `current ? \`${current} | claim: ${proof}\` : proof`, with duplicate guard.
  - Relayer secret scrubbed in `finally`.
- `src/core/pmamm.ts`: `claimWinnings` **atomically closes the user's YES/NO ATAs** (rent reclaim) and pays the winner. A separate SPL `CloseAccount` is invalid (`InvalidAccountData`); do not add one. `buildClaimWinningsWithCloseInstructions` returns only the claim instruction.
- `winningSide` is stored on `markets`; winning mints are read on-chain; the schema has **no** `market_id`, `yes_mint`, or `no_mint` columns.
- `trades` has `marketPda`/`userId`; no unique `(marketPda,userId)`. Idempotency must be balance/on-chain based plus the in-process lock.
- `users` has `tgId`, `discordId`, `walletPubkey`, encrypted secret columns, `maxTxUsdcE6`.

### Resolver/SOCIAL trigger points (PROVEN)
- `src/workers/pythResolver.ts` already exposes `onMarketResolved?: (event) => void | Promise<void>` (`:277-280`) and calls it only in the real-send branch after `resolution.signature && resolution.sent !== false` (`:489-522`). The normal PRICE_PYTH path needs **no resolver edit**; `src/index.ts` wires the existing hook to auto-claim.
- The already-resolved reconcile branch (`:443-453`) reconciles DB but does **not** call `onMarketResolved`. Add one guarded fire-and-forget call there to cover crash/reconcile cases; it fires once because the candidate query excludes RESOLVED/REFUNDED.
- `src/bots/authorityOps.ts` `resolveSocialMarket` persists RESOLVED only when `result.sent === true && result.signature` (`:373-391`). Add an optional injected `onResolved` hook after reconcile, invoked fire-and-forget before return; no `autoClaim` import in `authorityOps` (avoids cycles).
- The resolver loop is a 15s `setInterval` with a `ticking` re-entrancy guard; hooks must never be awaited in the loop and must catch/log all errors.

### Proof URL format (PROVEN)
- `src/web/server.ts` splits `markets.resolution_proof_url` on `" | claim:"` into a base proof and a `claimProofUrls` array; multiple claim entries are supported.
- `cardRenderer.resolutionProofOnly` strips at `split(" | claim:")[0]`, so appending claim segments does not break cards.
- Append format: `current ? \`${current} | claim: ${proof}\` : proof`; `/metrics` and `scripts/verify-phase4.ts` only require `.length > 0`.
- Recommendation: append once per market batch with all successful signatures, using an atomic SQL guard (`position(sig in col) = 0`) to prevent duplicates/lost updates.

### Bot/portfolio/callback findings (PROVEN)
- Telegram `handlePortfolioCommand` is private-only (`:4308-4327`); group `/portfolio` is ephemeral and does not include buttons.
- Telegram `loadPortfolioData` already emits `🏆 Claim USDC/SOL <code>` buttons for every traded market (`:3112-3140`); the `case "claim"` handler is a stub (`:2961-2963`). Replace/wire the stub to the shared service; preserve unrelated CASHOUT behavior. DM-only button.
- Discord `/portfolio` defers ephemeral (`:964-1023`) and currently has no PREDICT claim buttons; decode `case "claim"` is absent. Add `c:<shortCode>:USDC` components and the claim case; DM-only.
- Callback codec: `c:<CODE>:USDC` = 15 UTF-8 bytes ≤64; `c:<CODE>` is existing cohost (2 parts) vs claim (3 parts), no collision. User identity comes from `ctx.from.id` / `interaction.user.id`, never the callback payload; ownership is server-derived.
- `LIVE_TRADING_ENABLED=false`: return `LIVE_TRADING_DISABLED` before any decrypt/sign/send; `sendGuardedTransaction` also returns simulated/`sent:false` as a second line of defense.
- `withUserWalletKeypair` decrypts AES-256-GCM and scrubs plaintext/KEK/keypair in `finally`; never bypass. The claim path uses the existing relayer fee-payer path (`sendGuardedTransaction`), consistent with the CLI and the user’s “guarded relayer path” instruction.

### Decisions
1. Use the existing `claimWinnings` atomic ATA-close flow; do not add a separate `CloseAccount`.
2. Per-`(marketPda,userId)` in-flight promise map coalesces auto-claim and manual taps; on-chain balance/closed-ATA state is the durable idempotency after restart.
3. `autoClaimResolvedMarket` queries distinct custodial users from `trades` joined to `users`, checks winning ATA balance before decrypting, processes sequentially with per-user `try/catch`, and never throws to the resolver.
4. Proof URL append format is `" | claim: <solscan>"`; append per successful batch with an atomic duplicate guard.
5. DM notification is injected from `index.ts` (Telegram `sendMessage`, Discord DM) and is best-effort after on-chain success; failures never roll back a claim.
6. Use `auto:<userId>` as the velocity/idempotency pseudo-key for auto claims so automation does not consume the user’s human trade budget.
7. DM portfolio claim action uses the existing `c:<shortCode>:USDC` callback; no raw user ID in callback; DM-only.
8. Exact user messages:
   - `NOTHING_TO_CLAIM` → `No winnings to claim for <WGN-XXXX> — either your payout was already auto-credited to your wallet or you hold no winning shares.`
   - `CLAIMED` → `🏆 Claimed $X.XX USDC from <WGN-XXXX>` + Solscan link.
   - Auto DM → `🏆 Auto-paid $X.XX USDC from WGN-XXXX — already in your wallet` + Solscan link.
   - `LIVE_TRADING_DISABLED` → clear message that claims are disabled while live trading is off.
   - RPC failure → clean retryable message.

## 4. Exact Verification Commands & Observed Outputs

Read-only commands run by `arch-worker`:

| Command | Observed outcome |
|---|---|
| `git status --porcelain` | Empty (clean working tree). |
| `git rev-parse HEAD` | `ab0bf64c06190bd236cb00bb945e342c7551ca38d67d07f6b047d03a2cf243a2`. |
| `git log --oneline -6` | `ab0bf64 commit untracked files`; `7a4bfb4 Phase 8 Jupiter Prediction`; `e1e6f99 Phase 7 Pyth`. |
| `sha256sum src/core/jupPredict.ts src/db/schema.ts package.json bun.lock src/workers/pythResolver.ts` | Baseline hashes listed in §1. |
| `rg`/`sed`/`cat` over `scripts/claim-payout.ts`, `src/core/pmamm.ts`, `src/workers/pythResolver.ts`, `src/bots/authorityOps.ts`, `src/bots/telegram.ts`, `src/bots/discord.ts`, `src/index.ts`, `src/db/schema.ts`, `src/web/server.ts`, `scripts/verify-phase4.ts`, `src/wallet/*`, tests | Evidence cited in §3. |

**NOT run (prohibited this stage):** `bun test`, `bun run typecheck`, installs, any live RPC transaction, any bot. Typecheck/test baseline remains UNVERIFIED until Stage B/C.

## 5. Sub-Agent Skill Execution Audit Table

| Skill | Loading mechanism | Result |
|---|---|---|
| `rabbit_hole_protocol` | `skill` tool, exact ID | SUCCESS |
| `repository_investigator` | `skill` tool, exact ID | SUCCESS |
| `implementation_blueprinter` | `skill` tool, exact ID | SUCCESS |
| `concurrency_state_engineer` | `skill` tool denied twice; canonical disk fallback `/home/xion/opencode/skillset/engineer/skills/build/concurrency_state_engineer.md` | SUCCESS via fallback; **SKILL_DRIFT** |
| `security_architect` | `skill` tool, exact ID | SUCCESS |

**Loaded via `skill` tool:** `rabbit_hole_protocol`, `repository_investigator`, `implementation_blueprinter`, `security_architect`.
**Read from canonical disk path after denial:** `concurrency_state_engineer`.
**Missing/skipped:** none silently; the denial is disclosed SKILL_DRIFT.

## 6. Residual Notes / Next Gate Prerequisites

1. **Stage B must implement** the new `autoClaim.ts`, the single guarded `pythResolver` reconcile hook, the injected SOCIAL `onResolved` hook, index wiring, Telegram/Discord DM claim actions, and the three Phase 9 test files.
2. **Preserve existing behavior:** do not remove unrelated CASHOUT/SOL portfolio actions; if the existing claim buttons are rewired, keep unresolved-market behavior intact and justify any UI change. Do not touch `src/core/jupPredict.ts` or the prohibited files.
3. **Exact messages:** use the user-specified `No winnings to claim...`, `Claimed $X.XX...`, and `Auto-paid $X.XX...` text; do not claim success on simulated/no-send results.
4. **No live transaction:** tests must use `LIVE_TRADING_ENABLED=false` or injected fakes; the service must return `LIVE_TRADING_DISABLED` with zero decrypt/sign/send when disabled.
5. **Race/idempotency proof:** simultaneous auto/manual calls must execute exactly one `sendGuardedTransaction`; a 0 balance/already-claimed tap must execute zero transactions; one user’s failure must not block others.
6. **Proof format:** use `" | claim: <solscan>"`, preserve multiple entries, and assert the `/metrics`/`verify-phase4` parser remains compatible.
7. **Payer/key safety:** use `withUserWalletKeypair` (AES-GCM + `finally` scrub) and the existing guarded relayer path; no relayer sponsorship bypass for Phase 8 Jupiter.
8. **Stage A verdict:** **PASS (bounded)** — the spec is complete and evidence-backed; SKILL_DRIFT is disclosed. Typecheck/tests/live behavior remain unverified until Stage B/C; no live transaction is authorized.
