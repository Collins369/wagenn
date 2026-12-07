# Phase 14 Stage A — Multi-Co-Host Upgrade: Investigation & Specification

**Project:** Wagenn (`/home/xion/wagenn`)
**Date:** 2026-12-07
**Phase:** 14
**Stage:** A — read-only investigation and implementation specification
**Author of record:** Flash-Orchestrator, synthesized from `arch-worker` evidence (arch-worker did not write this file)
**Canonical sources:** `docs/wagenn_blueprint.md`, `docs/TASK.md`, `docs/wagenn_build_memory.md`, installed grammY/discord.js types.

## 1. Scope & Gate Status

**Objective:** Any user (including multiple users in the same group or mirrored groups) can tap `[ 💧 Co-Host ]`, seed USDC through a private ephemeral card (presets + custom amount), cards display `Co-hosts: <count>`, and every co-host receives Phase 13’s automatic `claimLpResiduals` → `claimWinnings` settlement after resolution.

**Critical constraints honored:**
- Resolved-market LP settlement remains Phase 13’s `claimLpResiduals` → `claimWinnings`; **no post-resolution `withdrawLiquidity`**.
- Reuse `lp_positions`; **schema change required: NO** (proven below).
- No schema/package/bun.lock/jupPredict/pythResolver/Railway changes; no mainnet/bot/push.

**Stage A gate status: PASS** (read-only specification; no implementation/tests run).

**Baseline:**
- HEAD `608f5c5`, with uncommitted Phase 13 changes preserved.
- Prohibited hashes:
  - `src/db/schema.ts` `908ff7a497e98a77a837405dd1ae8388ab2328e937940306b146a9738fe5c11b`
  - `package.json` `1765e3131180564658a834eddb7fe49de7496de25c627300598bc0888a7c9f59`
  - `bun.lock` `349552a1969942778d2f3d9a3025dd1537a79c6d626d22dfe68ee462953e8e52`
  - `src/core/jupPredict.ts` `d45012971240e024737602ea26211490da03614e52524fa90e72bd8c09b3fe77`
  - `src/workers/pythResolver.ts` `f6ae630e08c7dd77808d4065cc1ae673647d06075dfa8da4bb331e060b9c24a3`

## 2. Task Breakdown & Exact Files Changed

**Files changed by Stage A: NONE.**

**Planned Stage B file set:**
- `src/core/pmamm.ts` — reliable `executeDepositLiquidity` ledger persistence (retry/verification/typed `LEDGER_WRITE_FAILED`/loud structured log/mark syndications dirty), `countActiveCohosts`.
- `src/index.ts` — depositor/bot dep pass-through, `cohostCount` in `renderTargetCard`, hydration wiring.
- `src/bots/cardRenderer.ts` — `cohostCount` model, `Co-hosts: N` Telegram/Discord render, persistent `[ 💧 Co-Host ]` on all non-terminal cards.
- `src/workers/cardBroadcaster.ts` — batched `COUNT(DISTINCT user_id)` active LP aggregate.
- `src/bots/telegram.ts` — ephemeral Co-Host panel, presets/custom/Dismiss, pre-flight, deposit/hydrate/refresh/receipt, import-isolated custom amount prompt.
- `src/bots/discord.ts` — ephemeral Co-Host panel, presets, native `ModalBuilder` custom amount, Dismiss, pre-flight/deposit/receipt.
- Tests: `tests/phase14.cohostLedger.test.ts`, `phase14.cohostCard.test.ts`, `phase14.cohostEphemeral.telegram.test.ts`, `phase14.cohostEphemeral.discord.test.ts`, `phase14.multiLpSettlement.test.ts`; update legacy card/co-host assertions.
- Reports: `phase_14_stage_b_report.md`, `phase_14_stage_c_report.md`, `phase_14_report.md`; memory append at completion.

**Prohibited/untouched:** `src/db/schema.ts`, `package.json`, `bun.lock`, `src/core/jupPredict.ts`, `src/workers/pythResolver.ts`, `.env`, Railway.

## 3. Grounded Findings / Decisions / Closed Defects

### A. `lp_positions` multi-user proof — schema change NOT required (PROVEN)
- `schema.ts:196-227`: `lp_positions` has `marketPda`, `userId`, `lpSharesRaw`, `usdcContributedE6`, `withdrawn`; the only index is **non-unique** `(market_pda,user_id)` (`:225`); migration `0000` confirms no UNIQUE.
- `executeDepositLiquidity` (`pmamm.ts:573-605`) selects the `(marketPda,userId)` row and **updates accumulated contribution**, so repeated same-user deposits are supported; distinct users are separate rows.
- Creator seed and Co-Host deposits share this table. **Multiple users per market are representable; zero schema change.**
- Phase 13 `defaultListLpParticipants` (`autoClaim.ts:451-485`) selects distinct users with non-withdrawn rows and key material; the LP loop is per-user isolated (`:1085-1136`). 3+ co-hosts already settle correctly; the only gap is a missing ledger row.

### B. Ledger-write reliability (PROVEN defect)
- `executeDepositLiquidity` runs the DB market-pool bump + `lp_positions` upsert inside a best-effort `try/catch` after on-chain success (`pmamm.ts:555-610`), returning `{executed:true, signature}` even if the ledger write failed.
- Consequence: an on-chain contributor can be invisible to `Co-hosts: N`, auto-settlement, and DM `/portfolio` LP.
- Fix: extract `persistLiquidityContribution`; row-lock/`for("update")`; retry transient DB errors (3 attempts with backoff); verify persisted state after ambiguous failures; return `ledgerPersisted:false, reason:"LEDGER_WRITE_FAILED"` + loud structured error; mark syndications dirty on success. Never silently swallow.

### C. Card display/button (PROVEN current behavior)
- `MarketCardModel` has `creatorName`, `cohostName`, `isCohosted`; no count. Telegram/Discord render a single `Co-host: <name>`/`unclaimed`.
- `buildCardButtons`/`buildDiscordCardButtons` show Co-Host only when `!terminal && !isCohosted`; the button disappears after the first co-host in a group.
- Broadcaster already has a batched per-market LP aggregate query; add `COUNT(DISTINCT user_id) filter withdrawn=false`. Single-card builders use one aggregate; no N+1.
- New model field `cohostCount?`; render `Co-hosts: N` (default 0); show `[ 💧 Co-Host ]` on all non-terminal statuses (`FUNDING`/`ACTIVE`/`LIVE`), hide/reject terminal (`LOCKED`/`RESOLVED`/`REFUNDED`).

### D. Ephemeral Co-Host UX
- Telegram Phase 11 helpers already provide ephemeral send, `x:ped` receiver-bound dismiss, and `pendingImport` isolation. The new custom amount must use a **distinct** `pendingCohostAmount` state checked before `handleImportText`, mutually exclusive with import; typed in DM, never parsed as key material.
- Callback namespaces: `x:chp:<CODE>:<usdBase36>` (preset, ≤41 bytes), `x:chc:<CODE>` (custom, ≤38), `x:ped:<nonce>` (dismiss, 14); no collisions. Discord: `d:cohost:p:<CODE>:<usd>`, `d:cohost:c:<CODE>`, `d:cohost:d`, `d:modal:cohost:<CODE>` (≤100).
- Discord custom amount uses native `ModalBuilder`/`TextInputBuilder`, mirroring the existing ticket modal; `deferReply({flags:Ephemeral})` before on-chain work.
- Presets: `$2/$5/$10` filtered by `MIN_POOL_SEED_USDC_E6` ($2), `MAX_SEED_USDC_E6` ($10), user `maxTxUsdcE6`, and live USDC balance. Not the wager ladder.
- Pre-flight: market non-terminal; user wallet + encrypted keys; amount in `$2–$10`; ≤ user cap; live USDC balance; live trading gate. Rejections → zero deposit calls, zero DB writes.
- On success: reliable ledger row, `hydrateMarket`, mark syndications dirty, private receipt with amount/pool/Solscan; all syndicated cards refresh.

### E. Multi-LP settlement (PROVEN, no code change expected)
- `autoClaimResolvedMarket` runs trader claims then all distinct LP participants, per-user try/catch, `inFlightLp` coalescing, zero-residual short-circuit, DM receipts with USDC delta.
- `autoClaim.ts` uses only `claimLpResiduals` + `claimWinnings`; no post-resolution `withdrawLiquidity`.
- Only needed change is B (reliable ledger rows) so every co-host is discoverable; add 3-co-host tests and DM `c:<CODE>:LP` coverage.

### F. Decisions
1. No schema change; use `lp_positions`.
2. Ledger persistence is reliable or explicitly `LEDGER_WRITE_FAILED`; no silent drop.
3. `Co-hosts: N` = distinct active `lp_positions.userId` for the market; repeated deposits count once; creator seed counts.
4. `[ 💧 Co-Host ]` visible on all non-terminal cards; terminal reject.
5. Telegram custom amount = private DM prompt with dedicated state before import parsing; Discord = native modal.
6. Presets $2/$5/$10 filtered by caps/balance; full pre-flight before deposit.
7. Multi-LP settlement reuses Phase 13; tests only.

## 4. Exact Verification Commands & Observed Outputs

Read-only commands run by `arch-worker`:

| Command | Observed outcome |
|---|---|
| `git rev-parse HEAD`; `git status --porcelain` | `608f5c5…`; Phase 13 uncommitted tree preserved. |
| `sha256sum` five prohibited files | Matches §1. |
| `rg`/`sed` reads of schema/migrations, pmamm, autoClaim, cardRenderer, cardBroadcaster, telegram/discord, index, tests | Evidence in §3. |
| Installed `grammy@1.48.0`/`discord.js@14.28.1` types | Ephemeral/dismiss/modal APIs available. |

**NOT run (prohibited this stage):** `bun test`, `bun run typecheck`, bot start, live Telegram/Discord, transactions, Railway. Typecheck/test baseline unverified until Stage B/C.

## 5. Sub-Agent Skill Execution Audit Table

| Skill | Loading mechanism | Result |
|---|---|---|
| `rabbit_hole_protocol` | `skill` tool, exact ID | SUCCESS |
| `repository_investigator` | `skill` tool, exact ID | SUCCESS |
| `implementation_blueprinter` | `skill` tool, exact ID | SUCCESS |
| `concurrency_state_engineer` | `skill` tool denied twice; canonical disk fallback | SUCCESS via fallback; **SKILL_DRIFT** |
| `security_architect` | `skill` tool, exact ID | SUCCESS |
| `official_documentation_researcher` | `skill` tool, exact ID | SUCCESS |

## 6. Residual Notes / Next Gate Prerequisites

1. **Stage B** implements ledger reliability, count/button, ephemeral UX, and multi-LP tests; no schema/package/jupPredict/pythResolver changes.
2. **Ledger exactly-once across restart** remains deferred (would require an idempotency column/schema change); retry+verification+typed alert reduces silent loss. Do not add schema without separate approval.
3. **Legacy card tests** encode the old single-name/hide-button behavior; update deliberately, not by weakening.
4. **No live chain/bot:** all tests use fakes/`LIVE_TRADING_ENABLED=false`; no push/deploy/mainnet.
5. **Stage A verdict: PASS** — `lp_positions` multi-user reuse proven, ledger defect and UX gaps located, executable spec complete.
