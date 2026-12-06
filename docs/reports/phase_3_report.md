# Wagenn — Phase 3 (Pyth Auto-Resolver & Cross-Platform Discord Sync) Audit Report

**Project:** Wagenn (Mainnet-First v2.2)  
**Phase:** 3 — Pyth Auto-Resolver & Cross-Platform Discord Sync (Stage A Offline/`$0` Gate + Stage B Live Gate 3)  
**Date:** 2026-12-05 (Stage A) · 2026-12-06 (Stage B live)  
**Orchestrator:** Neon  
**Mainnet Spend:** Stage A **`$0.00`**; Stage B micro-stake **≈ `$3.91` total project consumed** (market rent `33,995,320` lamports + two `$1.00 USDC` wagers + ~65k lamports tx fees; internal relocations `$1.35 USDC` + `0.031 SOL` remain in project wallets)  
**Canonical Sources:** `docs/wagenn_blueprint.md` (v2.2 + user-authored v2.3 Phase 6 spec), `docs/TASK.md` (§9), `docs/wagenn_build_memory.md`  
**Phase 3 Overall Status:** **`PASS`** — **Stage A = `PASS`** (hard pause enforced) · **Stage B (`P3-T3`) = `PASS`** (bounded live Gate 3, after two remediation cycles).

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
| `P3-T3` Stage B live canary | `test-worker` | `$0` smoke PASS (Pyth SOL/BTC live, Discord ready + commands, `/health` phase 3); first live canary proved market `WGN-5J88`, `$1.00` wager, live Pyth auto-resolution (`NO` @ $55.9802 < $56), on-chain resolve + key-free proof — but produced 2 live acceptance failures (`D1`, `D2`). |
| Live-defect remediation | `build-worker` | `D1`: WS/trade paths refresh `last_activity_at` for all market syndications. `D2`: `statusBadge()` + winner rendered in TG & Discord bodies; terminal statuses hide wager prompt/bet buttons. `D3`: measured `MARKET_CREATION_MAX_SOL_LAMPORTS = 40_000_000n`. |
| Stage B re-check | `test-worker` | Natural (non-forced) sync **TG 66 ms / Discord 552 ms**; resolved card live re-render **TG 1284 ms / Discord 2047 ms** with `✅ RESOLVED · Winner: NO`; fee ledger conserved, 0 pending, secrets clean. **Gate 3 PASS.** |

**Exact Files Modified / Created:**
- **Modified:** `.env.example`, `src/config.ts`, `src/bots/authorityOps.ts`, `src/bots/cardRenderer.ts`, `src/bots/telegram.ts`, `src/workers/cardBroadcaster.ts`, `src/workers/heliusListener.ts`, `src/core/pmamm.ts`, `src/wallet/authoritySigner.ts`, `src/web/server.ts`, `src/index.ts`, `docs/TASK.md`, `docs/wagenn_build_memory.md`.
- **Created:** `src/workers/pythResolver.ts`, `src/bots/discord.ts`, `tests/phase3.pyth.test.ts`, `tests/phase3.discord.test.ts`, `tests/phase3.broadcaster.test.ts`, `tests/phase3.resolve.test.ts`, `tests/phase3.remediation.test.ts`, `scripts/verify-phase3.ts`, `docs/reports/phase_3_report.md`.
- **Untouched (Proven):** `src/db/schema.ts`, `package.json`, `.env`; `docs/wagenn_blueprint.md` carries a **user-authored v2.3 Phase 6 X-spec change** (preserved, out of phase scope).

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
| **L3** | LOW | Telegram `/resolve` standalone fallback omitted `connection`. Fixed: `TelegramBotDeps` `connection`/`pmammClient` passed into the fallback; wired in `src/index.ts`. | **`CLOSED`** |
| **L4** | LOW | Discord card edit sent both `content` and `embeds` (duplicate body). Fixed: `content: ""` with embed as single source of truth. | **`CLOSED`** |
| **D1** | HIGH (live) | Trade/WS paths never refreshed `group_syndications.last_activity_at`, so cards stayed IDLE (60s / ≥500 bps); a 468-bps wager did not reprice within 5s. Fixed: `markSyndicationsDirty` + `persistTradeWithFees` + `finalizePendingSolWager` refresh `last_activity_at` for ALL syndications of the market. | **`CLOSED`** (live TG 66 ms / Discord 552 ms) |
| **D2** | HIGH (live) | `statusBadge()` was dead code — resolved cards showed no `RESOLVED`/winner and still said "Place your wagers". Fixed: badge + winner rendered in TG & Discord bodies; terminal statuses hide prompt and YES/NO bets. | **`CLOSED`** (live TG 1284 ms / Discord 2047 ms) |
| **D3** | MEDIUM | `createMarketWithAuthority` declared a 0.03 SOL cap while `initializeMarket` actually consumes `33,995,320` lamports (~0.034 SOL incl. Metaplex metadata). Fixed: `MARKET_CREATION_MAX_SOL_LAMPORTS = 40_000_000n` (opt-in for `initializeMarket`; wager/seed guards unchanged). | **`CLOSED`** |

---

## 4. Exact Verification Commands & Observed Outputs (Final Tree, `$0` Spend)

| Command | Tier | Exit | Observed Output |
|---|---|---:|---|
| `bun run typecheck` | Static TS (`tsc --noEmit`) | `0` | Zero errors |
| `bun test` | Unit + Integration + Adversarial + Logger-Spy (14 files) | `0` | **514 pass / 0 fail**, 2,339 `expect()` calls (500 Phase 0–3 + 14 remediation regression tests) |
| `LIVE_TRADING_ENABLED=false AUTHORITY_OPS_ENABLED=false PYTH_RESOLVER_ENABLED=false bun run scripts/verify-phase3.ts --stage-a` | Stage A Static/Runtime Verifier (`$0` spend) | `0` | **18 PASS / 0 FAIL / 0 SKIP** |
| `bun run scripts/verify-phase3.ts --stage-a` (no overrides; at-rest flags from `.env`) | At-Rest Safety Flags | `0` | `LIVE_TRADING_ENABLED=false`, `AUTHORITY_OPS_ENABLED=false`, `PYTH_RESOLVER_ENABLED=false`, `DEV_SAFETY_CAPS=true` |
| `git diff --exit-code src/db/schema.ts` / `package.json` | Immutability | `0` | Zero diff |
| Blast-radius & Secret/PII scan (`src/bots/*`, `src/workers/*`, `src/web/*`, `src/index.ts`, live logs, Discord embeds, DB proof URLs) | Security Hygiene | Clean | **0 hits**; `.env` ignored & untracked; `apiKeyLeak=false`; only public tx signatures matched base58 patterns |

---

## 5. Sub-Agent Skill Execution Audit Table

| Agent / Session | Loaded via `skill` tool | Read from canonical disk path | Missing / Skipped | Drift |
|---|---|---|---|---|
| **Neon** (orchestrator) | `rabbit_hole_protocol`, `build_memory_keeper` | none | none | **none** |
| **`arch-worker`** — `ses_db8bb4ed8ffeI2u9aVunLy1nXi` | `rabbit_hole_protocol`, `official_documentation_researcher`, `repository_investigator`, `architecture_guardian`, `security_architect`, `implementation_blueprinter` | none | none | **none** |
| **`build-worker`** — `ses_db8bedbc9ffe90xnRpPRXIqTMx` (docs §9 update) | `rabbit_hole_protocol` | none | none | **none** |
| **`build-worker`** — `ses_db8b6d8f9ffeAWgQfyQFba89Z9` (`P3-B1`–`B5` + remediation) | `rabbit_hole_protocol`, `vertical_slice_builder`, `provider_integration_builder`, `secure_implementation_engineer`, `concurrency_state_engineer`, `api_contract_engineer` | none | none | **none** |
| **`test-worker`** — `ses_db8ad44cfffexEN1n6dnfj9R5s` (`P3-T1`–`T2` + final re-verify) | `rabbit_hole_protocol`, `unit_test_engineer`, `integration_test_engineer`, `adversarial_test_engineer`, `security_validation_engineer`, `quality_gate_engineer`, `code_review_engineer`, `outcome_verification_engineer`, `reconciliation_engineer` | none | none | **none** |
| **`test-worker`** — same session (Stage B: smoke, live canary, re-check, remediation tests) | `live_test_engineer`, `end_to_end_test_engineer` (additional, loaded via `skill` tool on the live rounds) | none | none | **none** |
| **`build-worker`** — same session (L3/L4 + live-defect remediation) | Existing six build skills re-applied; no new loads required | none | none | **none** |

**Skill Audit Verdict: ZERO `SKILL_DRIFT`** (100% of invoked skills loaded via the OpenCode `skill` tool).

---

## 6. Residual Notes, Caveats & Next Gate (Phase 4)

- **Gate 3 closed (`PASS`, bounded):** Both prior live acceptance failures were remediated and re-proven live. `L3`/`L4` are `CLOSED`; `D1`/`D2`/`D3` are `CLOSED` with live or unit-verified regression evidence.
- **Disclosed live caveats (not failures):**
  - The resolved-card terminal flush was exercised by a test-setup `is_dirty=true` on the already-resolved `WGN-5J88` cards (proves renderer + terminal flush end-to-end); the fresh on-chain auto-resolution itself was proven in the prior canary (`36GQ1Vu…`).
  - Bounded to one short-expiry `PRICE_PYTH` market, two `$1.00` wagers, and one Discord guild/channel; no claim of universal behavior beyond this evidence.
  - `sendAuthorityTransaction` still validates the *declared* creation budget, not post-settlement actual spend (now truthful at 40M lamports vs measured 33,995,320).
  - A `<100 bps` HOT move still does not flush (existing delta gate); intentional.
- **Phase 4 prerequisites:** lift `DEV_SAFETY_CAPS=false` for public launch, provision Railway production deploy (App Sleeping OFF), run live traction push, and confirm relayer velocity caps/`0.25 SOL` alert + unaudited beta notices.

---

## 7. Stage B — Live Gate 3 Evidence (2026-12-06)

### 7.1 Live Connectivity Smoke (`$0`)
- Authenticated Pyth Hermes v2: SOL/USD **$56.0488**, BTC/USD **$42,851.78** (valid parsed feeds, integer `expo=-8`); key-free proof URLs; sentinel redaction proven.
- Engine `/health`: `phase:3`, `genesisVerified:true`, `discordReady:true`, `pythResolverEnabled:true`, `liveTradingEnabled:false`, `devSafetyCaps:true`; Discord identity `wagenn_bot#3486`; guild commands `[join, portfolio, resolve, wager, wallet]`; clean SIGTERM; log secret scan **CLEAN**.

### 7.2 First Live Canary (functional chain proven; 2 acceptance failures)
| Item | Evidence |
|---|---|
| Market creation | `WGN-5J88` / `59bXQFZWagBZkczFnHfCX1VwuJiSxKhevEyKPGT3CZiq`, tx `22jttPRu1h6r2Cju2nVos8UoCUTwf8bXf2EigAffPxQXbpggVo2E16R1NZCchuqq1QKnZkPYCaoZZSrGTCPjsbi1`, rent `33,995,320` lamports |
| Wager | `BUY_YES` $1.00, tx `52JDoAcH51fktnG7nyCUMUg4uK5LAcUoerrRCdb6Hri4M4N1zixgC3AnNrMhhcZGBdzbpm8Vp1kEmN68QNiFr2E9`, fee ledger conserved (4 buckets = 10,000), 0 pending |
| Pyth auto-resolution | Engine loop resolved `NO`; Pyth at expiry `publish_time=1796513400`, price `5,598,018,558` (`$55.9802`) < strike `$56.00`; on-chain `winningSide=2` (NO); tx `36GQ1VuDeJRFiNKRFQHZfK7SWefoqXqoxp4NvSmHhoFvk3ADxEnheJNA1ZmbL2VeW78gFcXBhYxT3u6TZDn43UW7`; key-free Solscan proof; DB `RESOLVED` |
| **D1 (FAIL)** | Natural state was IDLE; wager moved 468 bps (<500); no `last_activity_at` refresh existed → no ≤5s reprice. Forced-HOT measurement was TG −12 ms / Discord +404 ms. |
| **D2 (FAIL)** | Discord embed after resolution showed no `RESOLVED`/winner and still said "Place your wagers" — `statusBadge()` dead code. |

### 7.3 Remediation (build-worker) & Independent Verification (test-worker)
- `D1`: `markSyndicationsDirty` (store + inline fallback) and both pmamm trade-persistence transactions set `last_activity_at = now` for **all** syndications of the market.
- `D2`: `statusBadge()` rendered in Telegram + Discord bodies (`✅ RESOLVED · Winner: YES|NO`); terminal statuses suppress the wager prompt and YES/NO buttons; Portfolio/Refresh retained.
- `D3`: `MARKET_CREATION_MAX_SOL_LAMPORTS = 40_000_000n` (measured 33,995,320 + margin), opt-in for `initializeMarket`; wager/seed guards unchanged.
- Regression tests: `tests/phase3.remediation.test.ts` **14 tests / 77 expects**; full suite **514 pass / 0 fail / 2,339 expects / 14 files**; verifier **18/18 PASS**; schema/`package.json` unchanged; blast-radius & secret scans clean.

### 7.4 Live Re-Check (PASS)
| Check | Evidence |
|---|---|
| Funding | `$1.00 USDC` relayer→user3f73 tx `4VTpJ1tmGxAqieWsytDVuVKLWrjAyLooUKgZTTNZ22x4y7A2gevpU1EH3aSEKnu7iA5HaDCEzQyaE1Uts4976dTk` (relayer 3.466414→2.466414; user 0.050489→1.050489) |
| Resolved-card render | Only `is_dirty=true` set (no activity touch); running broadcaster re-rendered: Discord embed `1578914302662807553` contains `✅ RESOLVED · Winner: NO`, no "Place your wagers", no YES/NO bet buttons, single embed `content=""`; latencies **TG 1284 ms / Discord 2047 ms**; no engine errors |
| Natural ≤5s sync | Pre-wager activity naturally stale (TG 21.2 min / Discord 14.4 min); wager tx `3PiTaaY7CJEJbS3ViKXgPRGHDZyE4H4oHqnQ44JxnyfUXYZ5mtvVqiyqzuRUQ2YtVHWxPR3H9nBqZnanJWgEa8kt` ($1.00 `BUY_YES`, fill 7488 bps); system refreshed `last_activity_at` + `is_dirty`; **TG 66 ms / Discord 552 ms** (both ≤5000 ms, no manual forcing); odds match `last_rendered_bps=7541`; single card; fee ledger conserved; 0 pending |
| Security | Secret/PII scan `anySecretLeak=false`, `apiKeyLeak=false`; proof URL key-free; SIGTERM; port free; `.env` untouched |

**Total project consumed spend ≈ `$3.91`** (market rent `$1.91` + two `$1.00` wagers + ~65k lamports fees), within the authorized `$5.00` cap. **Gate 3 Stage B Verdict: `PASS` (bounded).**

---

## 8. Phase 3.5 — Unified TG ↔ Discord UX, Hybrid Stake Ticket & Command Parity (2026-12-06) — `PASS` at `$0`

### 8.1 Scope & Locked Surfaces
- **8-command parity on BOTH:** `/wager <code> <yes|no> <amount> [usdc|sol]` (all users), `/create` (operator; renamed from `/wager`), `/join`, `/wallet`, `/portfolio`, `/cap`, `/resolve`, `/help`. `/withdraw` removed; `/claim`/`/export` retired (export lives inside `/wallet`); `/start setup_<code>` parsed (TG-only).
- **Hybrid cards:** public 2×2 `[🟢 YES][🔴 NO] / [📊 Portfolio][🔄 Refresh]` (+ `[🔗 Co-Host]` only when the chat is not already CO_HOST); stake amounts moved into ephemeral tickets. Terminal cards keep Portfolio/Refresh and hide wager prompt + YES/NO.
- **Ephemeral tickets:** TG `o:` trigger → stake picker → in-place `editEphemeralMessageText` quote (delete+resend fallback), `✏️ Custom` copy-text `/wager CODE yes 25` template + Back/Cancel. Discord `StringSelectMenu` presets → `interaction.update` quote; `✏️ Custom` → immediate `showModal()` (before any defer) → `isFromMessage()` update.
- **Stake ladder:** production `$10/$25/$50/$100` USDC (`≤25%` pool, `$10` floor); SOL production presets computed in-bot from live `getSolUsdE6` (USD-equivalents); dev `DEV_SAFETY_CAPS=true` keeps `$1–$2` canary bounds.
- **Resolved proof:** `Proof: <resolutionProofUrl>` rendered on both platforms via `MarketCardModel.resolutionProofUrl`; broadcaster edits retain it through an `index.ts` in-memory cache (boot-hydrated + resolve/Pyth hooks) — **`src/workers/cardBroadcaster.ts` unchanged**.
- **Defects:** D1–D11, D13, D15–D17 closed (public Discord `/join` card + real message id, enriched model, non-downgrading join tier, wired Co-Host deposits/refresh, correct asset conversion, default asset, confirm receipts/precheck, revalidation, 2-step delete, export warning, `/cap`, `Tx:` proof formatting, decimal joins, deep-link setup).

### 8.2 Files Changed
- **Modified:** `src/config.ts`, `src/core/canonical.ts`, `src/bots/cardRenderer.ts`, `src/bots/telegram.ts`, `src/bots/discord.ts`, `src/index.ts`, `scripts/verify-phase3.ts`, `tests/phase2.card.test.ts`, `tests/phase2.telegram.test.ts`, `tests/phase3.discord.test.ts`.
- **Created:** `src/bots/assetConvert.ts`, `tests/phase3_5.regression.test.ts`.
- **Protected/Untouched:** `src/db/schema.ts`, `package.json`, `src/workers/cardBroadcaster.ts` (zero drift), `.env`; `docs/wagenn_blueprint.md` preserved as the user-authored v2.3 Phase 6 change.

### 8.3 Verification (final tree, `$0`)
| Command | Result |
|---|---|
| `bun run typecheck` | exit `0` |
| `bun test` | **529 pass / 0 fail**, 2,434 expects, 15 files (includes 14 new Phase 3.5 regressions + updated Phase 2/3 contracts) |
| `verify-phase3.ts --stage-a` | **22 PASS / 0 FAIL / 0 SKIP** (4 new Phase 3.5 checks: ticket codec, public ticket triggers, proof line, 8-command parity) |
| Protected-file drift | `schema.ts` / `package.json` / `cardBroadcaster.ts` → exit `0` |
| Blast-radius & secret scans | 0 hits; `.env` ignored/untracked |

### 8.4 Residual Notes
- **Coverage tier:** behavioral tests exist for D1, D6, D8/D9, D11, D13, D16 and the hybrid card/ticket surface; **D2, D3, D4/D5, D7, D10, D15, D17** are covered by static/source assertions (not full end-to-end). Live Discord modal/select/`channel.send` and TG ephemeral-edit API behavior remain **unverified at `$0`** — Phase 4 live smoke should exercise them.
- **Proof cache** is single-process in-memory (multi-instance deployments need a shared store).
- **Interpretation notes:** Co-Host button keeps the existing "show only when not already CO_HOST" semantics; terminal cards keep `[🔄 Refresh]` alongside `[📊 Portfolio]`.
- **Next:** Phase 4 — Railway Hobby deploy (App Sleeping OFF), `DEV_SAFETY_CAPS=false` launch flip, live mainnet traction; no git push yet.

### 8.5 Discord Visual Uniformity Polish (2026-12-06) — `PASS` at `$0`
- **Discord-only `buildDiscordCardButtons`:** Row 1 `🟢 Buy YES` / `🔴 Buy NO` with non-collapsing en-space (`\u2002`) padding; Row 2 `📊 Portfolio` / `🔄 Refresh` (padded); Row 3 `🔗 Co-Host` only when not already co-hosted; terminal suppression unchanged; **Telegram labels remain byte-identical** (`🟢 YES`/`🔴 NO`).
- **`/wallet` full-width `StringSelectMenu` (`d:wallet:menu`):** all four options visible — `🆕 Generate Wallet`, `🔑 Import Private Key` (immediate `showModal()` before any defer/DB), `📤 Export Private Key` (2-step warning → 30s `||KEY||`), `🗑️ Delete Wallet` (2-step balances + 60s nonce); wallet address + Deposit copy retained; both no-wallet and wallet states render the menu.
- **Platform limitation (honest):** discord.js 14.28.1 `StringSelectMenuOptionBuilder` has no per-option `disabled`; state-invalid options remain visible with explanatory descriptions and handler-level guards (no-wallet export/delete rejected; duplicate generate rejected). Not a security bypass.
- **Verification:** `bun run typecheck` exit `0`; `bun test` **544 pass / 0 fail** (2,491 expects, 15 files); `verify-phase3.ts --stage-a` **22/22 PASS**; zero drift on `src/db/schema.ts`, `package.json`, `src/workers/cardBroadcaster.ts`; secret/blast-radius scans clean; `.env` untouched; blueprint preserved.

### 8.6 Terminal-Card Hygiene + `$0` Live Gateway Smoke (2026-12-06) — `PASS`
- **Terminal hygiene (`b6c5e78`):** `[🔗 Co-Host]` is now omitted on `LOCKED`/`RESOLVED`/`REFUNDED` in both `buildCardButtons` and `buildDiscordCardButtons`; stale `c:<CODE>` callbacks load the market and fail closed with an ephemeral "This market is closed; Co-Host is unavailable." on both platforms (no public-card edits). Boot-time `registerDiscordCommands` wiring added in `src/index.ts` (guild-scoped PUT replaces obsolete commands; secret-safe warning on failure).
- **`$0` spend audit (code-level):** every on-chain path is **FAIL-CLOSED / NO BROADCAST** with all live flags false — wager executor gate (`src/index.ts:255`), `sendGuardedTransaction` simulation-only short-circuit (`manager.ts:2597`), `/create` + `/resolve` `AUTHORITY_OPS_ENABLED` gates, `/join cohost` `depositLiquidity` fail, Pyth resolver not started, pending-recovery skipped, withdrawal inert (no call sites). Under the `DEV_SAFETY_CAPS=false` preview, the `$10–$100` ladder renders/taps but every execution path fails closed or dry-runs — **no possible sign/broadcast**.
- **Bounded live gateway smoke (flags false):** `/health` = `phase:3`, `genesisVerified:true`, `discordReady:true`, `pythResolverEnabled:false`, `liveTradingEnabled:false`, `authorityOpsEnabled:false`, `devSafetyCaps:true`, `wsConnected:true`. Discord guild commands exactly **8** (`cap, create, help, join, portfolio, resolve, wager, wallet`) + global **0** (no `withdraw`/`claim`/`export`). Telegram `getMyCommands` exactly **8** with `is_ephemeral` on `wager/wallet/portfolio/cap/help`. Boot log secret/PII scan **CLEAN**; SIGTERM released port 3456; `.env` untouched; tree clean apart from the pre-existing blueprint `M`.
- **Manual `$0` tmux session:**
  `cd /home/xion/wagenn && LIVE_TRADING_ENABLED=false AUTHORITY_OPS_ENABLED=false PYTH_RESOLVER_ENABLED=false bun run src/index.ts`
- **Optional `$0` production-ladder preview (safe per audit):**
  `cd /home/xion/wagenn && DEV_SAFETY_CAPS=false LIVE_TRADING_ENABLED=false AUTHORITY_OPS_ENABLED=false PYTH_RESOLVER_ENABLED=false bun run src/index.ts`
  (`.env` supplies bot tokens/mode; Ctrl-C exits cleanly.)
- **Residuals:** boot-registration provenance inferred (live set exact, no pre/post command-ID diff); preview guarantee is code/unit-tier; live user interactions (button taps/commands) not exercised; `executeWithdrawal` dep is inert but must inherit the live gate if wired later.

### 8.7 Live-Testing UI/UX Fix Pass (2026-12-06) — `PASS` at `$0`
- **Telegram:** 3-row stake picker (≤2 active-asset presets / full-width `⇄ Switch to USDC|SOL` / `✏️ Custom` + `❌ Cancel`), per-ticket asset state + in-place toggle, and a working nonce-free cancel on both picker and custom screen (same-user check → delete ephemeral → single "Cancelled"; x-branch double-ack removed).
- **Discord:** stake-picker `d:ticket:cancel` now handled; both stake-picker and quote cancellation release state and collapse in place (`❌ Wager cancelled.`, empty embeds/components) — eliminates the "This message has been deleted" tombstone.
- **Telegram header:** `⚡ <code>CODE</code>` first line; Discord embed body unchanged.
- **Verification:** `bun run typecheck` exit `0`; `bun test` **565 pass / 0 fail** (2,620 expects, 15 files); `verify-phase3 --stage-a` **22/22**; zero drift; scans clean.
- **Residuals:** unit/fake-tier only; live `editEphemeralMessageText` and foreign-`receiver_user` guard not live-verified; `d:ticket:cancel` is stateless by design.
