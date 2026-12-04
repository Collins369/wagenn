# Wagenn — Phase 0 Completion & Audit Report

**Project:** Wagenn (v2.2 — Mainnet-First, Locked)  
**Canonical Sources:** `docs/wagenn_blueprint.md` (v2.2), `docs/TASK.md`, `docs/wagenn_build_memory.md`  
**Date:** 2026-12-04  
**Author:** Neon (Orchestrator)  
**Mainnet Spend:** **`$0.00`** (strictly read-only RPC/WS/Postgres verification; zero transactions signed or broadcast)

---

## 1. Scope & Gate Status

- **Phase 0 Objective:** Pivot Wagenn to a 4-day Mainnet-First build (Fri Dec 4 – Tue Dec 8, 2026, 4:00 PM ET), embed all 14 Section 7 Core + Mainnet-First Safety Guardrails directly in `docs/TASK.md`, ground `@pm-amm/sdk@0.2.0` + external Mainnet APIs (Jupiter Swap V2 `/build`, Pyth Hermes v2, Helius `getPriorityFeeEstimate`, OrbitFlare), scaffold the Bun + TypeScript + Zod (`DEV_SAFETY_CAPS=true`, `assertMainnetGenesis()`) + 6-table Drizzle Postgres + `Dockerfile` repository, push the schema to Railway Postgres, and pass full independent read-only Gate 0 verification.
- **Explicitly Out of Scope:** Any live Solana signing/broadcast (`$0` spend), Phase 1+ application logic (`src/wallet/*`, `src/core/*`, `src/bots/*`, `src/workers/*`, `src/web/*`, `scripts/e2e-mainnet-canary.ts`).
- **Gate 0 Exit Status:** **`PASS`** (strictly bounded to Phase 0 / Gate 0 acceptance criteria; independently verified by `test-worker` and reconciled by Neon).

---

## 2. Task-by-Task Breakdown & Exact Files Created / Modified

### Orchestrator & Governance Setup (Neon)
| Item | Status | Files Created / Modified |
|---|---|---|
| Upgrade blueprint to v2.2 (Mainnet-First; removed devnet mock-USDC bridge & `e2e-devnet.ts`; added 7 Mainnet-First Safety Guardrails; compressed to 4-day Dec 4–8 schedule) | `PASS` | `docs/wagenn_blueprint.md` (modified) |
| Populate & maintain single-source-of-truth tracker with embedded guardrails, 3-sub-agent workstreams & Gate 0 checklist | `PASS` | `docs/TASK.md` (populated & updated) |
| Install Bun `1.4.5` (`~/.bun/bin/bun`) with user authorization (closing host blocker `B1`) | `PASS` | Host user runtime (`~/.bun/bin/bun`) |
| Record cumulative Phase 0 engineering memory before closing Gate 0 | `PASS` | `docs/wagenn_build_memory.md` (populated) |

### Workstream A — `arch-worker` (Read-Only Grounding)
| Task ID | Scope | Status | Files Modified |
|---|---|---|---|
| **`P0-A1`** | Ground `@pm-amm/sdk@0.2.0`, peer dependencies, mainnet PREDICT program ID & USDC mint from `llms.txt` / `hackathon.md` + npm registry + live read-only RPC | `PASS` | None (read-only) |
| **`P0-A2`** | Ground exact `@pm-amm/sdk` `send.*` / `ix.*` signatures & PDAs (Commitment Vault, `depositLiquidity`, `swap`, `resolveMarket`, `claimWinnings`, `withdrawLiquidity`) + post-install `sha256` diff of `node_modules/@pm-amm/sdk/dist/index.d.ts` | `PASS` | None (read-only) |
| **`P0-A3`** | Ground host Bun `1.4.5`, Jupiter Swap V2 `/build`, Pyth Hermes v2, Helius `getPriorityFeeEstimate`, OrbitFlare auth, `grammy@1.48.0` Bot API 10.3 ephemerals, `discord.js@14.28.1` | `PASS` | None (read-only) |
| **`P0-A4`** | Deliver pinned `package.json`, `tsconfig.json`, `drizzle.config.ts`, 6-table Drizzle schema spec & `.env.example` / `src/config.ts` contract + conformance review | `PASS` | None (read-only) |

### Workstream B — `build-worker` (Infra, Config, Schema & DB Push)
| Task ID | Scope | Status | Files Created / Modified |
|---|---|---|---|
| **`P0-B1`** | Create `.gitignore` **before** `git init`, create `package.json` & `tsconfig.json`, run `bun install` (159 packages), verify Bun ESM import of `@pm-amm/sdk` | `PASS` | `.gitignore`, `package.json`, `bun.lock`, `tsconfig.json` |
| **`P0-B2`** | Create `.env.example` (27 keys), `Dockerfile` (`oven/bun:1-alpine`), `drizzle.config.ts`, Zod `src/config.ts` (`DEV_SAFETY_CAPS=true`, `assertMainnetGenesis()`, `applyApiKeyQuery()`) | `PASS` | `.env.example`, `Dockerfile`, `drizzle.config.ts`, `src/config.ts` |
| **`P0-B3`** | Implement 6-table Drizzle schema (`users`, `markets`, `group_syndications`, `lp_positions`, `trades`, `fee_ledger`; 9 enums; zero float columns), `src/db/index.ts`, minimal bootable `src/index.ts`, Section 6.1 folder placeholders | `PASS` | `src/db/schema.ts`, `src/db/index.ts`, `src/index.ts`, `src/{wallet,core,bots,workers,web}/.gitkeep`, `scripts/.gitkeep` |
| **`P0-B4`** | Offline `bun run typecheck`, `drizzle-kit generate` DDL audit, plus pre-`db:push` polish (`S1`, `S2`, `C1`, `C2`) | `PASS` | `src/db/schema.ts`, `src/config.ts`, `.env.example` |
| **`P0-B5`** | Push 6-table schema to Railway Postgres (`bun run db:push --force`) + read-only DB structure audit | `PASS` | Live Railway Postgres (6 tables, 9 enums, 9 FKs, 18 indexes + 6 PKs) |

### Workstream C — `test-worker` (Independent Verification Harness & Gate 0 Audit)
| Task ID | Scope | Status | Files Created / Modified |
|---|---|---|---|
| **`P0-T1`** | Author `scripts/verify-phase0.ts` (`--static`, `--sdk`, `--db`, `--rpc`, `--all`) and `tests/phase0.test.ts` | `PASS` | `scripts/verify-phase0.ts`, `tests/phase0.test.ts` |
| **`P0-T2`** | Run independent offline sweep (`typecheck`, `bun test`, `verify-phase0.ts --static --sdk`, secret scan) | `PASS` | None |
| **`P0-T3`** | Run full independent live read-only (`$0` spend) Gate 0 sweep (`typecheck`, `bun test`, `verify-phase0.ts --all`, secret scan) | `PASS` | `scripts/verify-phase0.ts`, `tests/phase0.test.ts` (added `trades.source_platform NOT NULL` + error sanitization assertions) |

---

## 3. Grounded Findings, Architectural Decisions & Closed Defects

### Verified Technical Facts & Locked Decisions
1. **SDK & Peer Dependencies (`PROVEN`):** `@pm-amm/sdk@0.2.0` (`dist/index.d.ts` `sha256: f4c2dd1a58de0bbc4384ec38003c84ba80a72a1cc1578f66f84eabdc5e38e4d5`, byte-identical to published tarball) requires `@solana/web3.js@1.98.4` (v1, NOT v2/v3), `@anchor-lang/core@1.2.2` (NOT `@coral-xyz/anchor`), and `@solana/spl-token@0.4.15`. Single copies installed in `node_modules`. Bun `1.4.5` ESM imports `@pm-amm/sdk` cleanly (`PmAmmClient: function`) with no `createRequire` fallback needed.
2. **Mainnet Constants Verified Live (`PROVEN`):**
   - Genesis hash: `5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d`
   - PREDICT program: `GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y` (exists & `executable: true`, owned by `BPFLoaderUpgradeable`)
   - Mainnet USDC mint: `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v` (`spl-token` mint, `decimals: 6`)
   - PREDICT Protocol DAO: `4qXyczAr5DuBVaHUwmZT5Xt6hgQ6RwqBYcFGtrv8QEph` (`SWAP_FEE_BPS = 200`, 50% DAO / 50% creator)
3. **External APIs Grounded (`PROVEN`):**
   - **Jupiter:** Metis Swap v1 deprecated; current 0-bps raw-instruction endpoint is **Swap V2 `/build`** (`https://api.jup.ag/swap/v2/build`, optional `x-api-key`, keyless works at 0.5 RPS).
   - **Telegram & Discord:** `grammy@1.48.0` (`@grammyjs/types@5.2.0`) natively types Bot API 10.3 ephemerals (`ephemeral_message_parameters`, `deleteEphemeralMessage`, `BotCommand.is_ephemeral`); `discord.js@14.28.1` supports `MessageFlags.Ephemeral`.
   - **Helius & OrbitFlare:** Helius `getPriorityFeeEstimate` JSON-RPC contract documented; OrbitFlare uses `?api_key=` / `x-api-key` header.
   - **Pyth Hermes v2:** Price-update endpoints (`/v2/updates/price/*`) now return HTTP `401` without an API key; **`PYTH_API_KEY`** logged as a Phase 3 prerequisite (`A10`/`B2`).
4. **User-Locked Phase 1 Architecture Decisions Recorded in Phase 0:**
   - **Two-ATA Dynamic Rent Scaling (`A8`):** Because `ix.swap` requires both YES and NO ATAs (`AccountNotInitialized 3012` otherwise), scale atomic USDC rent reimbursement by `missingAtaCount`.
   - **Separate Authority/Fee-Router Signer (`A16`):** Keep `FEE_ROUTER_PRIVATE_KEY` + `FEE_ROUTER_PUBKEY` separate from `RELAYER_PRIVATE_KEY`.

### Defects / Blockers Encountered & Closed in Phase 0
| ID | Issue | Severity | Resolution | Disposition |
|---|---|---|---|---|
| **`B1`** | Host VPS did not have `bun` installed | High | User authorized installing Bun `1.4.5` (`~/.bun/bin/bun`) | **`CLOSED`** |
| **`F1`** | `.env` `DATABASE_URL` had unresolved Railway `${{...}}` template syntax | High | User replaced with expanded Railway Public Network URI; `db:push` succeeded | **`CLOSED`** |
| **`F2`** | `.env` `ORBITFLARE_RPC_URL` used `http://` (rejected by `EnvSchema`) | Medium | User updated to `https://`; live OrbitFlare check passed | **`CLOSED`** |
| **`F3`** | `drizzle-kit@0.31.11` failed JSON-serializing JS `bigint` literals in `.default(25_000_000n)` | Medium | Replaced with SQL expression defaults (`.default(sql\`25000000\`)`, `.default(sql\`0\`)`), emitting exact PG `DEFAULT 25000000` / `DEFAULT 0` | **`CLOSED`** |
| **`S1`–`S2`** | `trades.source_platform` was nullable; FKs defaulted to `NO ACTION` | Medium/Low | Set `trades.source_platform` `NOT NULL` and explicit `ON DELETE` rules across all 9 FKs before `db:push` | **`CLOSED`** |
| **`C1`–`C2`** | `.env.example` Helius query param used `?api_key=` instead of `?api-key=`; `PUBLIC_BASE_URL`/`PYTH_HERMES_URL` allowed non-HTTPS | Low | Updated template to `?api-key=` and enforced `https://` in `src/config.ts` | **`CLOSED`** |
| **Test Finding #1** | Drizzle inline `*_unique` constraint names vs `*_uq` wording | Low/Info | Semantic uniqueness on exact columns verified in live Postgres; accepted by Neon | **`CLOSED`** |

---

## 4. Exact Verification Commands Executed & Observed Outputs

All final checks ran against the final Phase 0 working tree on Bun `1.4.5` (strictly `$0` mainnet spend):

| # | Command | Executor | Exit | Observed Output |
|---|---|---|---:|---|
| 1 | `git check-ignore -v .env && git ls-files .env` | `build-worker`, `test-worker`, Neon | `0` | `.env` matched `.gitignore:1:.env`; `git ls-files .env` empty (untracked) |
| 2 | `bun install` | `build-worker` | `0` | `159 packages installed`; `bun.lock` generated |
| 3 | `bun -e 'import { PmAmmClient } from "@pm-amm/sdk"; console.log(typeof PmAmmClient)'` | `build-worker`, `arch-worker` | `0` | `PmAmmClient: function` (Bun ESM works natively) |
| 4 | `bun run db:push --force` | `build-worker` | `0` | `[✓] Changes applied` (6 tables, 9 enums, 9 FKs, 18 named indexes + 6 PKs) |
| 5 | `bun run typecheck` | `test-worker`, Neon | `0` | `tsc --noEmit`, zero errors |
| 6 | `bun test` (`tests/phase0.test.ts`) | `test-worker` | `0` | **34 pass, 0 fail**, 155 `expect()` calls |
| 7 | `bun run scripts/verify-phase0.ts --all` | `test-worker` | `0` | **147 PASS, 0 FAIL, 5 INFO → RESULT: PASS** |
| 8 | Secret-leak regex scan over full 166-line verifier log | `test-worker` | Clean | **0 matches**; only redacted hostnames printed |

### Live Read-Only Telemetry Independently Observed (`$0` Spend)
- **Helius Mainnet RPC:** `getGenesisHash() = 5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d` (exact match), `getSlot() = 477390597`, `solana-core 4.4.2`, dynamic `getMinimumBalanceForRentExemption(165) = 1,488,440` lamports (`0.00148844 SOL`, SIMD-0437 Step 2), `getAccountInfo(GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y)` exists & `executable === true`.
- **Helius Mainnet WS:** Real `slotSubscribe` → numeric subscription ack → `slotUnsubscribe` → clean close (`PASS`).
- **OrbitFlare Failover Mainnet RPC:** `getGenesisHash()` exact Mainnet-Beta match, `getSlot() = 477390599` (`PASS`).
- **Railway Postgres:** `SELECT 1` passed; `information_schema` confirmed all **6/6** tables (`users`, `markets`, `group_syndications`, `lp_positions`, `trades`, `fee_ledger`), **zero** float/real/double/numeric columns, 19 `bigint` monetary columns, 3 `integer` bps columns, `trades.source_platform` `is_nullable = NO`, and all required unique constraints & indexes.

---

## 5. Sub-Agent Execution Record & Skills Actually Invoked

| Agent | Session ID | Task IDs Executed | Skills Actually Invoked |
|---|---|---|---|
| **Neon** (Orchestrator) | Parent session | Blueprint v2.2 pivot, `TASK.md`, Bun install, delegation, reconciliation, Gate 0 verdict, build memory | `rabbit_hole_protocol` (skill tool), `build_memory_keeper` (skill tool) |
| **`arch-worker`** | `ses_dbeff9356ffepjq5RZqfts9qnG` | `P0-A1`, `P0-A2` (docs + post-install `.d.ts` diff), `P0-A3`, `P0-A4` | `rabbit_hole_protocol`, `official_documentation_researcher`, `implementation_blueprinter` (all via skill tool) |
| **`build-worker`** | `ses_dbee9e9c3ffeH5zoZv4xRTUmxl` | `P0-B1`, `P0-B2`, `P0-B3`, `P0-B4`, polish (`S1`/`S2`/`C1`/`C2`), `P0-B5` | `rabbit_hole_protocol`, `database_migration_guardian`, `secure_implementation_engineer`, `vertical_slice_builder` (all via skill tool) |
| **`test-worker`** | `ses_dbee32bbbffe8eBiFqYNQ99n9h` | `P0-T1`, `P0-T2`, `P0-T3` | `rabbit_hole_protocol`, `unit_test_engineer`, `contract_test_engineer`, `quality_gate_engineer`, `outcome_verification_engineer` (all via skill tool) |

---

## 6. Residual Notes & Unverified Items Outside Phase 0 Scope

1. **Docker Build Not Executed:** `Dockerfile` (`oven/bun:1-alpine`, non-root `USER bun`, no `.env` copy) was verified statically; no `docker build` daemon run was executed in Phase 0.
2. **Daemon Boot Not Run:** `src/index.ts` was verified for clean compilation, non-executing import, and genesis-assertion unit/RPC tests, not run as a long-lived HTTP server daemon.
3. **Phase 3 External Prerequisite (`A10`/`B2`):** `PYTH_API_KEY` will be required before Phase 3 (`PythResolver`) because Pyth Hermes v2 `/v2/updates/price/*` returns HTTP `401` without a key.
4. **Protocol §10.1 Compatibility Note:** OpenCode child-session handoff reports are used provisionally with bounded waits and independent orchestrator reconciliation; full durable handoff state-machine compatibility under Rabbit Hole Protocol §10.1 remains an explicit integration note (non-blocking for this project).
5. **Git Commits:** `git init` completed and `.env` is ignored; no commits have been created yet (all project files remain untracked in the working tree awaiting your preferred commit cadence).
