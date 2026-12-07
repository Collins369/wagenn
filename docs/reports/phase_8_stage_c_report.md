# Phase 8 Stage C — Jupiter Prediction Integration: Independent Verification Report

**Project:** Wagenn (`/home/xion/wagenn`)
**Date:** 2026-12-07
**Phase:** 8
**Stage:** C — independent testing & verification (test-worker)
**Baseline inspected:** `main` @ `e1e6f99` with Phase 8 changes present as **uncommitted working-tree changes** (no Phase 8 commit).
**Specification:** `docs/reports/phase_8_stage_a_report.md`
**Implementation report challenged:** `docs/reports/phase_8_stage_b_report.md`

> This report does not declare overall task acceptance. That authority belongs to the orchestrator under `rabbit_hole_protocol`. This document states observed evidence and a bounded stage verdict only.

> **Revision 2 (post-F1) — FINAL: `STAGE_C_GATE: PASS`.** Sections 1–6 below are the preserved **Revision 1 (pre-fix)** record, which was `PARTIAL` on finding **F1**. Revision 2 (§7) re-verifies the actual fixed tree and confirms F1 is now **CLOSED**: all gates pass (typecheck, full suite 783/0, focused 74/0, live human titles, guardrails). §7 holds the exact Revision 2 evidence; the Revision 1 narrative is retained unchanged for audit.

## 1. Scope & Gate Status (Revision 1 — pre-fix record, preserved)

**Objective restated:** Independently verify the Phase 8 Jupiter Prediction integration (`https://api.jup.ag/prediction/v1`) against its acceptance criteria, safety invariants (D1/D2/D3, payer isolation, capsules, callbacks, portfolio isolation), run the full quality gates on the actual tree (no source/test edits), perform an authorized `$0` read-only live smoke with the real client, and audit guardrails. Only `docs/reports/phase_8_stage_c_report.md` was written.

**Revision 1 gate status: `STAGE_C_GATE: PARTIAL`** — superseded by Revision 2 (§7), which is `PASS`. (The PARTIAL was solely due to F1; all safety/money audits were already PASS.)

- Typecheck: **PASS** (exit 0, no diagnostics).
- Full test suite (`bun test`, no filter): **PASS** (779 pass / 0 fail / 4581 expect / 25 files / 2.25s / exit 0).
- Focused new tests: **PASS** (70 pass / 0 fail / 206 expect / 3 files).
- Guardrails (prohibited files, no new deps/schema, HEAD unchanged, no push, no artifacts): **PASS**.
- Code/security audit (feature flag, D1/D2/D3, payer isolation, API contract, caps, callbacks, ephemeral, portfolio, secrets, test quality, scope): **PASS**.
- Live read-only smoke: **executed successfully** (all five GETs HTTP 200; key used, never printed) **but surfaced one genuine mapping defect** — see Finding **F1**.
- **Reason for PARTIAL (not PASS):** F1 — the adapter does not map the live event title. The live `/events` and `/events/search` event objects carry the human title under `metadata.title` with **no** top-level `title`/`question`/`name`, so `mapEvent` falls back to `eventId`, and the `/predict` trending/search result lists and the event→market heading render opaque IDs (e.g. `POLY-89502`) instead of questions (e.g. `What price will Bitcoin hit in 2026?`). This is a Medium-severity discovery/UX correctness defect not covered by the offline fixtures. Everything safety- or money-related is sound.

No blocking safety, security, or financial-integrity defect was found. F1 is the sole acceptance-relevant defect and requires a small adapter fix + fixture update before final acceptance.

## 2. Task Breakdown & Exact Files Verified

### Working-tree change set (observed, not taken from the builder report)

Tracked modifications (`git diff --name-only HEAD`):
- `src/config.ts`
- `src/index.ts`
- `src/web/server.ts`
- `.env.example`
- `src/bots/telegram.ts`
- `src/bots/discord.ts`

New untracked source/tests:
- `src/core/jupPredict.ts`
- `src/bots/predictTokens.ts`
- `src/bots/predictUi.ts`
- `tests/jupPredict.test.ts`
- `tests/jupPredict.tokens.test.ts`
- `tests/jupPredict.bots.test.ts`

Pre-existing untracked `docs/reports/*.md` (Phase 5/7/8A/8B) were preserved unchanged; none were modified.

### Files verified in detail
- `src/core/jupPredict.ts` (full read, 1287 lines): money parsing, discovery, detail cache, buy guards, order/close/claim builds, `signAndSubmitJupTx`, injected service port.
- `src/bots/predictTokens.ts`, `src/bots/predictUi.ts` (full read).
- `src/bots/telegram.ts`, `src/bots/discord.ts` (`git diff` full review of the Phase 8 hunks).
- `src/config.ts`, `src/index.ts`, `src/web/server.ts`, `.env.example` (`git diff` full).
- `tests/jupPredict.test.ts`, `tests/jupPredict.tokens.test.ts`, `tests/jupPredict.bots.test.ts` (full read).
- `src/wallet/manager.ts` (`broadcastAndConfirmIdempotent`, `assertValidTransactionSignatures`), `src/config.ts` (`DEV_SAFETY_CAPS`, `MAX_TX_BYTES`).

## 3. Grounded Findings / Decisions / Closed Defects

### F1 — [MEDIUM] Live event titles render as IDs (discovery mapping defect) — **OPEN / needs fix**
- **Evidence (live, PROVEN):** `GET /events?filter=trending&includeMarkets=true` event top-level keys are `["eventId","isActive","isLive","category","subcategory","tags","metadata","volumeUsd","volume24hr","beginAt","closeCondition","rulesPdf","markets","sportsMarketGroups"]` — **no `title`/`question`/`name`**. The human title is `metadata.title` = `"What price will Bitcoin hit in 2026?"` (event `POLY-89502`); search event `POLY-1516650` has `metadata.title = "Bitcoin Up or Down - December 7, 6:30AM-6:35AM ET"`.
- **Root cause (PROVEN):** `src/core/jupPredict.ts:259` — `title: stringField(raw, ["title", "question", "name"]) ?? eventId`. None of those top-level keys exist on live events, so `title` becomes `eventId`. Consumers `renderEventList` / `renderMarketList` (heading) render `event.title`, so `/predict` lists and the event→market heading show `POLY-…` IDs.
- **Why tests miss it (PROVEN):** `tests/jupPredict.test.ts:124` fixture `eventBody()` supplies a top-level `title: "What price will Bitcoin hit in 2026?"`, which does not match the live contract. The offline suite therefore passes while live output is wrong.
- **Impact:** Discovery is still navigable (market cards and market titles like `↓ 40,000` render correctly), but the primary list surface does not communicate what each event is. Not a money/safety/security issue.
- **Recommended fix (owner: build-worker):** in `mapEvent`, read `asRecord(raw.metadata)` and map `title` from `metadata.title` (fallback to top-level `title`/`question`/`name` then `eventId`); update the `eventBody`/search fixtures to the live shape (title under `metadata`) and add an assertion that `mapEvent` yields the metadata title. Re-run focused + full suite + this live smoke.

### D1 — dev-cap vs $5 minimum — **CLOSED (honored)**
- `assertBuyGuards` (`src/core/jupPredict.ts:726`) enforces market-open → non-Kalshi → `LIVE_TRADING_ENABLED` → `$5` min → per-user `maxTxUsdcE6` → `DEV_SAFETY_CAPS.MAX_WAGER_USDC_E6`. No prediction-specific cap exemption exists.
- `DEV_SAFETY_CAPS.MAX_WAGER_USDC_E6 = 2_000_000n` ($2) and `DEV_SAFETY_CAPS` default `true` are unchanged (`src/config.ts:56`, `:255`; not in diff).
- A `$5` buy under dev caps returns `CAP_EXCEEDED` naming `DEV_SAFETY_CAPS` with **zero** network calls (test `DEV_SAFETY_CAPS blocks the $5 minimum (never bypassed)` asserts `calls.length === 0`).

### D2 — `LIVE_TRADING_ENABLED` required for buy/sell/claim — **CLOSED (honored)**
- `signAndSubmitJupTx` fails closed with `LIVE_TRADING_DISABLED` before any key work when `config.liveTradingEnabled` is false (`src/core/jupPredict.ts:1029`). Because buy (`prepareBuyOrder`→`submitOrder`), sell (`buildClosePosition`→`submitOrder`) and claim (`buildClaimPosition`→`submitOrder`) all route through `signAndSubmitJupTx`, all three require the master switch. Tests cover buy guard and the direct signing refusal; no signing/broadcast occurs when false (`sent.length === 0`).

### D3 — Kalshi — **CLOSED for the in-scope mitigation (external limitation remains)**
- Discovery/quote for Kalshi works (adapter maps provider; live probe used Polymarket this run but the same code path handles `provider=kalshi`).
- Buys are refused for Kalshi before any network call (`assertBuyGuards` provider check; test asserts `calls.length === 0`); `400 kalshi_buys_disabled` maps to `KALSHI_BUYS_DISABLED` (`src/core/jupPredict.ts:376`); market card hides YES/NO buy buttons for Kalshi and states buys are unavailable; portfolio renders no sell/claim callbacks for Kalshi and handlers reject Kalshi sell/claim.
- Residual: the literal “buy Kalshi” acceptance item remains a **provider limitation** (Jupiter disables Kalshi buys), correctly surfaced, not bypassed.

### Payer / key isolation — **CLOSED**
- No `sendGuardedTransaction`, `RELAYER_PRIVATE_KEY`, `FEE_ROUTER_PRIVATE_KEY`, or `loadRelayerKeypair` in the prediction path (only mentions are in comments; static-audit test `core adapter never imports relayer/guarded transaction paths` asserts this; grep of `src/core/jupPredict.ts`, `predictTokens.ts`, `predictUi.ts` confirms).
- `signAndSubmitJupTx` proves `message.staticAccountKeys[0]` equals the decrypted DM wallet, `numRequiredSignatures === 1`, every required signer equals the wallet, and `build.requiredSigners ⊆ [ownerPubkey]`; otherwise `PAYER_MISMATCH` / `UNSIGNED_EXTERNAL_SIGNER`. Signing via `withUserWalletKeypair` (AES-256-GCM + buffer scrub). Fail-closed `simulateTransaction`; `lastValidBlockHeight` staleness check; `rawTx.length > MAX_TX_BYTES (1232)` rejected; `assertValidTransactionSignatures` (real Ed25519 verify) before submit.
- `/execute` used **only** when `build.execution.context` exists; a non-`Success` `/execute` throws and never falls back to RPC with the same bytes (`sent.length === 0` in the execute-failure test). Claim `execution` is forced `null` → RPC path.
- RPC broadcast path uses `broadcastAndConfirmIdempotent` (raw `sendRawTransaction` of the already user-signed bytes; re-sends identical bytes only; no re-sign; no relayer).

### API contract — **CLOSED (matches Stage A docs)**
- `POST /orders` body is exactly `{ownerPubkey, marketId, isYes, isBuy:true, depositAmount:<string micro-USDC>, depositMint:<USDC mint>}` with `x-api-key` header (asserted by exact-equality test, `src/core/jupPredict.ts:910`).
- `transaction: null` → `NO_TRANSACTION`. `/execute` only with context. Claim uses `POST /positions/{id}/claim` (RPC submit). Close uses `DELETE /positions/{id}` with `{ownerPubkey}`. Positions via `GET /positions?ownerPubkey=`.

### Caps / money — **CLOSED**
- `max_tx_usdc_e6` comes from the user record (`user.maxTxUsdcE6`) and is enforced in `assertBuyGuards`.
- `< $5` rejected (`< 5_000_000n`); `$5` exact boundary accepted (`5_000_000n` used in the successful order-body test); micro-USD is `bigint` end-to-end (`parseMicroUsd` rejects floats/negatives; `depositAmount` via `.toString()`); no `Number` money.

### Callbacks — **CLOSED**
- 8-char base64url token, `j:` wire form = **10 bytes** (≤64 Telegram, ≤100 Discord). Per-platform/user/action binding, per-action TTL, single-use `consume` for mutations, capacity eviction. No raw market/position IDs or amounts in callback data (server-side payload only). Tests cover byte length, TTL, binding, single-use, malformed parse, eviction.

### Ephemeral / no group leak — **CLOSED**
- Telegram: `sendEphemeral`/`deleteEphemeral`; buy deletes the ephemeral prompt before executing. Discord: `deleteReply()` on confirm and cancel. Both `/predict` command and `j:` callbacks are refused outside private chat (DM prompt) in Telegram; Telegram command requires `chat.type === "private"`.

### Portfolio isolation — **CLOSED**
- Jupiter error/timeout appends **nothing** and the base text is byte-identical (tests assert `failingText === baselineText` for both Telegram and Discord). Sell callback only for non-Kalshi, not claimed, status not `closed`/`resolved`; claim callback only when `claimable && !claimed`; Kalshi positions get no callbacks.

### Secrets / scope — **CLOSED**
- No key material in `src/bots` (static audit + grep). API key redacted from provider error bodies (`text.split(apiKey).join("[redacted]")`) and never interpolated into messages. `.env` not opened/printed/edited.
- `src/web/server.ts` change is the `jupPredictEnabled` health field only. `src/index.ts` changes are additive (construct/inject prediction, `includePredict`, health flag, one log line) and preserve Phase 7/Pyth wiring. No new dependencies (package.json/bun.lock untouched), no schema change.

### Test quality — **PASS**
- No `.skip`/`.only`/`.todo` in the new files (nor repo-wide in `tests/`); no `as any`/`@ts-ignore`/`@ts-expect-error`/`eslint-disable`/`biome-ignore` in new source/tests.
- Tests assert real claims: zero network calls for guards, exact `/orders` body, `transaction:null`, payer mismatch, external signer, stale build, simulation fail-closed, `/execute` failure no-RPC-fallback, API-key redaction, byte limits, single-use consume, wrong-binding non-burn, portfolio byte-identical, Kalshi buy hidden, 9/10 Discord commands.
- Tests are offline: injected fake fetch/DB/connection/grammY transformer/Discord interaction. URLs in tests are fixtures/config strings, not live calls.
- **Gap:** fixtures do not reflect the live event shape (top-level `title`), which is exactly why F1 escaped — see F1.

## 4. Exact Verification Commands & Observed Outputs

All commands run from `/home/xion/wagenn` on 2026-12-07.

| # | Command | Observed output |
|---|---|---|
| 1 | `bun run typecheck` | `$ tsc --noEmit` then no diagnostics; **exit 0**. |
| 2 | `bun test` (no filter) | `779 pass / 0 fail / 4581 expect() calls / Ran 779 tests across 25 files. [2.25s]`; **exit 0**. |
| 3 | `bun test tests/jupPredict.test.ts tests/jupPredict.tokens.test.ts tests/jupPredict.bots.test.ts` | `70 pass / 0 fail / 206 expect() calls / 3 files`. |
| 4 | `bun test tests/jupPredict.test.ts` | `43 pass / 0 fail / 111 expect() / 1 file`. |
| 5 | `bun test tests/jupPredict.tokens.test.ts` | `11 pass / 0 fail / 38 expect() / 1 file`. |
| 6 | `bun test tests/jupPredict.bots.test.ts` | `16 pass / 0 fail / 57 expect() / 1 file`. |
| 7 | `git diff --name-only HEAD -- src/db/schema.ts package.json bun.lock src/core/pmamm.ts src/workers/pythResolver.ts src/workers/cardBroadcaster.ts` | empty (untouched). |
| 8 | `git diff --name-only HEAD -- src/core/pythFeeds.ts src/core/pythCreateSpec.ts tests/pythFeeds.test.ts tests/pythCreateSpec.test.ts tests/pythCreatePersist.test.ts` | empty (Phase 7 preserved). |
| 9 | `git status --porcelain` | 6 modified tracked files + 6 new source/test files + untracked `docs/reports/*` (pre-existing + Stage 8A/B). |
| 10 | `git rev-list --count origin/main..HEAD` | `1` (the pre-existing Phase 7 commit `e1e6f99`; **no Phase 8 commit**). |
| 11 | `find tests -name '*.test.ts' \| wc -l` | `25` (matches files run by full suite — no excluded file). |
| 12 | `grep -rlnE '\b(describe\|test\|it)\.(skip\|only\|todo)\b' tests/` | NONE. |

### Live read-only smoke (authorized GETs only; key used in-process, never printed)
Executed via the **actual** `createJupPredictClient` from `src/core/jupPredict.ts` with a recording `fetchImpl` that captured HTTP status/rate-limit headers only (request headers, including `x-api-key`, never logged). Script: `/tmp/opencode/jup_smoke.ts` (temp, not in repo). `API_KEY_PRESENT: true` (value never printed).

| Request | HTTP | Result |
|---|---|---|
| `GET /trading-status` | 200 | `{"tradingActive":true}` (raw `trading_active:true`). |
| `GET /events?filter=trending&includeMarkets=true` (client `limit:3`) | 200 | client returned 3 events. |
| `GET /events/search?query=bitcoin&limit=3&includeMarkets=true` (client) | 200 | client returned 3 events. |
| `GET /events/search?query=bitcoin&includeMarkets=true` (raw, **no limit**) | 200 | provider returned **10** `data` rows → provider ignores `limit`; client defensively slices to 3. **Confirmed.** |
| `GET /markets/POLY-1339768` | 200 | detail returned. |

Rate-limit headers observed (`x-ratelimit-remaining` 99→95, `x-ratelimit-reset` 1796643168); no 401/403/429/geo-block. No mutations performed.

**Trending top 3 (live values; `title` is the adapter's mapped value — see F1):**
1. `title`/eventId `POLY-89502`; first market `POLY-1339768`; provider `polymarket`; marketStatus `open`; YES `411000` µUSD → **41.1¢**; NO `592000` → **59.2¢**; 46 markets. *(metadata.title = "What price will Bitcoin hit in 2026?")*
2. `title`/eventId `POLY-89519`; market `POLY-701553`; `polymarket`; YES `169000` → **16.9¢**; NO `832000` → **83.2¢**.
3. `title`/eventId `POLY-1484732`; market `POLY-7477732`; `polymarket`; YES `906000` → **90.6¢**; NO `116000` → **11.6¢**.

**Search `query=bitcoin` (client length 3):**
1. `POLY-1516650` / market `POLY-7631107-0`; YES `830000` → 83.0¢; NO `0` → 0.0¢. *(metadata.title = "Bitcoin Up or Down - December 7, 6:30AM-6:35AM ET")*
2. `POLY-1516657` / `POLY-7631114-0`; YES `630000` → 63.0¢; NO `0` → 0.0¢.
3. `POLY-36173` / `POLY-3747578`; YES `170000` → 17.0¢; NO `850000` → 85.0¢.

**Market detail `POLY-1339768`:** provider `polymarket`, status `open`, title `↓ 40,000`, eventId `POLY-89502`, buy YES `413000` → 41.3¢, sell YES `407000`, buy NO `593000` → 59.3¢, closeTime present. Prices are micro-USD bigint-parsed correctly.

## 5. Sub-Agent Skill Execution Audit Table

| Skill | Mechanism | Result |
|---|---|---|
| `rabbit_hole_protocol` | OpenCode `skill` tool, exact ID | **LOADED** (skill tool). |
| `quality_gate_engineer` | OpenCode `skill` tool, exact ID | **LOADED** (skill tool). |
| `outcome_verification_engineer` | OpenCode `skill` tool, exact ID | **LOADED** (skill tool). |
| `live_test_engineer` | OpenCode `skill` tool, exact ID | **LOADED** (skill tool). |
| `reconciliation_engineer` | OpenCode `skill` tool, exact ID | **LOADED** (skill tool). |
| `code_review_engineer` | OpenCode `skill` tool, exact ID | **LOADED** (skill tool). |
| `security_validation_engineer` | OpenCode `skill` tool, exact ID | **LOADED** (skill tool). |

- **Loaded via `skill` tool:** all seven.
- **Read from canonical disk path (fallback):** none.
- **Missing / skipped:** none.
- **SKILL_DRIFT:** none this stage.

## 6. Residual Notes / Next Gate Prerequisites

1. **F1 fix required before overall acceptance** (owner: build-worker): map the event title from `metadata.title` in `mapEvent` (`src/core/jupPredict.ts` ~line 252–268), update the `tests/jupPredict.test.ts` `eventBody`/search fixtures to the live shape (title under `metadata`), and add an assertion that the mapped `title` equals the metadata title. Then re-run focused + full suite (target: 779+ pass / 0 fail) and this live smoke (event titles should render as questions).
2. **F1 severity is Medium / non-blocking for safety.** D1/D2/D3, payer isolation, caps, callbacks, ephemeral handling, portfolio isolation, API contract, and secrets handling all pass audit. No money/sign/broadcast defect found.
3. **Kalshi buy** remains an external provider limitation (Jupiter `kalshi_buys_disabled`); keep the literal “buy Kalshi” acceptance item **PARTIAL** unless Jupiter enables it.
4. **Live scope honored:** only GETs to `/prediction/v1` were performed; no POST `/orders`, `/execute`, `/positions/.../claim`, no DELETE, no bot start, no `e2e:canary`, no Railway, no `git push`. API key never printed.
5. **Build memory:** `docs/wagenn_build_memory.md` not updated by this stage; orchestrator/build-worker should append after F1 closure.
6. **`git status -sb` shows `ahead 1`:** this is the pre-existing unpushed Phase 7 commit `e1e6f99`, **not** a Phase 8 commit/push. Phase 8 remains uncommitted working-tree changes.

### Prohibited-file / flag audit
- `src/db/schema.ts` — **untouched**. `package.json` — **untouched**. `bun.lock` — **untouched**. `src/core/pmamm.ts` — **untouched**. `src/workers/pythResolver.ts` — **untouched**. `src/workers/cardBroadcaster.ts` — **untouched**. `.env` — present but gitignored, not opened/printed/edited. No Railway/deploy/mainnet/script/bot artifacts added. HEAD unchanged (`e1e6f99`); no Phase 8 commit; no push.

---

## 7. Revision 2 — post-F1 re-verification (FINAL)

**Trigger:** build-worker reported an F1 fix (prefer `metadata.title`, retain defensive top-level fallback, update fixtures to live shape, add regression tests). This section independently re-verifies the actual fixed tree — the builder narrative is not trusted. No source/test edits were made; only this report was updated. Read-only GETs only; no POST/DELETE; no bots; no push/deploy/mainnet.

### 7.1 F1 closure (code + tests + live) — **CLOSED**

**Adapter (`src/core/jupPredict.ts` `mapEvent`, lines ~252–270):** now computes
`title = stringField(metadata, ["title","question","name"]) ?? stringField(raw, ["title","question","name"]) ?? eventId`
where `metadata = asRecord(raw.metadata)`. It prefers `metadata.title`, keeps a defensive top-level fallback, and only falls back to `eventId` when no title exists anywhere. `getTrendingEvents`, `searchEvents`, and `getEvent` all map through `mapEvent`, so the fix applies to all three surfaces.

**Fixtures now mirror the live shape:** `tests/jupPredict.test.ts:122-133` `eventBody()` places the human title under `metadata.title` and has **no** top-level `title`/`question`/`name` (comment at lines 123–124 states this explicitly).

**Regression tests added (all pass):**
- `tests/jupPredict.test.ts:299-331` — "event title mapping (F1)": prefers `metadata.title` over a legacy top-level title; maps the live shape (title ≠ eventId); still accepts a defensive top-level title when metadata is absent; falls back to `eventId` only when no title exists.
- `tests/jupPredict.test.ts:251-253` (trending) and `:269-270` (search): `result[0].title === "What price will Bitcoin hit in 2026?"` and `!== eventId`.
- `tests/jupPredict.test.ts:288-289` (getEvent): title contains "Bitcoin" and `!== "POLY-89502"`.
- `tests/jupPredict.bots.test.ts:414-419` (Telegram trending list) and `:437-441` (event→market heading): reply text contains the human title and **does not** contain `"POLY-89502"`.

**Live confirmation (actual client output now human-readable):** re-ran the identical `/tmp/opencode/jup_smoke.ts` using the real `createJupPredictClient` (recording fetch captured status only; key never printed; `API_KEY_PRESENT: true`). **F1 is empirically closed** — event titles are questions, not IDs.

### 7.2 Full quality gates (Regenerate on actual fixed tree)

| Command | Observed output |
|---|---|
| `bun run typecheck` | `$ tsc --noEmit`, no diagnostics, **exit 0**. |
| `bun test` (no filter) | **783 pass / 0 fail / 4595 expect() / 25 files / 2.20s / exit 0**. (+4 tests vs Revision 1's 779; zero failures.) |
| `bun test tests/jupPredict.test.ts tests/jupPredict.tokens.test.ts tests/jupPredict.bots.test.ts` | **74 pass / 0 fail / 220 expect() / 3 files**. |
| `bun test tests/jupPredict.test.ts` | 47 pass / 0 fail / 121 expect. |
| `bun test tests/jupPredict.tokens.test.ts` | 11 pass / 0 fail / 38 expect. |
| `bun test tests/jupPredict.bots.test.ts` | 16 pass / 0 fail / 61 expect. |

Zero regressions; no `.skip`/`.only`/`.todo`/`as any`/`@ts-ignore`/lint-disable in the new source/tests (grep returned NONE).

### 7.3 Independent live read-only Jupiter re-run (GETs only, key redacted)

All requests **HTTP 200**; rate-limit remaining 99→95; no 401/403/429/geo-block. No mutations.

- **`GET /trading-status`** → `{"tradingActive":true}` (raw `trading_active: true`).
- **`GET /events?filter=trending&includeMarkets=true` (client limit 3)** — top 3 **human titles**:
  1. `"What price will Bitcoin hit in 2026?"` — event `POLY-89502`, market `POLY-1339768`, `polymarket`, status `open`; YES `413000` → **41.3¢**, NO `591000` → **59.1¢**; 46 markets.
  2. `"What price will Ethereum hit in 2026?"` — event `POLY-89519`, market `POLY-701553`, `polymarket`; YES `169000` → **16.9¢**, NO `832000` → **83.2¢**.
  3. `"Bitcoin price on December 7?"` — event `POLY-1484732`, market `POLY-7477732`, `polymarket`; YES `898000` → **89.8¢**, NO `111000` → **11.1¢**.
- **`GET /events/search?query=bitcoin&limit=3`** — client returned **3**, human titles:
  1. `"Bitcoin Up or Down - December 7, 6:30AM-6:35AM ET"` — `POLY-1516650` / `POLY-7631107-0`; YES `1000000` → 100.0¢, NO `0` → 0.0¢.
  2. `"Bitcoin Up or Down - December 7, 6:30AM-6:45AM ET"` — `POLY-1516657` / `POLY-7631114-0`; YES `220000` → 22.0¢, NO `0` → 0.0¢.
  3. `"When will Bitcoin hit $150k?"` — `POLY-36173` / `POLY-3747578`; YES `170000` → 17.0¢, NO `850000` → 85.0¢.
  - Raw provider `GET /events/search?query=bitcoin` (**no limit**) returned **10** rows → provider ignores `limit`; client defensively slices to **3**. Confirmed again.
- **`GET /markets/POLY-1339768`** — provider `polymarket`, status `open`, title `↓ 40,000`, eventId `POLY-89502`, buy YES `413000` → 41.3¢, sell YES `409000`, buy NO `591000` → 59.1¢. Prices micro-USD bigint-parsed correctly.

### 7.4 D1/D2/D3 + payer isolation re-check after the fix — **unchanged / intact**

The fix touched only event-title mapping + its fixtures; it did not alter money/safety/payer/callback behavior. Verified directly on the fixed file and via targeted test runs:
- **D1:** `assertBuyGuards` still enforces market-open → non-Kalshi → `LIVE_TRADING_ENABLED` → `$5` min (`< 5_000_000n`) → `maxTxUsdcE6` → `DEV_SAFETY_CAPS.MAX_WAGER_USDC_E6`; no exemption added. `bun test -t "DEV_SAFETY_CAPS"` → 1 pass. `DEV_SAFETY_CAPS.MAX_WAGER_USDC_E6` still `2_000_000n` ($2).
- **D2:** `signAndSubmitJupTx` still gates on `config.liveTradingEnabled` (line ~1037). `bun test -t "LIVE_TRADING_ENABLED"` → 2 pass.
- **D3:** Kalshi buys refused pre-network; `kalshi_buys_disabled` mapped. `bun test -t "Kalshi"` → 1 pass.
- **Payer isolation:** fee payer must equal DM wallet (`staticAccountKeys[0]`), exactly 1 required signer, `requiredSigners ⊆ owner`, fail-closed simulation, stale-build reject, ≤`MAX_TX_BYTES` (1232), `/execute` only with context and no RPC fallback. Spot tests: "foreign fee payer" 1 pass, "fall back to RPC" 1 pass, "simulation" 1 pass, "execute" 2 pass, "relayer" static audit 1 pass.
- **No relayer/`sendGuardedTransaction`:** grep finds these identifiers only in comments in `src/core/jupPredict.ts` (lines 16, 1026); no call sites. `buildBuyOrder` `/orders` body unchanged (`ownerPubkey, marketId, isYes, isBuy:true, depositAmount:<string>, depositMint`). Claim still forces RPC path (`execution:null`); close still `DELETE`.

### 7.5 Guardrail / scope re-check

- `git status --porcelain`: same 6 modified tracked files (`config.ts`, `index.ts`, `web/server.ts`, `.env.example`, `telegram.ts`, `discord.ts`) + 6 new source/test files + untracked reports (now including this report). The F1 fix changed no tracked file and no bot behavior.
- `git diff --stat`: `6 files changed, 1469 insertions(+), 10 deletions(-)` — **identical to Revision 1** (bot diffs unchanged by the fix).
- Prohibited paths vs HEAD (`src/db/schema.ts`, `package.json`, `bun.lock`, `src/core/pmamm.ts`, `src/workers/pythResolver.ts`, `src/workers/cardBroadcaster.ts`): **empty diff**.
- Phase 7 sources/tests (`pythFeeds.ts`, `pythCreateSpec.ts`, `pythFeeds.test.ts`, `pythCreateSpec.test.ts`, `pythCreatePersist.test.ts`): **empty diff** (preserved).
- `git diff HEAD -- package.json`: empty (no new deps). No Railway/deploy/mainnet/scripts/`.env` artifacts in status. `.env` present but gitignored, not opened/printed/edited.
- HEAD unchanged `e1e6f99` (Phase 7); `git rev-list --count origin/main..HEAD` = `1` (the pre-existing unpushed Phase 7 commit — **not** a Phase 8 commit/push).

### 7.6 Skill telemetry (Revision 2 turn)

All seven loaded this turn via the OpenCode `skill` tool with exact IDs — **no disk fallback, none skipped, no SKILL_DRIFT**: `rabbit_hole_protocol`, `quality_gate_engineer`, `outcome_verification_engineer`, `live_test_engineer`, `reconciliation_engineer`, `code_review_engineer`, `security_validation_engineer`.

### 7.7 Final gate

All required Revision 2 checks pass: typecheck (0), full suite (783/0), focused (74/0), live human titles confirmed, F1 closed on code + tests + live output, D1/D2/D3 and payer isolation intact, guardrails and prohibited-file audit clean, no weakened tests.

**Final stage verdict: `STAGE_C_GATE: PASS`** (bounded to Phase 8 Stage C scope). Overall task acceptance remains the orchestrator's authority. Residual external limitation unchanged: Kalshi buys remain disabled by Jupiter (`kalshi_buys_disabled`), so the literal "buy Kalshi" item stays a provider limitation.
