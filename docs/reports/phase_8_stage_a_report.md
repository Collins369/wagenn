# Phase 8 Stage A — Jupiter Prediction Market Integration: Architecture & Spec

**Project:** Wagenn (`/home/xion/wagenn`)
**Date:** 2026-12-07
**Phase:** 8
**Stage:** A — read-only investigation and implementation specification
**Author of record:** Flash-Orchestrator, synthesized from `arch-worker` evidence (arch-worker did not write this file)
**Canonical sources:** `docs/wagenn_blueprint.md`, `docs/TASK.md`, `docs/wagenn_build_memory.md`

## 1. Scope & Gate Status

**Objective:** Gate Jupiter Prediction (`https://api.jup.ag/prediction/v1`) behind `JUP_PREDICT_ENABLED` so Wagenn users can discover, quote, buy, sell, and claim existing global Polymarket/Kalshi markets inside Telegram and Discord, reusing existing Solana USDC DM wallets and `JUPITER_API_KEY`, with user-paid SOL fees, `DEV_SAFETY_CAPS`/`max_tx_usdc_e6` enforced, zero schema changes, and zero new dependencies.

**Constraints honored in Stage A:**
- Read-only investigation in `/home/xion/wagenn` only; no file edits, builds/tests, installs, bot starts, broadcasts, or Railway changes.
- Only authorized read-only GET probes to the Jupiter Prediction API; no POST/DELETE/order/position mutations.
- `JUPITER_API_KEY` was used only in-process for the authorized GETs; the value was never printed, echoed, or stored.
- Prohibited files untouched: `src/db/schema.ts`, `package.json`, `bun.lock`, `src/core/pmamm.ts`, `src/workers/pythResolver.ts`, `src/workers/cardBroadcaster.ts`.

**Baseline correction (PROVEN):** the brief described Phase 7 as uncommitted at `68e1833`. Actual repository state: **Phase 7 is committed as `e1e6f99`** (`feat: dynamic Pyth Hermes feed discovery and PRICE_PYTH /create persistence`); the working tree has **zero tracked modifications** and only seven pre-existing untracked `docs/reports/*.md` files. Phase 8 must layer on `e1e6f99` and preserve Phase 7 code/tests.

**Stage A gate status: PASS (bounded).**
The spec is evidence-backed and executable. Two disclosed constraints remain:
1. **SKILL_DRIFT:** `provider_integration_builder` was denied by the `skill` tool twice and was loaded from its canonical disk file after a direct retry. It was applied, but not via the `skill` tool.
2. **External capability gap (D3):** Jupiter’s docs state new **Kalshi buys** are rejected with `kalshi_buys_disabled`. Kalshi discovery/quote is in scope; Kalshi buy/sell/claim must be surfaced as a provider limitation, not silently attempted. Final acceptance may be `PARTIAL` for the “buy Kalshi” wording.

**Resolved decisions:**
- **D1 — dev-cap vs $5 minimum (resolved by explicit user instruction):** do **not** add a special cap that bypasses `DEV_SAFETY_CAPS`. Enforce both `max_tx_usdc_e6` and the existing dev cap. If `DEV_SAFETY_CAPS=true` would block the $5 Jupiter minimum, return a clear guard error; never bypass safety caps. Under default dev caps, `/predict` buys are intentionally blocked while discovery/quote still work.
- **D2 — flag layering (approved as a safety layer):** `JUP_PREDICT_ENABLED` gates the feature/UI. Buy/sell/claim additionally require `LIVE_TRADING_ENABLED` (the existing real-transaction master switch). This preserves the existing `$0` safety invariant.
- **D3 — Kalshi buys (external):** discovery/quote only; disable/hide buy actions for Kalshi and map `kalshi_buys_disabled` to a clear message. Kalshi sell/claim remains conservative/disabled until a verified provider path exists.

## 2. Task Breakdown & Exact Files Changed

**Files changed by Stage A: NONE.** Read-only investigation; probe artifacts were written only under `/tmp/opencode/`.

**Approved Stage B file set:**
- `src/config.ts` — add `JUP_PREDICT_ENABLED` (boolean, default `false`), optional `JUPITER_PREDICT_BASE_URL` (default `https://api.jup.ag/prediction/v1`), reuse `JUPITER_API_KEY`; no dev-cap bypass.
- `.env.example` — document the new flag/base URL.
- `src/core/jupPredict.ts` (new) — pure native `fetch` + existing `@solana/web3.js`/`bs58`; micro-USD bigint parsing; typed errors; discovery, order build, execute/RPC submission, positions, close, claim; 6 s timeout; no order auto-retries.
- `src/bots/predictTokens.ts` (new) — short `j:` callback token store with TTL, per-user/action binding, single-use consume; 8-char tokens.
- `src/bots/predictUi.ts` (new) — pure Prediction card/event/ticket/portfolio renderers; uses existing formatting conventions.
- `src/bots/telegram.ts` — `/predict`, `/help`, `setMyCommands`, `j:` callback routing, ephemeral quote/delete, `/portfolio` append-only block, flag-off disabled reply.
- `src/bots/discord.ts` — `/predict` slash command (flag-gated), `/help`, `j:` button routing, ephemeral quote/`deleteReply()`, `/portfolio` append-only block, flag-off disabled reply.
- `src/index.ts` — construct/inject the Prediction client/service; register Discord commands with `includePredict`; health snapshot flag.
- `tests/jupPredict.test.ts` (new) — adapter, parsing, status, caps, order bodies, execute/RPC, positions/close/claim, HTTP errors.
- `tests/jupPredict.tokens.test.ts` (new) — callback byte safety, TTL, per-user/action binding, single-use, eviction.
- `tests/jupPredict.bots.test.ts` (new) — Telegram/Discord command registration, flag-off behavior, callback routing, ephemeral delete, portfolio failure isolation, Phase 7 regressions.
- `docs/reports/phase_8_stage_b_report.md` and `phase_8_stage_c_report.md` — later stage audit reports.
- `docs/wagenn_build_memory.md` — append at final completion.

**Prohibited/untouched:** `src/db/schema.ts`, `package.json`, `bun.lock`, `src/core/pmamm.ts`, `src/workers/pythResolver.ts`, `src/workers/cardBroadcaster.ts`, `src/core/pythFeeds.ts`, `src/core/pythCreateSpec.ts`, `.env`, Railway.

## 3. Grounded Findings / Decisions / Closed Defects

### Live API evidence (authorized read-only GETs; key never printed)

**Trading status:** `GET /prediction/v1/trading-status` → HTTP 200, `{"trading_active":true}`. The endpoint answered keyless too. Rate-limit headers were present (`x-ratelimit-remaining`, `x-ratelimit-current`, `x-ratelimit-reset`).

**Trending:** `GET /events?filter=trending&includeMarkets=true` → HTTP 200, 425,024 bytes, top-level `{data,pagination}`, `pagination {start:0,end:10,hasNext:true}`. Example event:
- `eventId: "POLY-89502"`, title `"What price will Bitcoin hit in 2026?"`, category `crypto`, `isActive: true`.
- Nested market `marketId: "POLY-1339768"`, `provider: "polymarket"`, `status: "open"`, title `"↓ 40,000"`, `pricing.buyYesPriceUsd: 411000` → **41.1¢**, `buyNoPriceUsd: 594000` → **59.4¢**.
- All USD/volume fields are **micro-USD** (`411000 = $0.411`; volume strings likewise).

**Search:** `GET /events/search?query=bitcoin&limit=2` → HTTP 200, 10 events returned; **`limit` was ignored** by the provider, so the client must defensively slice. Example event `POLY-1516568` `"Bitcoin Up or Down - December 7, 6:00AM-6:15AM ET"`. Search results can have `markets: []` unless `includeMarkets=true`.

**Kalshi:** `GET /events?provider=kalshi&includeMarkets=true&limit=3` → HTTP 200. Example event `"When will OpenAI achieve AGI?"`, market `OAIAGI-29`, title `"Before 2030"`, `provider: "kalshi"`, `status: "open"`, `pricing.buyYesPriceUsd: 632000` → 63.2¢. **`outcomes` can be `null`** for Kalshi; renderers must derive YES/NO from market options/booleans. Observed Kalshi market IDs up to 30 chars; event IDs up to 25.

**Market detail:** `GET /markets/{marketId}` → HTTP 200 with `provider, marketId, status, result, marketResultPubkey, title, openTime, closeTime, pricing, outcomes, ... , eventId`. It does **not** include the event title; the UI must fetch/cache the event or carry the title from discovery.

**Error shapes observed:** 404 `market_not_found` for unknown market; 404 `order_history_not_found` for unknown order status; 400 `ownerPubkey or userPubkey is required` for positions without owner. No 401/403/429 was induced because no mutation was attempted.

### Official contract facts (docs-grounded, accessed 2026-12-07)

- `POST /orders`: requires `ownerPubkey`, `marketId` (buy) or `positionPubkey` (sell), `isYes`, `isBuy`, `depositAmount` in native mint units (`1_000_000 = $1`), `depositMint` (default USDC). Minimum order **$5 (`5_000_000`)**; smaller orders return 400 `Minimum order is $5`.
- `POST /orders` response: `transaction` (base64, nullable), `txMeta {blockhash, lastValidBlockHeight}`, `externalOrderId`, `requiredSigners[]`, `execution {endpoint, context}`, `executionModel`, `order {orderPubkey, positionPubkey, ...}`, and micro-USD order fields.
- `POST /execute`: `{signedTransaction, context}` → `{status: "Success"|"Failed", signature, error}`. Use when `execution.context` exists; if `status !== "Success"`, do not retry the same bytes over RPC.
- `GET /positions?ownerPubkey=`: `{data: Position[], pagination, summary}`. Position includes `pubkey`, `ownerPubkey`, `marketId`, `isYes`, `contractsMicro`, `totalCostUsd`, `valueUsd`, `avgPriceUsd`, `sellPriceUsd`, `pnlUsd`, `claimed`, `claimedUsd`, `claimable`, `claimableAt`, `payoutUsd`, `eventMetadata`, `marketMetadata`.
- `DELETE /positions/{positionPubkey}`: body `{ownerPubkey}`; returns an order-build response with a transaction/context (sell path).
- `POST /positions/{positionPubkey}/claim`: body `{ownerPubkey}`; returns a transaction and `txMeta` but **no execution context** → sign and submit via RPC.
- `GET /orders/status/{orderPubkey}`: statuses `created | partiallyfilled | filled | failed` with history.
- **Kalshi buys** are rejected with `kalshi_buys_disabled`; **US/KR/AU buys** are rejected with `unsupported_region` (exact HTTP status not documented; treat 403 or that code as a geo-block and do not route around it).
- Documentation sample confirms against a freshly fetched blockhash; that is incorrect for a pre-built transaction. Confirm against the built transaction’s own `txMeta.blockhash`/`lastValidBlockHeight`.

### Repo findings

- **R1 — config:** zod, lazy `getConfig()`, `booleanEnv(false)` conventions. `JUPITER_API_KEY` exists; no prediction base URL exists. `DEV_SAFETY_CAPS.MAX_WAGER_USDC_E6 = 2_000_000n` ($2) conflicts with Jupiter’s $5 minimum. `LIVE_TRADING_ENABLED` and `AUTHORITY_OPS_ENABLED` are existing safety switches.
- **R2 — DB:** `users.maxTxUsdcE6` (default 25_000_000) and encrypted wallet columns exist. There is no Jupiter positions/orders table; zero schema change is required.
- **R3 — signing:** `withUserWalletKeypair(db, config, userId, fn)` decrypts the user’s AES-256-GCM wallet, yields a `WalletSigningKeypair` with `sign()`, and scrubs buffers in `finally`. `sendGuardedTransaction` is relayer-fee-payer-bound and must **not** be used for `/predict`. Reusable primitives: `withUserWalletKeypair`, `broadcastAndConfirmIdempotent`, `assertValidTransactionSignatures`, `MAX_TX_BYTES`.
- **R4 — Jupiter HTTP conventions:** existing `src/core/jupiter.ts` uses native fetch, `x-api-key`, `AbortController` timeouts, text→JSON parse, and typed-ish errors with truncated bodies. Mirror this, without importing new deps.
- **R5 — Telegram:** ephemeral send/delete helpers are closure-local; callback dispatch has an `x:` namespace intercept before the codec (the insertion point for `j:`). `/portfolio` loads balances + PREDICT trades and renders via `formatPortfolioText`. Commands are registered unconditionally today; a flag-off `/predict` must be explicitly consumed so it never falls into import parsing.
- **R6 — Discord:** slash commands are built by a pure 9-command builder; `registerDiscordCommands` accepts an optional command list. `/portfolio` defers ephemeral and renders markdown. Buttons route via `handleButton`; `deleteReply()` exists.
- **R7 — callback codec:** `MAX_CALLBACK_DATA_BYTES = 64`; unknown prefixes are rejected. `j:` must be intercepted before `decodeCallbackData`. Telegram target: `j:` + 8 chars = 10 bytes; Discord custom ID limit 100 chars.
- **R8 — token precedent:** `ConfirmNonceStore` uses 22-char base64url tokens, 60 s TTL, 10k capacity, atomic `consume`, per-platform/user binding. Use the same discipline for prediction tokens.
- **R9 — index wiring:** all bot deps and flags are constructed in `src/index.ts`; Discord commands are registered at boot; health snapshot reports flag state.
- **R9 — tests:** existing tests are offline, with injected fakes for API clients, fake DBs, grammY `bot.api.config.use` transformers, and fake Discord interactions. New tests must follow this style and add static audits for prohibited files/dependencies.

### Decisions

1. Adapter + injected service: `core/jupPredict.ts` owns HTTP, micro-USD parsing, typed errors, and transaction signing/submission; bots never see key material.
2. Callback tokens: 8-char random token, `j:` prefix, TTL/per-user/action binding, single-use for mutations; never embed raw market/position IDs.
3. Telegram: insert `j:` intercept immediately after the existing `x:` block and before `decodeCallbackData`; reuse ephemeral send/delete; delete the prompt before executing.
4. Discord: extend the pure command builder only when `includePredict` is true; default remains 9 commands; route `j:` before the codec; `deleteReply()` on confirm/cancel.
5. Portfolio: append a Prediction block after existing PREDICT text; on Jupiter timeout/error append nothing and log a redacted code, preserving the existing output byte-for-byte.
6. Order submission: use `/execute` only when `execution.context` exists; otherwise RPC with the built transaction’s own `txMeta`; never auto-retry `/orders`.
7. Payer proof: before signing, require the transaction fee payer and all required signers to be the user’s DM wallet; reject external/relayer signers. Simulation must fail closed; refuse stale `lastValidBlockHeight`.
8. D1/D2/D3 as resolved in §1: no dev-cap bypass; `LIVE_TRADING_ENABLED` required for signing; Kalshi buys disabled and clearly surfaced.
9. Kalshi `outcomes:null` handling; provider tag; no dependency on `outcomes` for YES/NO.

## 4. Exact Verification Commands & Observed Outputs

Read-only commands run by `arch-worker` (from `/home/xion/wagenn`):

| Command | Observed outcome |
|---|---|
| `git rev-parse --abbrev-ref HEAD`; `git rev-parse HEAD` | `main`; `e1e6f99…` (Phase 7 committed). |
| `git status --porcelain=v1` | Zero tracked modifications; seven untracked `docs/reports/*.md`. |
| `GET /prediction/v1/trading-status` with `x-api-key` | HTTP 200; `{"trading_active":true}`; rate-limit headers present. |
| `GET /events?filter=trending&includeMarkets=true` | HTTP 200; `{data,pagination}`; event `POLY-89502`; market `POLY-1339768`; `buyYesPriceUsd 411000` = 41.1¢. |
| `GET /events/search?query=bitcoin&limit=2` | HTTP 200; 10 events returned (limit ignored); event `POLY-1516568`. |
| `GET /events?provider=kalshi&includeMarkets=true&limit=3` | HTTP 200; Kalshi event `"When will OpenAI achieve AGI?"`; market `OAIAGI-29`; `outcomes:null`. |
| `GET /markets/POLY-1339768` | HTTP 200; detail keys listed; no event title. |
| `GET /markets/NOPE-000` | HTTP 404; `market_not_found`. |
| `GET /orders/status/111…111` | HTTP 404; `order_history_not_found`. |
| `GET /positions` (no owner) | HTTP 400; `ownerPubkey or userPubkey is required`. |
| `GET /positions?ownerPubkey=111…111` | HTTP 200; empty data + summary. |

**NOT run (prohibited this stage):** `bun test`, `bun run typecheck`, installs, any POST/DELETE, any bot start, any live transaction. Typecheck/test baseline remains UNVERIFIED until Stage B/C.

## 5. Sub-Agent Skill Execution Audit Table

| Skill | Loading mechanism | Result |
|---|---|---|
| `rabbit_hole_protocol` | `skill` tool, exact ID | SUCCESS — loaded and applied.
| `repository_investigator` | `skill` tool, exact ID | SUCCESS.
| `implementation_blueprinter` | `skill` tool, exact ID | SUCCESS.
| `provider_integration_builder` | `skill` tool denied twice; retried exact ID; canonical disk file `/home/xion/opencode/skillset/engineer/skills/build/provider_integration_builder.md` | SUCCESS via fallback; **SKILL_DRIFT**.
| `official_documentation_researcher` | `skill` tool, exact ID | SUCCESS.

**Loaded via `skill` tool:** `rabbit_hole_protocol`, `repository_investigator`, `implementation_blueprinter`, `official_documentation_researcher`.
**Read from canonical disk path after denial:** `provider_integration_builder`.
**Missing/skipped:** none silently; the skill-tool denial is disclosed SKILL_DRIFT.

## 6. Residual Notes / Next Gate Prerequisites

1. **Stage B implementation** must follow the file plan in §2 and the decisions in §3; no schema/package/dependency changes.
2. **D1 guard:** do not add a prediction-specific cap that bypasses `DEV_SAFETY_CAPS`. With default caps, `/predict` buys must return a clear guard error because $5 > $2. Discovery/quote still work.
3. **D2 safety:** buy/sell/claim require `LIVE_TRADING_ENABLED` in addition to `JUP_PREDICT_ENABLED`; no signing/broadcast when live trading is off.
4. **D3 external:** Kalshi buys are disabled by Jupiter; hide/disable buy actions and map `kalshi_buys_disabled`. Kalshi sell/claim remains conservative/disabled until verified.
5. **Payer isolation:** no `RELAYER_PRIVATE_KEY`, `FEE_ROUTER_PRIVATE_KEY`, `sendGuardedTransaction`, or authority signer in the `/predict` path; the user’s DM wallet must be the fee payer and sole required signer.
6. **Callback safety:** Telegram callbacks must be ≤64 bytes; Discord ≤100 chars; tokens must be TTL/per-user/action-bound and single-use for mutations.
7. **Verification:** Stage B must run focused tests + `bun run typecheck`; Stage C must run full `bun test`, live read-only Jupiter GETs, and prohibited-file audits. No live POST/order/broadcast is authorized in this task.
8. **Stage A verdict:** **PASS (bounded)** — the implementation spec is complete and evidence-backed; SKILL_DRIFT and the external Kalshi-buy limitation are disclosed. Typecheck/tests and live mutation behavior remain unverified until later stages.
