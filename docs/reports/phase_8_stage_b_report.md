# Phase 8 Stage B — Jupiter Prediction Market Integration: Implementation Report

**Project:** Wagenn (`/home/xion/wagenn`)
**Date:** 2026-12-07
**Phase:** 8
**Stage:** B — approved implementation + focused verification
**Baseline:** `main` at `e1e6f99` (Phase 7 committed)
**Specification:** `docs/reports/phase_8_stage_a_report.md`
**Author:** build-worker (subagent)

## 1. Scope & Gate Status

**Objective implemented:** Gate Jupiter Prediction (`https://api.jup.ag/prediction/v1`)
behind `JUP_PREDICT_ENABLED` so users can discover, quote, buy, sell, and claim
global Polymarket/Kalshi markets inside Telegram and Discord, reusing existing
Solana USDC DM wallets and `JUPITER_API_KEY`, with user-paid SOL fees,
`DEV_SAFETY_CAPS` / `max_tx_usdc_e6` enforced, zero schema changes, and zero new
dependencies.

**Gate status: PASS (bounded to Stage B).**
Implementation and the three required focused test files are complete and green;
`bun run typecheck` is clean; prohibited files are byte-identical to `HEAD`.
Independent full-suite verification, live read-only provider probes, and final
acceptance remain **Stage C (pending)**. This report does not claim overall task
acceptance.

**Constraints honored:**
- No modifications to `src/db/schema.ts`, `package.json`, `bun.lock`,
  `src/core/pmamm.ts`, `src/workers/pythResolver.ts`, `src/workers/cardBroadcaster.ts`.
- No new dependencies; only existing `@solana/web3.js`, `bs58`, `drizzle`,
  `grammy`, `discord.js`, `bun:test`.
- No mainnet broadcast, no `bun run e2e:canary`, no live order/position POST/DELETE,
  no bot start, no Railway change, no `git push`, no commit.
- No `.env` read/print; tests use literal, non-secret environment strings.
- No Relayer/`sendGuardedTransaction`/`RELAYER_PRIVATE_KEY`/
  `FEE_ROUTER_PRIVATE_KEY` in the prediction signing path.

## 2. Task Breakdown & Exact Files Changed

### Modified (tracked)
| File | Change |
|---|---|
| `src/config.ts` | Added `JUP_PREDICT_ENABLED` (default `false`), `JUPITER_PREDICT_BASE_URL` (https-validated, default `https://api.jup.ag/prediction/v1`), `jupPredictEnabled` / `jupiterPredictBaseUrl` config fields, and a `superRefine` requiring `JUPITER_API_KEY` + `WAGENN_MASTER_KEK_HEX` when enabled (path-only errors). `DEV_SAFETY_CAPS` unchanged. |
| `.env.example` | Documented the two new variables and the `LIVE_TRADING_ENABLED`/Kalshi caveats. |
| `src/bots/telegram.ts` | `/predict` (trending/search), `/help` + `setMyCommands` flag gating, `j:` callback interception before `decodeCallbackData`, ephemeral quote/confirm/cancel/delete, `/portfolio` append-only Prediction block (4s timeout, failure isolation). |
| `src/bots/discord.ts` | `buildDiscordSlashCommands({ includePredict })` (9 default / 10 with predict), `registerDiscordCommands({ includePredict })`, `/predict` handler, `j:` button routing, ephemeral quote + `deleteReply()` on confirm/cancel, `/portfolio` append-only block with failure isolation. |
| `src/index.ts` | Constructs one `createJupPredictService` (flag-gated), injects it into both bots, passes `includePredict` to Discord registration, adds `jupPredictEnabled` to the health snapshot, one secret-free boot log line. |
| `src/web/server.ts` | Added optional `jupPredictEnabled` to `HealthSnapshot` and the default health payload. |

### New source
| File | Purpose |
|---|---|
| `src/core/jupPredict.ts` | Native-fetch adapter: micro-USD `bigint` parsing, typed errors, discovery, market/event detail (15s cache), buy guards, order build, `/execute` vs RPC signing/submission with payer isolation, order status, positions, close, claim, injected `JupPredictBotPort` service. |
| `src/bots/predictTokens.ts` | `j:<8-char>` token store: per-platform/user/action binding, per-action TTL, single-use `consume`, `peek`, capacity eviction, strict parse/encode. |
| `src/bots/predictUi.ts` | Pure Telegram-HTML / Discord-markdown renderers: event list, market list, market card, ticket, portfolio block. Reuses `formatUsdc`/`formatCompactUsd`/`formatEndsCountdown`. |

### New tests
| File | Coverage |
|---|---|
| `tests/jupPredict.test.ts` | 43 tests — config gating, `parseMicroUsd`, discovery/limits, market detail, guards ($5/min/cap/DEV_SAFETY_CAPS/Kalshi/live), exact `/orders` body, `NO_TRANSACTION`, `/execute` vs RPC, payer/signer/stale/simulation rejection, order status, positions, DELETE close, POST claim, HTTP 401/403/429/400/5xx/bad-JSON/timeout, API-key redaction, cache. |
| `tests/jupPredict.tokens.test.ts` | 11 tests — 8-char token, `j:` = 10 bytes ≤64, Discord ≤100, TTLs, binding, single-use, malformed parse, eviction/sweep. |
| `tests/jupPredict.bots.test.ts` | 16 tests — Telegram flag off/on, command registration/help, trending→event→market→ticket→confirm exactly-once, cancel delete, Kalshi hides buys, portfolio failure isolation (byte-identical) and claim/sell conditions; Discord 9/10 commands, disabled path, `j:` flow, `deleteReply`, customId length, portfolio isolation; static audits. |

Diff stat: **6 tracked files changed, +1469 / −10**; plus 3 new source files and 3 new test files (untracked). Pre-existing untracked `docs/reports/*.md` preserved unchanged.

## 3. Grounded Findings / Decisions / Closed Defects

### D1 — dev-cap vs $5 minimum (CLOSED, honored)
- `assertBuyGuards` enforces, in order: market open → non-Kalshi → `LIVE_TRADING_ENABLED`
  → `$5` minimum → per-user `max_tx_usdc_e6` → `DEV_SAFETY_CAPS.MAX_WAGER_USDC_E6`.
- No prediction-specific cap exemption exists. Under `DEV_SAFETY_CAPS=true` the
  $5 minimum exceeds the $2 dev wager cap and the guard returns a clear
  `CAP_EXCEEDED` error that names `DEV_SAFETY_CAPS`; discovery/quote still work.
- Evidence: `DEV_SAFETY_CAPS blocks the $5 minimum (never bypassed)` asserts
  `code = CAP_EXCEEDED`, message contains `DEV_SAFETY_CAPS`, and **zero** network
  calls were made.

### D2 — flag layering (CLOSED, honored)
- `JUP_PREDICT_ENABLED` gates UI/commands/discovery.
- Buy signing requires `LIVE_TRADING_ENABLED` (`assertBuyGuards`), and — as a
  defense-in-depth boundary — `signAndSubmitJupTx` refuses to sign/submit while
  `LIVE_TRADING_ENABLED=false`. This extends D2 to **sell and claim** submission,
  which the spec explicitly requires.
- Evidence: `requires LIVE_TRADING_ENABLED` (buy guard) and
  `refuses to sign while LIVE_TRADING_ENABLED=false` (`LIVE_TRADING_DISABLED`).

### D3 — Kalshi buys (CLOSED for the in-scope mitigation; external limitation remains)
- Discovery/quote works for Kalshi (`provider=kalshi`).
- Buy buttons are not rendered for Kalshi; the card states
  “Buys unavailable via Jupiter (kalshi_buys_disabled)”.
- `400 kalshi_buys_disabled` maps to `JupPredictError.code = KALSHI_BUYS_DISABLED`.
- Kalshi sell/claim stays conservative/disabled: no callbacks are issued for
  Kalshi positions and handlers reject a Kalshi sell/claim.
- Evidence: `rejects Kalshi buys before any network call`,
  `400 kalshi_buys_disabled → KALSHI_BUYS_DISABLED`, `Kalshi market hides buy buttons`,
  and the portfolio test (only 2 `j:` buttons for 3 positions, none for Kalshi).
- Residual: final acceptance may remain `PARTIAL` for the literal “buy Kalshi”
  wording because Jupiter does not allow it.

### Payer / key isolation (CLOSED)
- `signAndSubmitJupTx` proves `message.staticAccountKeys[0]` is the user’s DM
  wallet, requires exactly one required signer, and requires
  `build.requiredSigners ⊆ [ownerPubkey]`; otherwise `PAYER_MISMATCH` /
  `UNSIGNED_EXTERNAL_SIGNER`.
- Signing uses `withUserWalletKeypair` (AES-256-GCM + buffer scrub); no relayer.
- Fail-closed simulation, block-height staleness check, ≤1232-byte check, and
  `assertValidTransactionSignatures`.
- `/execute` is used only when `execution.context` exists; a failed `/execute`
  never falls back to RPC with the same bytes.
- Evidence: six `signAndSubmitJupTx` tests (RPC, execute, execute-failure,
  payer-mismatch, external-signer, stale, simulation-failure, missing txMeta) plus
  the static audit that the adapter never calls `sendGuardedTransaction` /
  `loadRelayerKeypair` and never mentions relayer private-key identifiers.

### Deviations / interpretations (all within spec intent; reported per instruction)
1. **Shared `assertBuyGuards` helper.** Extracted the buy guards into one exported
   function used by both `buildBuyOrder` and the bots, so client and UI can never
   diverge. Behavior matches the spec’s guard list and order.
2. **`LIVE_TRADING_ENABLED` enforced at `signAndSubmitJupTx`.** Adds the required
   master switch to sell/claim submission as well as buys.
3. **`renderMarketList` + `page` action.** The spec requires an event list and a
   market card; a small market-list renderer and navigation token are required to
   traverse event → market without raw IDs in callbacks.
4. **Discord has no free-text handler.** “Flag off: text handler returns disabled”
   is implemented as: `/predict` is not registered, `handlePredictCommand`
   replies disabled if a stale interaction arrives, and `/help` omits `/predict`.
5. **Portfolio fetch.** Implemented as `deps.prediction.getPositions(walletPubkey)`
   with a 4 s timeout in both bots; any error/timeout appends nothing.
6. **Model/type naming.** Domain types (`JupPredictMarket`, `JupPredictEvent`, …)
   are repo-conventional names; provider behavior and fields are unchanged.
7. **Claim `execution` forced to `null`** even if the provider echoes one, matching
   the Stage A contract that claims use the RPC path.

## 4. Exact Verification Commands & Observed Outputs

All commands run from `/home/xion/wagenn` on 2026-12-07.

| Command | Observed output |
|---|---|
| `bun run typecheck` | `$ tsc --noEmit` then no diagnostics (exit 0). |
| `bun test tests/jupPredict.test.ts` | `43 pass`, `0 fail`, 111 `expect()` calls, 1 file. |
| `bun test tests/jupPredict.tokens.test.ts` | `11 pass`, `0 fail`, 38 `expect()` calls, 1 file. |
| `bun test tests/jupPredict.bots.test.ts` | `16 pass`, `0 fail`, 57 `expect()` calls, 1 file. |
| `bun test tests/jupPredict.test.ts tests/jupPredict.tokens.test.ts tests/jupPredict.bots.test.ts` | `70 pass`, `0 fail`, 206 `expect()` calls, 3 files. |
| `bun test tests/phase2.telegram.test.ts tests/phase3.discord.test.ts tests/phase2.web.test.ts` | `149 pass`, `0 fail`, 670 `expect()` calls, 3 files. |
| `bun test tests/pythFeeds.test.ts tests/pythCreateSpec.test.ts tests/pythCreatePersist.test.ts tests/phase3.pyth.test.ts` | `78 pass`, `0 fail`, 328 `expect()` calls, 4 files (Phase 7 preserved). |
| `bun test tests/phase1.core.test.ts tests/phase2.card.test.ts tests/phase3_5.regression.test.ts tests/phase4.launch.test.ts tests/phase4.t2.metrics.e2e.test.ts` | `158 pass`, `0 fail`, 1028 `expect()` calls, 5 files. |
| `git diff --name-only HEAD -- src/db/schema.ts package.json bun.lock src/core/pmamm.ts src/workers/pythResolver.ts src/workers/cardBroadcaster.ts` | empty (untouched). |
| `git diff --name-only HEAD -- src/core/pythFeeds.ts src/core/pythCreateSpec.ts tests/pythFeeds.test.ts tests/pythCreateSpec.test.ts tests/pythCreatePersist.test.ts` | empty (Phase 7 preserved). |
| `git status --porcelain=v1` | Only the 6 intended modified files, 3 new source files, 3 new tests, and the pre-existing untracked `docs/reports/*.md`. |

**NOT run (prohibited / out of scope):** full `bun test` as final verification
(test-worker owns it), installs, `bun run e2e:canary`, any live POST/DELETE,
any bot start, any broadcast, any Railway change, `git commit`, `git push`.

## 5. Sub-Agent Skill Execution Audit

| Skill | Loading mechanism | Result |
|---|---|---|
| `rabbit_hole_protocol` | OpenCode `skill` tool, exact ID | **SUCCESS** — loaded and applied. |
| `vertical_slice_builder` | `skill` tool, exact ID | **SUCCESS**. |
| `provider_integration_builder` | `skill` tool, exact ID | **SUCCESS**. |
| `secure_implementation_engineer` | `skill` tool, exact ID | **SUCCESS**. |
| `concurrency_state_engineer` | `skill` tool, exact ID | **SUCCESS**. |
| `unit_test_engineer` | `skill` tool denied twice (permission); retried exact ID, then read canonical disk file `/home/xion/opencode/skillset/engineer/skills/tests/unit_test_engineer.md` | **SUCCESS via fallback — `SKILL_DRIFT`**. |

**Loaded via `skill` tool:** `rabbit_hole_protocol`, `vertical_slice_builder`,
`provider_integration_builder`, `secure_implementation_engineer`,
`concurrency_state_engineer`.
**Read from canonical disk after tool denial:** `unit_test_engineer` (`SKILL_DRIFT`).
**Missing/skipped:** none silently.

## 6. Residual Notes / Next Gate Prerequisites (for test-worker / Stage C)

1. **Full suite:** run `bun test` (all files) and confirm no cross-suite regression.
2. **D1 under default caps:** with `DEV_SAFETY_CAPS=true` (default), confirm a
   `/predict` buy returns the clear `DEV_SAFETY_CAPS` guard error while
   discovery/quote still work. No exemption was added.
3. **D2:** confirm buy/sell/claim cannot sign or submit with
   `LIVE_TRADING_ENABLED=false` (covered by unit tests; re-check integration wiring).
4. **D3:** Kalshi discovery/quote is functional; Kalshi buy is surfaced as
   unavailable. Keep the “buy Kalshi” acceptance item `PARTIAL` unless Jupiter
   enables it.
5. **Live read-only probes (only if authorized):** GET `/trading-status`,
   `/events?filter=trending&includeMarkets=true`, `/events/search`, and Kalshi
   events. No POST/DELETE/order/position mutations are authorized.
6. **Callback safety:** Telegram `j:` payloads are 10 bytes (≤64); Discord custom
   IDs 10 chars (≤100). Both proven in `tests/jupPredict.tokens.test.ts` and the
   bot/Discord custom-ID length assertions.
7. **Secrets:** lint/verify no API key appears in logs or errors; the adapter
   redacts the configured key from provider error bodies as defense in depth.
8. **Memory:** `docs/wagenn_build_memory.md` intentionally not updated yet; append
   after independent verification.

**Stage B build verdict: READY_FOR_STAGE_C** (independent verification pending).

---

## Revision 2 — Stage C F1 fix

**Trigger:** `docs/reports/phase_8_stage_c_report.md` (Stage C `PARTIAL`), Finding F1 (MEDIUM): live Jupiter event objects carry the human title under `metadata.title` with no top-level `title`/`question`/`name`, so `mapEvent` fell back to `eventId` and `/predict` lists + the event→market heading rendered opaque IDs. Offline fixtures injected a top-level `title`, masking the defect.

### Fix (exact location)
`src/core/jupPredict.ts` — `mapEvent` (~line 252):

```ts
// Live Jupiter events carry the human title under `metadata.title` with no
// top-level `title`/`question`/`name`. Prefer metadata, then any legacy
// top-level field, and only fall back to the id when no title exists at all.
const metadata = asRecord(raw.metadata);
const title =
  stringField(metadata, ["title", "question", "name"]) ??
  stringField(raw, ["title", "question", "name"]) ??
  eventId;
```

This flows through `getTrendingEvents`, `searchEvents`, and `getEvent` because all three map provider events via `mapEvent`. No money/safety/caps/payer/callback behavior changed.

### Owned file (working tree, untracked)
- `src/core/jupPredict.ts` — the `mapEvent` title-resolution change above.
- `src/bots/predictTokens.ts`, `src/bots/predictUi.ts` — unchanged by this fix.

### Fixtures / tests updated
- `tests/jupPredict.test.ts` — `eventBody()` now mirrors the live shape (`metadata: { title, slug, eventId }`, no top-level `title`). Added assertions that trending/search map to the human title (never the event id) and that `getEvent` returns the metadata title. Added 4 regression tests:
  - metadata title preferred over a legacy top-level title;
  - live-shape event maps to the human title, not `eventId`;
  - top-level `title` still works defensively when metadata is absent;
  - `eventId` fallback only when no title exists anywhere.
- `tests/jupPredict.bots.test.ts` — the Telegram `/predict` list and event→market heading now assert the human title is rendered and `POLY-89502` is absent.
- Test counts moved from 70 → **74** focused tests (adapter 43 → 47; tokens 11; bots 16).

### Verification (current tree)
| Command | Observed |
|---|---|
| `bun run typecheck` | `$ tsc --noEmit`; no diagnostics; **exit 0**. |
| `bun test tests/jupPredict.test.ts` | **47 pass / 0 fail** / 121 expect / 1 file. |
| `bun test tests/jupPredict.tokens.test.ts` | **11 pass / 0 fail** / 38 expect / 1 file. |
| `bun test tests/jupPredict.bots.test.ts` | **16 pass / 0 fail** / 61 expect / 1 file. |
| Combined three files | **74 pass / 0 fail** / 220 expect / 3 files. |

### Live read-only smoke (authorized GETs only; key present, never printed)
Actual `createJupPredictClient` with a recording wrapper that captured status/rate-limit headers only; `x-api-key` never logged. Script at `/tmp/opencode/f1_live_smoke.ts` (not in repo). `API_KEY_PRESENT: true`.

- `GET /prediction/v1/events` → **200** (ratelimit-remaining 99)
- `GET /prediction/v1/events/search` → **200** (98)
- `GET /prediction/v1/events/POLY-89502` → **200** (97)
- `GET /prediction/v1/markets/POLY-1339768` → **200** (96)

Trending (mapped titles now human-readable):
1. `POLY-89502` — **"What price will Bitcoin hit in 2026?"** — market `POLY-1339768`, `polymarket`, open, YES 41.3¢ / NO 59.1¢, 46 markets.
2. `POLY-89519` — **"What price will Ethereum hit in 2026?"** — market `POLY-701553`, open, YES 16.9¢ / NO 83.2¢, 30 markets.
3. `POLY-1484732` — **"Bitcoin price on December 7?"** — market `POLY-7477732`, open, YES 89.8¢ / NO 11.4¢, 11 markets.

Search `query=bitcoin` (mapped titles):
1. `POLY-1516650` — **"Bitcoin Up or Down - December 7, 6:30AM-6:35AM ET"** — market `POLY-7631107-0`, YES 1.0¢ / NO 0.0¢.
2. `POLY-1516657` — **"Bitcoin Up or Down - December 7, 6:30AM-6:45AM ET"** — market `POLY-7631114-0`, YES 24.0¢ / NO 0.0¢.
3. `POLY-36173` — **"When will Bitcoin hit $150k?"** — market `POLY-3747578`, YES 17.0¢ / NO 85.0¢.

`GET EVENT POLY-89502` heading title = **"What price will Bitcoin hit in 2026?"**; `GET MARKET POLY-1339768` = `↓ 40,000`, open, YES 41.3¢ / NO 59.1¢.

Only GETs were issued; no POST/DELETE/order/position/execute, no bot start, no broadcast, no deploy, no push.

### Repository status
- `git status --porcelain`: same 6 modified tracked files, 3 new source + 3 new test files, and pre-existing/Stage reports (all preserved).
- Prohibited paths (`src/db/schema.ts`, `package.json`, `bun.lock`, `src/core/pmamm.ts`, `src/workers/pythResolver.ts`, `src/workers/cardBroadcaster.ts`): **empty diff** (untouched).
- Phase 7 sources/tests: **empty diff** (preserved).
- Stage C report: **not modified**.

### Skill telemetry (this turn)
- `skill` tool SUCCESS: `rabbit_hole_protocol`, `provider_integration_builder`.
- `unit_test_engineer`: permission-denied twice via `skill` tool → read canonical `/home/xion/opencode/skillset/engineer/skills/tests/unit_test_engineer.md` → **SKILL_DRIFT** (applied).
- Missing/skipped: none silently.

### Flags (this turn)
- `PYTH_RESOLVER_TOUCHED`: NO
- `SCHEMA_TOUCHED`: NO
- `PACKAGE_JSON_TOUCHED`: NO
- `PMMAM_TOUCHED`: NO
- `CARD_BROADCASTER_TOUCHED`: NO
- `MAINNET_BROADCAST`: NO
- `BOTS_STARTED`: NO
- `RAILWAY_TOUCHED`: NO
- `GIT_PUSH`: NO

**F1 disposition: CLOSED** (root cause fixed, regression tests added, live smoke confirms human titles). **FIX_CYCLE_1: READY_FOR_STAGE_C_RERUN.**

