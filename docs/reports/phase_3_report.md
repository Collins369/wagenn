# Wagenn — Phase 3 Stage A (Pyth Auto-Resolver & Cross-Platform Discord Sync) Audit Report

**Project:** Wagenn (Mainnet-First v2.2)  
**Phase:** 3 — Pyth Auto-Resolver & Cross-Platform Discord Sync (Stage A — Offline & `$0` Read-Only Gate)  
**Date:** 2026-12-05  
**Orchestrator:** Neon  
**Mainnet Spend:** **`$0.00`** (`LIVE_TRADING_ENABLED=false`, `AUTHORITY_OPS_ENABLED=false`, `PYTH_RESOLVER_ENABLED=false`; zero transactions signed/broadcast; zero live Pyth/Discord calls)  
**Canonical Sources:** `docs/wagenn_blueprint.md` (v2.2), `docs/TASK.md` (§9), `docs/wagenn_build_memory.md`  
**Phase 3 Overall Status:** **`PARTIAL`** — **Stage A = `PASS` (HARD PAUSE Enforced)** · **Stage B (`P3-T3`) = `BLOCKED`** pending Phase 3 `.env` credentials (`PYTH_API_KEY`, `DISCORD_BOT_TOKEN`, `DISCORD_APP_ID`, `DISCORD_GUILD_ID`) & explicit user authorization.

---

## 1. Scope & Gate 3 Stage A Status

Phase 3 Stage A delivered and independently verified the full offline/`$0`-spend implementation of:
- **Pyth Hermes v2 Auto-Resolver (`src/workers/pythResolver.ts`):** 15s crank, `@pythnetwork/hermes-client@3.1.0` `accessToken: config.PYTH_API_KEY` (`Authorization: Bearer`), thin `PriceOracleProvider` interface for deterministic `$0` testing, pure `bigint` `(price, expo) → e6` conversion and cross-multiplied `comparePythToStrikeE6` comparator (`ABOVE` → `>=`, `BELOW` → `<`), staleness (`≤ 60s`) & confidence (`≤ 5%` and `≤ $5.00`) guards, key-free fixed-base `resolution_proof_url` (`https://hermes.pyth.network`), `PYTH_API_KEY` redaction on logs/errors, execution-gated DB persistence, and `group_syndications.is_dirty = true` fan-out.
- **Cross-Platform Discord Bot (`src/bots/discord.ts`, `discord.js@14.28.1`):** Slash commands (`/wager`, `/join`, `/wallet`, `/portfolio`, `/resolve`), minimal non-privileged `GatewayIntentBits.Guilds` only (no `MessageContent`), equal Generate New & **ModalBuilder-only `MessageFlags.Ephemeral` key import (never DM chat key collection)** with immediate `interaction.showModal(...)` timing (before any DB/RPC, never after `deferReply()`), `deferReply({ flags: MessageFlags.Ephemeral })` + `ConfirmNonceStore` + immediate `deleteReply()` on confirm/cancel, `||KEY||` ephemeral export + 30s `deleteReply()`, Co-Host `depositLiquidity` + Conviction Fade rivalry pulse, shared markdown Portfolio formatter (zero `"Relayer balance..."`), and zero direct card edits in trade handlers.
- **Phase 2.5 UX Parity & Discord Broadcaster Guards (`src/bots/cardRenderer.ts`, `src/workers/cardBroadcaster.ts`):** `renderDiscordMarketCard` mirrors Phase 2.5 rules (Creator `"Wagenn"` default, Co-host admin or `"unclaimed"`, hide `[ 🔗 Co-Host ]` when `isCohosted`, zero `"Beta · PREDICT..."`, zero `"Asset: USDC"` public button); `DiscordBroadcasterAdapter` enforces **Error `30046`** (`card_created_at > 1h` → forced Idle 60s), **Error `20022`** (checks **BOTH** `ChannelType.GuildAnnouncement` **AND** `MessageFlags.Crossposted` before auto-editing), and `10008`/`10003`/`50001`/`50013` pruning without blocking sibling TG/Discord chats.
- **Authority Isolation & `/resolve` (`src/bots/authorityOps.ts`, `src/bots/telegram.ts`, `src/web/server.ts`, `src/index.ts`):** `resolveMarketWithAuthority` & shared `resolveSocialMarket` (`SOCIAL`-only, badged resolver/operator locked, fail-closed, execution-gated DB reconcile), Telegram `/resolve <code> YES|NO`, `/health` (`phase: 3`, `discordReady` via `client.isReady()`, `pythResolverEnabled`), unified boot & ordered shutdown.

**Guardrails held:** `$0.00` mainnet spend; zero `src/db/schema.ts` drift; exact `.env.example` ⟷ `EnvSchema` parity; zero blast-radius hits (`FEE_ROUTER_PRIVATE_KEY`, `RELAYER_PRIVATE_KEY`, `WAGENN_MASTER_KEK_HEX` absent from `src/bots/*`, `src/workers/*`, `src/web/*`, `src/index.ts`); zero secret/PII leaks.

**Gate 3 Stage A Verdict: `PASS` (Hard Pause Enforced before Stage B).**

---

## 2. Task Breakdown & Exact Files Changed

| Task | Owner | Result |
|---|---|---|
| `P3-A1`–`P3-A4` | `arch-worker` (read-only) | Grounded `@pythnetwork/hermes-client@3.1.0` `accessToken` Bearer auth & `{ parsed: true }`, `discord.js@14.28.1` `showModal()` timing & `Guilds`-only intent, `Routes` from `discord-api-types/v10`, `30046`/`20022` broadcaster guards, `ABOVE`/`BELOW` DB enum (`F1`), `cardCreatedAtMs` gap (`F2`), and Stage A verifier contract. |
| `P3-B1`–`P3-B5` + Remediation | `build-worker` | Implemented Phase 3 across 10 `src/`+`.env.example` files and closed all independent review defects (`H1`, `M1`, `M2`, `M3`, `L1`, `L2`). |
| `P3-T1`–`P3-T2` + Final Re-Verify | `test-worker` | Authored 100 Phase 3 tests across 4 files + `scripts/verify-phase3.ts` (`18/18 PASS`), caught `H1`/`M1`/`M2`/`M3`/`L1`/`L2` with failing regression probes, and independently re-verified all 500/500 tests green after remediation. |

**Exact Files Modified / Created:**
- **Modified:** `.env.example`, `src/config.ts`, `src/bots/authorityOps.ts`, `src/bots/cardRenderer.ts`, `src/bots/telegram.ts`, `src/workers/cardBroadcaster.ts`, `src/web/server.ts`, `src/index.ts`, `docs/TASK.md`, `docs/wagenn_build_memory.md`.
- **Created:** `src/workers/pythResolver.ts`, `src/bots/discord.ts`, `tests/phase3.pyth.test.ts`, `tests/phase3.discord.test.ts`, `tests/phase3.broadcaster.test.ts`, `tests/phase3.resolve.test.ts`, `scripts/verify-phase3.ts`, `docs/reports/phase_3_report.md`.
- **Untouched (Proven):** `src/db/schema.ts`, `package.json`, `.env`, `docs/wagenn_blueprint.md`, existing `tests/phase{0,1,2}.*`, `scripts/verify-phase{0,2}.ts`.

---

## 3. Grounded Findings, Decisions & Closed Defects

### Locked Decisions
- **`F1` (DB `price_operator` Binary Partition):** `src/db/schema.ts` uses `price_operator = ["ABOVE", "BELOW"]` (zero schema migration). Locked exact integer tie semantics: `ABOVE` → `YES` iff `comparePythToStrikeE6(price, expo, strikeE6) >= 0`; `BELOW` → `YES` iff `comparePythToStrikeE6(price, expo, strikeE6) < 0`.
- **4 Locked Phase 3 Requirements (All Verified `PASS`):**
  1. `showModal()` fires immediately on Import Key button click (event-trace test confirms `["showModal"]` only, before any DB/RPC, never after `deferReply()`).
  2. `PYTH_API_KEY` passed via `HermesClient` `accessToken` (`Authorization: Bearer`); key never appears in `resolution_proof_url`, Postgres rows, cards, or logs (logger-spy redaction proven on success + error paths); `PriceOracleProvider` enables `$0` deterministic testing.
  3. Phase 2.5 UX parity on `renderDiscordMarketCard`, `/wallet`, and `/portfolio` (Creator `"Wagenn"`, Co-host `"unclaimed"`, hide `[ 🔗 Co-Host ]` when `isCohosted`, zero `"Beta · PREDICT..."`, zero `"Asset: USDC"`, shared markdown formatter, zero `"Relayer balance..."`).
  4. Discord Error `20022` guard checks **BOTH** `ChannelType.GuildAnnouncement` **AND** `MessageFlags.Crossposted` before auto-editing.

### Independent Review Defects & Dispositions
| ID | Severity | Finding | Disposition |
|---|---|---|---|
| **H1** | HIGH | Discord broadcaster edited `content` only, leaving `/join` Embed stale. Fixed: `createDiscordCardAdapter` + `createDiscordCardApiFromClient` now edit `{ content, embeds: [embed], components }` with Discord markdown body. | **`CLOSED`** |
| **M1** | MEDIUM | `pythResolver` & `resolveSocialMarket` mutated Postgres `RESOLVED` on dry-run (`sent: false`, `signature: null`). Fixed: gated strictly on `sent === true && Boolean(signature)` (returns `SIMULATED` without DB mutation on dry-run). | **`CLOSED`** |
| **M2** | MEDIUM | `createDiscordCardApiFromClient` swallowed coded `10003 Unknown Channel` errors into generic `channel_unavailable`. Fixed: coded Discord REST errors propagate → `CHAT_GONE` → `clearCardMessage` prune. | **`CLOSED`** |
| **M3** | MEDIUM | Discord `/wager` was a stub. Fixed: wired operator allowlist (`adminDiscordUserIds`) + `AUTHORITY_OPS_ENABLED` + `deps.createMarket` via `authorityOps`. | **`CLOSED`** |
| **L1** | LOW | `/health.discordReady` checked `discord != null` instead of gateway readiness. Fixed: `discord?.client.isReady() ?? false`. | **`CLOSED`** |
| **L2** | LOW | Discord `/wallet` replied without `deferReply` first. Fixed: `await deferEphemeral(interaction)` before DB lookup. | **`CLOSED`** |
| **L3** | LOW | Telegram `/resolve` standalone fallback omits `connection` (runtime `index.ts` supplies `connection`; zero Stage A/B impact). | **`OPEN` (Non-Gating)** |
| **L4** | LOW | Discord card edit sends both `content` and `embeds` (minor visual duplication; `/join` uses `content: ""`). | **`OPEN` (Non-Gating, Advisory)** |

---

## 4. Exact Verification Commands & Observed Outputs (Final Tree, `$0` Spend)

| Command | Tier | Exit | Observed Output |
|---|---|---:|---|
| `bun run typecheck` | Static TS (`tsc --noEmit`) | `0` | Zero errors |
| `bun test` | Unit + Integration + Adversarial + Logger-Spy (13 files) | `0` | **500 pass / 0 fail**, 2,258 `expect()` calls (400 pre-existing Phase 0/1/2/2.5 + 100 Phase 3: `pyth` 35, `broadcaster` 25, `discord` 28, `resolve` 12) |
| `LIVE_TRADING_ENABLED=false AUTHORITY_OPS_ENABLED=false PYTH_RESOLVER_ENABLED=false bun run scripts/verify-phase3.ts --stage-a` | Stage A Static/Runtime Verifier (`$0` spend) | `0` | **18 PASS / 0 FAIL / 0 SKIP** |
| `git diff --exit-code src/db/schema.ts` | Schema Immutability | `0` | Zero diff |
| Blast-radius & Secret/PII scan (`src/bots/*`, `src/workers/*`, `src/web/*`, `src/index.ts`, `/health`, `/api/metrics`) | Security Hygiene | Clean | **0 hits**; `.env` ignored & untracked; `piiKeys=[]`, `secretLeak=false` |

---

## 5. Sub-Agent Skill Execution Audit Table

| Agent / Session | Loaded via `skill` tool | Read from canonical disk path | Missing / Skipped | Drift |
|---|---|---|---|---|
| **Neon** (orchestrator) | `rabbit_hole_protocol`, `build_memory_keeper` | none | none | **none** |
| **`arch-worker`** — `ses_db8bb4ed8ffeI2u9aVunLy1nXi` | `rabbit_hole_protocol`, `official_documentation_researcher`, `repository_investigator`, `architecture_guardian`, `security_architect`, `implementation_blueprinter` | none | none | **none** |
| **`build-worker`** — `ses_db8bedbc9ffe90xnRpPRXIqTMx` (docs §9 update) | `rabbit_hole_protocol` | none | none | **none** |
| **`build-worker`** — `ses_db8b6d8f9ffeAWgQfyQFba89Z9` (`P3-B1`–`B5` + remediation) | `rabbit_hole_protocol`, `vertical_slice_builder`, `provider_integration_builder`, `secure_implementation_engineer`, `concurrency_state_engineer`, `api_contract_engineer` | none | none | **none** |
| **`test-worker`** — `ses_db8ad44cfffexEN1n6dnfj9R5s` (`P3-T1`–`T2` + final re-verify) | `rabbit_hole_protocol`, `unit_test_engineer`, `integration_test_engineer`, `adversarial_test_engineer`, `security_validation_engineer`, `quality_gate_engineer`, `code_review_engineer`, `outcome_verification_engineer`, `reconciliation_engineer` | none | none | **none** |

**Skill Audit Verdict: ZERO `SKILL_DRIFT`** (100% of invoked skills loaded via the OpenCode `skill` tool).

---

## 6. Residual Notes & Next Gate Prerequisites (Stage B — Live Gate 3)

- **Evidence Tier Caveat:** Stage A is strictly offline/static/unit/integration (`$0` spend). Real Discord Gateway/Modal API rendering, live Pyth Hermes v2 HTTP responses, live Railway Postgres writes, and on-chain `resolveMarket` broadcasts remain **unverified until Stage B (`P3-T3`)**.
- **Optional Pre-Stage-B Polish:** Close `L4` (`content: ""` on Discord embed edits so the card body doesn't render twice) and `L3` (pass `deps.connection` in standalone Telegram `/resolve` fallback).
- **Stage B (`P3-T3`) Prerequisites (Hard Pause Active):**
  1. Add `PYTH_API_KEY`, `DISCORD_BOT_TOKEN`, `DISCORD_APP_ID`, `DISCORD_GUILD_ID` (and optional `ADMIN_DISCORD_USER_IDS`) to `.env`.
  2. Explicit user authorization for Stage B micro-stake live execution (`DEV_SAFETY_CAPS=true`): Discord Co-Host Fade / wager on reusable `DozPPy...` repricing the Telegram card in `≤ 5s`, plus ONE short-expiry micro-stake `PRICE_PYTH` market auto-resolved by `pythResolver.ts`.
