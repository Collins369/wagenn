# Phase 15 Stage A — Final Code-Freeze Surgical Fixes: Investigation & Spec

**Project:** Wagenn (`/home/xion/wagenn`)
**Date:** 2026-12-07
**Phase:** 15
**Stage:** A — read-only investigation and implementation specification
**Author of record:** Flash-Orchestrator, synthesized from `arch-worker` evidence (arch-worker did not write this file)
**Canonical sources:** `docs/reports/wagenn_reality_audit_e0a5d2c.md`, `docs/TASK.md`, `docs/wagenn_build_memory.md`, installed `@pm-amm/sdk@0.2.0`, `@solana/web3.js`, `@solana/spl-token`.

## 1. Scope & Gate Status

**Objective — only the three approved audit fixes:**
1. Make `executeDepositLiquidity` a valid transaction: `1_400_000` CU + capped priority fee, idempotent USDC ATA create, atomic conditional LpPosition PDA rent funding.
2. Remove silent error swallowing on the critical trading path with one shared secret-free logger.
3. Add a clean SOL preflight to Jupiter `/predict` buy/sell/claim.

**Non-goals:** no schema/package/bun.lock/`src/workers/pythResolver.ts`/Railway changes; no new commands or UX; no `jupPredict.ts` changes; no relayer-sponsored Jupiter redesign; no live actions.

**Stage A gate status: PASS** (read-only specification; no implementation/tests/builds/live actions).

**Baseline:**
- HEAD `e0a5d2c`; only untracked `docs/reports/wagenn_reality_audit_e0a5d2c.md`; `git diff --stat` empty.
- Prohibited hashes:
  - `src/db/schema.ts` `908ff7a4…`
  - `package.json` `1765e313…`
  - `bun.lock` `349552a1…`
  - `src/workers/pythResolver.ts` `f6ae630e…`
- Note: the brief’s `src/core/pythResolver.ts` does not exist; the real file is `src/workers/pythResolver.ts`.

## 2. Findings

### A. `executeDepositLiquidity` is under-constructed (PROVEN)
- `pmamm.ts:742-860` sends a bare PREDICT instruction (`instructions: [instruction]`); no compute budget, ATA create, or LpPosition rent funding.
- SDK high-level `send.depositLiquidity` prepends `CU.HEAVY = 1_400_000` and `ataPreIxs([mint])` (`@pm-amm/sdk/dist/index.js:6277-6287`), but not rent.
- IDL accounts: `signer, market, collateralMint, vault, userCollateral, lpPosition(PDA [b"lp", market, signer]), systemProgram, tokenProgram` (`index.d.ts:1413-1493`).
- `LpPosition` is a program-owned PDA (145 B), **not** an SPL ATA; no LP mint/ATA exists.
- Dynamic rent: `getDynamicRentLamports(connection, 145)`; at `(145+128)*5_080 = 1_386_840` lamports (matches existing test).
- The Phase 1 live canary used a funded relayer as signer and 1.4M CU, masking the real user-paid PDA rent and default-CU issue.

### B. Silent swallowing (PROVEN, current lines)
- Telegram: `2456-2458` Co-Host, `5347-5349` `/join cohost`, `5463-5472` `/resolve`, `4438-4444` `/create`, `2205-2207` balance read.
- Discord: `3563-3565` Co-Host, `2539-2541` `/join cohost`, `2770-2780` `/resolve`, `1997-2006` `/create`, `3355-3357` balance read.
- `index.ts`: `488-497` DB lookup → "No wallet linked"; `505-514` relayer load; `515-543` no catch around wallet/deposit.
- `pmamm.ts`: `777-797` no catch around fetch/build/send; `817-819` LP-share read; `821-829` ledger call unguarded; `830-846` ledger log omits `ledger.error`.
- `authorityOps.ts`: `705-707` seed exception, `578-581` syndication upsert.
- `autoClaim.ts:583-591` has the private `safeErrorMessage`; it imports `pmamm.ts`, so pmamm cannot import from autoClaim without a cycle.

### C. `/predict` requires user-paid SOL (PROVEN)
- `jupPredict.ts:1044-1117` requires the user wallet as fee payer and sole signer.
- Telegram `3358-3454` / Discord `1653-1765` do not check SOL.
- Both bots have `deps.connection`; unit tests omit it, so the preflight must be conditional.

## 3. Implementation Specification

### Slice 0 — Shared redaction
- New `src/core/safeError.ts`: `safeErrorMessage`, `logSafeError`, `logSafeWarn`, `SafeLogger`.
- Redact PEM, DB URLs, HTTP(S)/WS URLs (API keys), key/token patterns, Bearer tokens, long integer arrays, 64+ hex, 80+ base64, 43–90 base58; cap at 200 chars.
- Move `autoClaim.ts` to import the shared helper (no cycle); keep one implementation.

### Slice 1 — Valid deposit transaction (`src/core/pmamm.ts`)
Instruction order: `[SetComputeUnitLimit(1_400_000), SetComputeUnitPrice(priority), USDC ATA create?, SystemProgram.transfer?, depositLiquidity]`.
- Priority fee: `getPriorityFeeMicroLamports` with 25,000 fallback; never fail the deposit on fee RPC.
- Derive `LpPosition` PDA via `deriveLpPosition(programId, market, user)`; read `getAccountInfo`/`getBalance`/dynamic rent before building.
- If USDC ATA missing, prepend idempotent ATA create (payer = relayer).
- If LpPosition PDA absent **and** user SOL < rent, prepend relayer→user transfer for exact shortfall, capped `<= 2_000_000` lamports; same tx; never if PDA exists or user has enough.
- Keep `feePayer: relayer`, signers `[relayer, user]`, existing ≤1,232-byte guard; worst-case analytical size ~626 B.
- Wrap fetch/build/preflight/send in try/catch: log redacted `DEPOSIT_EXECUTION_FAILED`, return a stable reason; no raw error/user key leakage.
- Wrap post-broadcast ledger call; log redacted `ledger.error` on `LIQUIDITY_LEDGER_WRITE_FAILED`; a confirmed signature must never return `executed:false`.
- LP-share read failure: warn `DEPOSIT_LP_SHARES_READ_FAILED`, keep `sharesRaw=0`.

### Slice 2 — Logging
- Pass `consoleLogger`/`deps.logger` into the audited catches; add optional logger to `authorityOps` create params and thread it.
- Log `safeErrorMessage` only; no keys, raw tx bytes, API-key URLs, or long base58.
- Preserve user-facing messages; add stable redacted reasons.
- Keep logout no-throw so logging cannot break a trade.

### Slice 3 — `/predict` SOL preflight
- New `src/core/predictSolPreflight.ts`: `PREDICT_MIN_SOL_LAMPORTS = 5_000_000n`, exact message:
  `Jupiter /predict trades require user-paid Solana gas. Deposit at least 0.01 SOL to your /wallet address to trade global markets.`
- Telegram/Discord buy/sell/claim: after wallet check, before any Jupiter call, if `deps.connection` present and balance `< 5_000_000`, alert and return; on balance-read error, fail closed with a generic message. Funded wallets unchanged.
- Unit tests omit `connection`; preflight must skip there.

## 4. Tests

- New `tests/phase15.depositTx.test.ts`:
  * 1.4M CU + priority fee; fallback on fee RPC error.
  * ATA create only when missing; rent transfer only when LpPosition absent + user 0 SOL; none when PDA exists or user has enough.
  * Rent cap rejection → no send/ledger.
  * Worst-case serialized tx ≤1,232 B; expected ~626 B.
  * Forced simulation failure → exactly one redacted error, clean reason, no ledger row.
  * Ledger throw/returned failure → `executed:true`, signature preserved, `ledgerPersisted:false`, redacted log.
- New `tests/phase15.logging.test.ts`: redaction matrix; Telegram/Discord Co-Host, `/join`, `/resolve`, `/create` log on throw; pool seed log; static guard that audited catches use `safeErrorMessage`/`logSafeError`.
- Update `tests/phase14.cohostLedger.test.ts` for new seams/meta keys.
- Extend `tests/jupPredict.bots.test.ts`: 0-SOL buy/sell/claim → exact message, 0 Jupiter mutations; funded → proceeds; balance read error → fail closed.
- Re-pin `tests/jupPredict.bots.test.ts` protected hashes for authorized `pmamm.ts`/`autoClaim.ts`; keep 9 keys; five prohibited files remain double-gated.
- No `.skip/.only`, no `as any`/`@ts-ignore`, no live network.

## 5. Risks / Residuals

- Post-broadcast confirmation ambiguity is a pre-existing guarded-send property; do not claim “no funds moved” on ambiguous send errors; classify as unconfirmed and log.
- Relayer rent/ATA cost is bounded per tx (rent ≤2M; ATA ~1.49M) but not per day beyond velocity limits; monitor low-balance alert.
- LpPosition race can over-fund a bounded shortfall; user keeps surplus.
- `/predict` threshold 0.005 SOL vs message 0.01 SOL is intentional headroom.
- No live deposit proof; after fixes, run an authorized `$0 simulateTransaction` and `$2` Co-Host canary.

## 6. Sub-Agent Skill Execution Audit

| Skill | Mechanism | Result |
|---|---|---|
| `rabbit_hole_protocol` | `skill` tool | SUCCESS |
| `repository_investigator` | `skill` tool | SUCCESS |
| `implementation_blueprinter` | `skill` tool | SUCCESS |
| `official_documentation_researcher` | `skill` tool | SUCCESS |
| `security_architect` | `skill` tool | SUCCESS |

**SKILL_DRIFT: NONE.**

## 7. Stage A Verdict

**PASS** — all three fixes are grounded in current-HEAD source/SDK evidence, dependency-ordered, testable, and bounded to the approved scope. No files changed; no live actions.
