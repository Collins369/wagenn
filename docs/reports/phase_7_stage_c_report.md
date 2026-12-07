# Phase 7 Stage C — Dynamic Pyth Hermes USD Feed Discovery: Independent Verification

**Project:** Wagenn (`/home/xion/wagenn`)
**Date:** 2026-12-07
**Phase:** 7
**Stage:** C — independent verification of the Stage B implementation
**Author of record:** test-worker (independent; did not implement the change)
**Inspected artifact:** working tree at HEAD `68e1833` (`fix(ui): hide Ends on terminal market cards`) with uncommitted Stage B changes (see §3). No commits added.
**Governing basis:** `docs/reports/phase_7_stage_a_report.md`, `docs/reports/phase_7_stage_b_report.md`, and the task's verification instructions.

> **LATEST STATUS — see §10 "Revision 2 — post-F1 re-verification" (appended).**
> Section §1–§9 below are the **historical Revision 1 FAIL** evidence and are preserved unchanged for audit. Revision 2 re-verified the fixed tree after the build-worker F1/F2/F5 fix and is the authoritative current Stage C status.

---

## 1. Scope & Gate Status

**Objective verified:** `/create PRICE_PYTH <asset> <ABOVE|BELOW> <strike> <YYYY-MM-DD>` creates auto-resolving Pyth markets for arbitrary crypto/USD tickers via dynamic Hermes discovery, canonical-hash dedup, and gated persistence.

**`STAGE_C_GATE: FAIL`**

| Gate | Result | Basis |
|---|---|---|
| `bun run typecheck` (`tsc --noEmit`) | **PASS** | exit 0, no diagnostics |
| Full `bun test` (no filter) | **PASS** | 702 pass / 0 fail / 22 files / 2.22s, exit 0 |
| Prohibited-file / guardrail audit | **PASS** | schema/package/lock/resolver/canonical untouched; no deploy/bot/push/env artifacts |
| **Independent live Hermes smoke (XRP/LTC/DOGE)** | **FAIL** | live dynamic discovery returns `NO_ACTIVE_FEED` for **all three** tickers because the strict filter requires a non-existent `attributes.base` (see F1) |

**Reason for FAIL:** the new dynamic-discovery code path is non-functional against the real Pyth Hermes provider. Static SOL/BTC/ETH work, but **every** dynamic ticker (XRP, LTC, DOGE, …) is rejected before the freshness/price stage. This defeats the Phase 7 objective. It is a deterministic code defect, not an environment block, so the gate is `FAIL` (not `BLOCKED`). LTC's 403 entitlement is a separate external limitation noted in F3.

Overall task PASS/NOT-PASS remains the orchestrator's authority; this report only states the Stage C evidence.

---

## 2. Task Breakdown & Exact Files Verified

**Files changed by this verification stage:** only this report (`docs/reports/phase_7_stage_c_report.md`). No source, test, schema, package, or config edits; no fixes applied.

**Working-tree files inspected (actual contents, not the Stage B narrative):**

Modified (tracked):
- `src/bots/authorityOps.ts` (+343) — `createPythMarketFromSpec`, `CreatePythMarketResult`, `upsertPythSyndication`.
- `src/index.ts` (+97/−42) — removed `parseWagerArgs`/`ParsedWagerArgs`; `createTelegramAuthorityOps` threads `db`/`platform`; routes both bots to the orchestrator.
- `src/bots/telegram.ts` (+25) — `createFailureMessage`, passes `chatId`/`chatTitle`/`platformUserId`.
- `src/bots/discord.ts` (+20) — `createFailureMessage`, optional `chatId`, passes `chatId`.
- `tests/phase2.telegram.test.ts` (+27) — bot-layer exact-message assertion.

New (untracked):
- `src/core/pythFeeds.ts`, `src/core/pythCreateSpec.ts`
- `tests/pythFeeds.test.ts`, `tests/pythCreateSpec.test.ts`, `tests/pythCreatePersist.test.ts`

Preserved pre-existing untracked docs: `docs/reports/phase_5_recovery_report.md`, `phase_5_stage_b_report.md`, `phase_5_stage_c_report.md`, `phase_7_stage_a_report.md`, `phase_7_stage_b_report.md` (Stage A/B not overwritten).

Schema columns referenced by the new persistence code were cross-checked against `src/db/schema.ts` (read-only): `markets` (`marketPda, shortCode, canonicalHash, marketType, question, pythFeedId, priceOperator, strikePriceE6, expiryTs, creatorUserId, status, targetUsdcE6, poolUsdcE6`) and `group_syndications` (unique index on `(marketPda, platform, chatId)`) all exist. No invented columns.

---

## 3. Exact Verification Commands & Observed Outputs

All commands run from `/home/xion/wagenn`. Bun `1.4.5`.

| # | Command | Exit | Observed output |
|---|---|---|---|
| 1 | `bun run typecheck` (`tsc --noEmit`) | **0** | `$ tsc --noEmit` — no diagnostics |
| 2 | `bun test` (full, no filter) | **0** | `702 pass`, `0 fail`, `4341 expect() calls`, `Ran 702 tests across 22 files. [2.22s]` |
| 3 | `bun test tests/pythFeeds.test.ts tests/pythCreateSpec.test.ts tests/pythCreatePersist.test.ts` | **0** | `38 pass`, `0 fail`, `204 expect() calls`, `Ran 38 tests across 3 files. [373.00ms]` |
| 4 | `git status --porcelain` | 0 | 5 modified tracked + 5 new source/test untracked + 5 preserved reports (see §4) |
| 5 | `git status --porcelain src/db/schema.ts package.json bun.lock src/workers/pythResolver.ts src/core/canonical.ts` | 0 | **empty** (prohibited files untouched) |
| 6 | `git diff -- <prohibited files>` | 0 | **empty** |
| 7 | `git diff --stat` | 0 | `authorityOps.ts +343`, `discord.ts +20`, `telegram.ts +25`, `index.ts +97/−42`, `phase2.telegram.test.ts +27` |
| 8 | `grep` for `.only/.skip/todo/as any/@ts-ignore/eslint-disable` in changed+new files | — | **NONE FOUND** |
| 9 | `grep -rn parseWagerArgs\|ParsedWagerArgs src tests` | — | **no matches** (no dangling refs) |
| 10 | `git rev-list --left-right --count origin/main...HEAD` | 0 | `0 0` (no new commits; working tree only) |
| 11 | Live smoke `/tmp/opencode/pyth_live_smoke.ts` (real `resolvePythUsdFeed` + real `HermesClient`) | 0 | XRP/LTC/DOGE → `FAIL code=NO_ACTIVE_FEED` |
| 12 | Live attribute dump `/tmp/opencode/pyth_attrs_dump.ts` | 0 | provider attributes contain **no `base`** (see §5) |
| 13 | Live resolve with authenticated client `/tmp/opencode/pyth_resolve_auth.ts` | 0 | XRP/LTC/DOGE → `FAIL code=NO_ACTIVE_FEED` (isolates auth from root cause) |
| 14 | Live price fetch `/tmp/opencode/pyth_price_fetch2.ts` (key present in process env, value never printed) | 0 | XRP fresh, DOGE fresh, LTC `403 Not entitled` (see §5) |

**Not run (prohibited by this task):** `bun install`, any schema/package change, mainnet broadcast, `bun run e2e:canary`, bot start, Railway/deploy, `git push`.

---

## 4. Guardrail / Prohibited-File Audit (exact output)

`git status --porcelain`:
```
 M src/bots/authorityOps.ts
 M src/bots/discord.ts
 M src/bots/telegram.ts
 M src/index.ts
 M tests/phase2.telegram.test.ts
?? docs/reports/phase_5_recovery_report.md
?? docs/reports/phase_5_stage_b_report.md
?? docs/reports/phase_5_stage_c_report.md
?? docs/reports/phase_7_stage_a_report.md
?? docs/reports/phase_7_stage_b_report.md
?? src/core/pythCreateSpec.ts
?? src/core/pythFeeds.ts
?? tests/pythCreatePersist.test.ts
?? tests/pythCreateSpec.test.ts
?? tests/pythFeeds.test.ts
```

`git diff --stat`:
```
 src/bots/authorityOps.ts      | 343 ++++++++++++++++++++++++++++++++++++++++++
 src/bots/discord.ts           |  20 ++-
 src/bots/telegram.ts          |  25 ++-
 src/index.ts                  |  97 +++++++-----
 tests/phase2.telegram.test.ts |  27 ++++
 5 files changed, 470 insertions(+), 42 deletions(-)
```

Prohibited-file status/diff for `src/db/schema.ts package.json bun.lock src/workers/pythResolver.ts src/core/canonical.ts`: **empty** (untouched). No Railway/deploy/`.env`/`scripts/` changes appear in porcelain. HEAD unchanged (`68e1833`), `origin/main...HEAD` = `0 0` (no push/commits).

---

## 5. Grounded Findings / Decisions / Closed Defects

### F1 — HIGH — BLOCKING — Dynamic Hermes discovery is non-functional (strict filter requires a non-existent `attributes.base`)

**Evidence (live, read-only):** raw `getPriceFeeds({ query: <T>, assetType: "crypto" })` returns, for all three tickers, an `attributes` object with **no `base` key**:

| Ticker | feed id (real) | attributes keys returned | symbol | quote_currency | asset_type |
|---|---|---|---|---|---|
| XRP | `ec5d3998…eea1c8` | `asset_type, description, display_symbol, quote_currency, schedule, symbol, min_channel` | `Crypto.XRP/USD` | `USD` | `Crypto` |
| LTC | `6e3f3fa8…74e19a54` | same key set, no `base` | `Crypto.LTC/USD` | `USD` | `Crypto` |
| DOGE | `dcef50dd…c672d25c` | same key set, no `base` | `Crypto.DOGE/USD` | `USD` | `Crypto` |

The filter derives base from `metadata.attributes.base`:

- `src/core/pythFeeds.ts:244` — `const base = attributes.base?.toUpperCase();`
- `src/core/pythFeeds.ts:249` — `if (base !== ticker) return false;`

Because the provider omits `attributes.base`, `base` is `undefined`, so `base !== ticker` is always true and **every legitimate feed is rejected**. The subsequent exact `symbol === "Crypto.<TICKER>/USD"` check (`:251`) would have matched correctly, and `asset_type` is safely lowercased (`:247`, `"Crypto"` → `"crypto"`).

**Reproduction:** `resolvePythUsdFeed("XRP"|"LTC"|"DOGE", { client: <real HermesClient> })` → `PythFeedUnavailableError code=NO_ACTIVE_FEED`, message `No active Pyth USD price feed found for <TICKER>`, for all three — both with and without an access token (auth is not the cause).

**Impact:** Only the static SOL/BTC/ETH fast path works. Every other ticker — the entire point of Phase 7 — is rejected before the freshness check. `/create PRICE_PYTH XRP …` and bot replies will always report "No active Pyth USD price feed found for XRP". **Blocks acceptance.**

**Recommended fix (build-worker, do not self-apply here):** derive base from the authoritative `symbol` (e.g. match `^Crypto\.(.+)/USD$` and compare the captured group to the ticker), or remove the redundant `attributes.base` requirement since the exact `symbol` check already enforces the base (it also correctly rejects `Crypto.CBXRP/USD` and `Crypto.BABYDOGE/USD`). Keep quote/`.RR`/NAV/`asset_type` checks. This is a normalization/correctness fix, not a loosening of the exact-match intent.

### F2 — MEDIUM — Test fidelity gap: fixtures invent `attributes.base`, masking F1

The unit tests build metadata with `base` populated (`tests/pythFeeds.test.ts:38-48` `meta(...)`; `tests/pythCreatePersist.test.ts:195-199`), a shape the real provider does not emit. Consequently 702/702 green while production discovery is broken. The tests assert real claims (zero client calls, cache hit, stale rejection, canonical equality, simulated no-write — all genuinely asserted), but none reproduces the real provider payload. **Recommendation:** add a fixture matching the live attribute key set (no `base`, `asset_type: "Crypto"`, `display_symbol`, `description`) so this regression cannot recur.

### F3 — LOW/BLOCKED (external) — LTC feed not entitled under the configured key

With the configured `PYTH_API_KEY` (present in Bun process env; value redacted), `getLatestPriceUpdates` returns `HTTP 403 Not entitled: feed 6e3f3f… (no grant accepts this feed (asset type 'crypto', instrument type 'spot'))`. The `/v2/price_feeds` discovery endpoint and XRP/DOGE prices work. Even after F1 is fixed, LTC resolution would fail at the freshness stage with `DISCOVERY_UNAVAILABLE` (entitlement), not `NO_ACTIVE_FEED`. This is a credential/entitlement limitation, not a code defect — needs a key with LTC grant or explicit acceptance.

### F4 — LOW — Freshness gate accepts slightly future `publish_time`

Observed XRP/DOGE `publish_time` = now +1/+2s (clock skew). `src/core/pythFeeds.ts:385` uses `nowSecs - publishTime <= maxStalenessSecs` with no non-negative lower clamp, so future-dated publishes are accepted (`age` negative). Benign for liveness but worth noting; not blocking.

### F5 — LOW — "submitted" reply on dedup-existing path

On the dedup hit (`existing: true`, `signature: null`), the bots still reply "Market creation submitted." (`telegram.ts`/`discord.ts`), though nothing was created. Cosmetic/messaging inaccuracy only.

### Positively verified (independent inspection + green tests)

- **Static fast path:** SOL/BTC/ETH return synchronous normalized feeds with zero client construction/calls (test asserts `feedCalls===0 && priceCalls===0`; `pythFeeds.ts:285-295`).
- **Cache correctness:** positive cache 300s; negative cache 300s; transport/auth/timeout failures are **not** negative-cached (`pythFeeds.ts:329-332`, tested at `pythFeeds.test.ts:373-384`).
- **Lookalike rejection (given a well-formed payload):** `.RR`, non-USD (USDT/EUR), NAV, non-`crypto` asset_type, base mismatch, and >1 exact match (AMBIGUOUS) all fail closed — logic is sound *modulo* the missing-`base` issue in F1.
- **Normalization:** ticker `$`/case/`^[A-Z0-9]{1,12}$`; feed id `0x`+lowercase 64-hex, malformed rejected (`pythFeeds.ts:120-144`; tests green).
- **Strike parsing:** `0.000001→1n`; `0`, `0.000000`, `0.0000001`, `1e6`, `-5`, `1.1234567`, `.5` all rejected; separators accepted; no silent truncation (`pythCreateSpec.ts:53-73`; tests green).
- **Canonical determinism:** `xrp` vs `$XRP` → identical decomposed inputs and identical hash; feed id normalized in `normalizePythCanonicalInput` (`canonical.ts:47-58`; tests green).
- **Dedup before create:** `select ... where canonicalHash = …` precedes any on-chain call (`authorityOps.ts` orchestrator); existing path makes zero create calls (test `createCalls===1` across two chats).
- **Persistence gate:** DB writes only when `result.sent === true && result.signature` truthy; simulated create returns `SIMULATED` and writes nothing (`authorityOps.ts`; test asserts `marketInserts===0`).
- **Syndication upsert target** is the real unique tuple `(marketPda, platform, chatId)` matching `schema.ts` unique index.
- **`OperatorDisabledError`** thrown before parse/network and rethrown unchanged; bots preserve disabled-path replies (test `rejects.toBeInstanceOf`).
- **Bot exact message:** unsupported/stale/ambiguous surface `No active Pyth USD price feed found for <TICKER>` via `createFailureMessage`; bot-layer test asserts it.
- **Resolver alignment:** `src/workers/pythResolver.ts:393-395,437-439` reads `markets.pythFeedId/priceOperator/strikePriceE6`, which the create path writes — persistence fields are compatible with auto-resolution. (Resolver untouched.)
- **Handler contracts:** Telegram `createMarket({ raw, ... })` and Discord `createMarket({ raw, platformUserId, idempotencyKey, chatId? })` remain call-compatible; no dangling `parseWagerArgs`; existing bot tests pass.
- **No weakened tests / shortcuts:** no `.skip/.only/todo`, no `as any`/`@ts-ignore`/lint-disable in changed+new files; assertions are substantive.

---

## 6. Live Evidence Detail (read-only, $0)

- Discovery: `fail` for XRP/LTC/DOGE, `NO_ACTIVE_FEED` (F1 root cause).
- Prices obtained via `getLatestPriceUpdates([realId], { parsed: true })`:
  - **XRP** `0xec5d399846a9209f3fe5881d70aae9268c94339ff9817e8d18ff19fa05eea1c8`: raw `80979084`, expo `-8`, **`$0.80979084`**, publish_time `1796633719` (`2026-12-07T08:55:19Z`), age ≈ 0s, price>0, fresh ≤120s → **PASS**.
  - **DOGE** `0xdcef50dd0a4cd2dcc17e45df1676dcb336a11a61c69df7a0299b0150c672d25c`: raw `5071226`, expo `-8`, **`$0.05071226`**, publish_time `1796633720` (`2026-12-07T08:55:20Z`), age ≈ 0s, price>0, fresh ≤120s → **PASS**.
  - **LTC** `0x6e3f3fa8253588df9326580180233eb791e03b443a3ba7a1d892e73874e19a54`: `HTTP 403 Not entitled` → **BLOCKED (external entitlement)**.
- Feed IDs above are the provider's real IDs; they are what a corrected filter must return. No writes, no spends, no key/token printed.

---

## 7. Sub-Agent Skill Execution Audit Table

| Skill | Mechanism | Result |
|---|---|---|
| `rabbit_hole_protocol` | `skill` tool, exact ID (turn 1) | **SUCCESS** — loaded and applied |
| `quality_gate_engineer` | `skill` tool, exact ID (turn 1) | **SUCCESS** — loaded and applied |
| `outcome_verification_engineer` | `skill` tool, exact ID (turn 1) | **SUCCESS** — loaded and applied |
| `live_test_engineer` | `skill` tool, exact ID (turn 1) | **SUCCESS** — loaded and applied |
| `reconciliation_engineer` | `skill` tool, exact ID (turn 1) | **SUCCESS** — loaded and applied |
| `code_review_engineer` | `skill` tool, exact ID (turn 1) | **SUCCESS** — loaded and applied |

**Loaded via `skill` tool:** all six above. **Read from canonical disk path:** none required. **Missing/skipped:** none. **SKILL_DRIFT:** none.

---

## 8. Residual Notes / Next Gate Prerequisites

**Blocking fix list for build-worker:**
1. **Fix F1** in `src/core/pythFeeds.ts` `isExactUsdCryptoMatch` (~`:243-255`): stop requiring `attributes.base`; derive base from `symbol` (`Crypto.<base>/USD`) or rely on the exact `symbol` check. Keep quote/`.RR`/NAV/`asset_type` guards.
2. **Fix F2** test fidelity: change/add a discovery fixture that mirrors the live payload (no `base`, `asset_type: "Crypto"`, `display_symbol`, `description`) so the suite fails if F1 regresses.
3. Re-run `bun run typecheck` + full `bun test` + a live XRP/LTC/DOGE resolve after the fix.

**Non-blocking / external:**
4. LTC entitlement (F3): obtain a key with LTC spot-feed grant, or explicitly accept LTC as unavailable. XRP and DOGE prices are live and fresh.
5. Optional: clamp the freshness window to reject future `publish_time` (F4); adjust the dedup-existing reply text (F5).

**Re-verification after fix (Stage C re-run prerequisites):**
- `bun run typecheck` exit 0; full `bun test` 0 fail; focused new tests green.
- Live `resolvePythUsdFeed` returns real feed IDs for XRP (`ec5d…`), DOGE (`dcef…`) with fresh `publish_time`; LTC either resolves or is explicitly accepted as blocked.
- Prohibited-file audit remains empty; live prices >0 and ≤120s.

**Explicit flags observed this stage:** `PYTH_RESOLVER_TOUCHED=NO`, `SCHEMA_TOUCHED=NO`, `PACKAGE_JSON_TOUCHED=NO`, `MAINNET_BROADCAST=NO`, `BOTS_STARTED=NO`, `RAILWAY_TOUCHED=NO`, `GIT_PUSH=NO`.

**Stage C verdict:** `FAIL` — typecheck, full suite, and guardrails pass, but the live provider smoke proves the new dynamic discovery rejects all real crypto/USD feeds (F1). Not acceptance-ready.

---

## 10. Revision 2 — post-F1 re-verification

**Date:** 2026-12-07
**Scope:** independent re-verification of the fixed tree after the build-worker F1/F2/F5 fix. Same HEAD `68e1833`; working tree only. No commits added; no fixes applied; only this report was edited by the verifier.
**Method:** re-inspected the actual diff/code (not the build-worker narrative), reran all quality gates, and reran the read-only live Hermes smoke against `https://hermes.pyth.network` with the actual `resolvePythUsdFeed` code path.

### 10.1 Gate matrix (Revision 2)

| Gate | Result | Basis |
|---|---|---|
| `bun run typecheck` (`tsc --noEmit`) | **PASS** | exit 0, no diagnostics |
| Full `bun test` (no filter) | **PASS** | **709 pass / 0 fail**, 4360 expect() calls, **22 files**, 3.56s, exit 0 |
| Focused new tests (`pythFeeds` + `pythCreateSpec` + `pythCreatePersist`) | **PASS** | **43 pass / 0 fail**, 217 expect() calls, 3 files, 583ms, exit 0 |
| Prohibited-file / guardrail audit | **PASS** | schema/package/lock/resolver/canonical status+diff empty; no deploy/.env/scripts/e2e artifacts |
| Shortcut audit | **PASS** | no `.only/.skip/todo`, no `as any`/`@ts-ignore`/`@ts-expect-error`/lint-disable in changed+new files; no dangling `parseWagerArgs` |
| **Live Hermes re-run (XRP/DOGE resolve + fresh price; LTC external block)** | **PASS (bounded)** | XRP/DOGE resolve with real IDs and fresh prices; LTC discovery resolves but price 403 → correctly mapped `DISCOVERY_UNAVAILABLE`; LTC classified external BLOCKED (F3) |

Suite grew 702→709 pass (+7 tests) and focus 38→43 (+5 tests); **0 fail**, no regressions.

### 10.2 Exact commands & outputs (Revision 2)

| # | Command | Exit | Output |
|---|---|---|---|
| 1 | `bun run typecheck` | 0 | no diagnostics |
| 2 | `bun test` | 0 | `709 pass`, `0 fail`, `4360 expect() calls`, `Ran 709 tests across 22 files. [3.56s]` |
| 3 | `bun test tests/pythFeeds.test.ts tests/pythCreateSpec.test.ts tests/pythCreatePersist.test.ts` | 0 | `43 pass`, `0 fail`, `217 expect() calls`, 3 files, 583ms |
| 4 | `git status --porcelain` | 0 | 6 modified tracked (`authorityOps`, `discord`, `telegram`, `index`, `tests/phase2.telegram`, `tests/phase3.discord`) + 6 untracked source/test + 6 preserved reports (incl. this Stage C report) |
| 5 | `git status --porcelain src/db/schema.ts package.json bun.lock src/workers/pythResolver.ts src/core/canonical.ts` | 0 | **empty** |
| 6 | `git diff -- <prohibited files>` | 0 | **empty** |
| 7 | `git diff --stat` | 0 | `authorityOps +343`, `discord +43`, `telegram +48`, `index +97/−42`, `phase2.telegram.test +57`, `phase3.discord.test +46`; 6 files, +588/−46 |
| 8 | Live `/tmp/opencode/pyth_live_rev2.ts` (auth + unauth + attrs) | 0 | see §10.3 |

### 10.3 Live evidence (read-only, $0; key present, value redacted)

**Resolve (authenticated real client, cache reset):**
- **XRP** → OK `feedId=0xec5d399846a9209f3fe5881d70aae9268c94339ff9817e8d18ff19fa05eea1c8`, symbol `Crypto.XRP/USD`, base `XRP`, quote `USD`.
- **DOGE** → OK `feedId=0xdcef50dd0a4cd2dcc17e45df1676dcb336a11a61c69df7a0299b0150c672d25c`, symbol `Crypto.DOGE/USD`, base `DOGE`, quote `USD`.
- **LTC** → `FAIL code=DISCOVERY_UNAVAILABLE` (correct mapping — **not** `NO_ACTIVE_FEED`); discovery finds the feed but the price fetch is 403 not-entitled.

**Resolve (unauthenticated client):** all three → `DISCOVERY_UNAVAILABLE` (price endpoint returns 401 without a token, correctly mapped; discovery endpoint itself needs no auth).

**Fresh prices (`getLatestPriceUpdates([feedId], {parsed:true})`, authenticated):**
- **XRP** raw `80842825`, expo `-8`, **usd `$0.80842825`**, publish_time `1796634094` (`2026-12-07T09:01:34Z`), age ≈ -5s (host/Pyth clock skew), price>0, ≤120s → **fresh PASS**.
- **DOGE** raw `5070321`, expo `-8`, **usd `$0.05070321`**, publish_time `1796634094` (`2026-12-07T09:01:34Z`), age ≈ -5s, price>0, ≤120s → **fresh PASS**.
- **LTC** → skipped at resolve; direct endpoint evidence below.

**LTC auth evidence (exact, redacted):**
- discovery (no token): `1` feed, id `6e3f3fa8253588df9326580180233eb791e03b443a3ba7a1d892e73874e19a54`, symbol `Crypto.LTC/USD`.
- price **without** token: `HTTP error! status: 401, body: unauthorized`.
- price **with** token: `HTTP error! status: 403, body: Not entitled: feed 6e3f3fa8253588df9326580180233eb791e03b443a3ba7a1d892e73874e19a54 (no grant accepts this feed (asset type 'crypto', instrument type 'spot'))`.
- **Classification:** external BLOCKED (credential entitlement), correctly surfaced by code as `DISCOVERY_UNAVAILABLE`; not a code failure.

**Live attribute payload vs fixture:** observed and `Object.hasOwnProperty('base') === false`:
`{"asset_type":"Crypto","description":"RIPPLE / US DOLLAR","display_symbol":"XRPUSD","quote_currency":"USD","schedule":"America/New_York;O,O,O,O,O,O,O;","symbol":"Crypto.XRP/USD","min_channel":"real_time"}` (LTC/DOGE analogous). This matches the new `liveMeta(...)` fixture shape exactly (no `base`, `asset_type:"Crypto"`, display/description/schedule/min_channel, `quote_currency:"USD"`, exact `symbol`).

### 10.4 F1 / F2 / F5 closure evidence (from actual code)

- **F1 — CLOSED.** `src/core/pythFeeds.ts` `isExactUsdCryptoMatch` now: `const rawBase = attributes.base;` and `if (rawBase !== undefined && rawBase.toUpperCase() !== ticker) return false;` — missing `base` accepted; present-but-mismatched `base` rejected. Exact `symbol === \`Crypto.${ticker}/USD\`` remains authoritative; `quote === "USD"`, `.RR`/`NAV` (`isNonSpotSymbol` on symbol and present base), and case-insensitive `asset_type` (`asset_type:"Crypto"` → `"crypto"`) guards remain; ambiguity still fails closed (`matches.length > 1` → `AMBIGUOUS_FEED`); caches (positive/negative 300s) and the 120s freshness/price>0 gate are unchanged. Live XRP/DOGE resolve + fresh prices confirm the real-provider path works.
- **F2 — CLOSED.** `tests/pythFeeds.test.ts` adds `liveMeta()` mirroring the real payload (no `base`; `asset_type:"Crypto"`; `description`; `display_symbol`; `quote_currency:"USD"`; `schedule`; `symbol`; `min_channel`) and 5 new asserts: live-shape XRP/DOGE/LTC resolve, present-and-matching base accepted, present-but-mismatched base rejected, `Crypto.XRPX/USD` rejected. A regression requiring `attributes.base` unconditionally would fail the three live-shape tests (base is `undefined`) — so the suite now guards F1.
- **F5 — CLOSED.** `createSuccessMessage()` added to both `telegram.ts` and `discord.ts`: `ok:true && existing:true` → `"Market <shortCode> already exists; this chat joined it."` (or a generic variant); otherwise `"Market creation submitted."`. New-market path unchanged. Covered by new tests in **both** `tests/phase2.telegram.test.ts` (asserts reply contains `already exists`, `not.toContain("Market creation submitted.")`) and `tests/phase3.discord.test.ts` (asserts contains `WGN-ABCD` + `already exists`, `not.toBe("Market creation submitted.")`).

### 10.5 Remaining risks / notes

- **LTC external entitlement (F3):** still blocked with the configured `PYTH_API_KEY` (403). Needs a key with the LTC spot-feed grant, or explicit acceptance of LTC as unavailable. Not a code defect.
- **Freshness clock skew (prior F4):** lightweight; live prices show `publish_time` slightly ahead of host clock (negative `age`), accepted because `nowSecs - publishTime <= maxStalenessSecs` has no lower bound. Non-blocking.
- **Operational prerequisite:** the freshness price call requires `PYTH_API_KEY`; without it, discovery returns `DISCOVERY_UNAVAILABLE` (confirmed unauth). Ensure the deploy environment sets it.
- **Test-harness touch:** `tests/phase3.discord.test.ts` `makeBot` now accepts `configOverrides`/`operatorUserIds`/`createMarket` and builds config via `loadConfig({...MINIMAL_ENV, ...overrides})` (equivalent to the prior `config()` when no overrides). Test-only; no production effect.

### 10.6 Skill execution audit (Revision 2)

| Skill | Mechanism | Result |
|---|---|---|
| `rabbit_hole_protocol` | `skill` tool, exact ID | **SUCCESS** |
| `quality_gate_engineer` | `skill` tool, exact ID | **SUCCESS** |
| `outcome_verification_engineer` | `skill` tool, exact ID | **SUCCESS** |
| `live_test_engineer` | `skill` tool, exact ID | **SUCCESS** |
| `reconciliation_engineer` | `skill` tool, exact ID | **SUCCESS** |
| `code_review_engineer` | `skill` tool, exact ID | **SUCCESS** |

All six loaded via the `skill` tool with exact IDs; no denials, no disk fallback, **SKILL_DRIFT: none**. **Missing/skipped:** none.

### 10.7 Flags (Revision 2)

`PYTH_RESOLVER_TOUCHED=NO` · `SCHEMA_TOUCHED=NO` · `PACKAGE_JSON_TOUCHED=NO` · `MAINNET_BROADCAST=NO` · `BOTS_STARTED=NO` · `RAILWAY_TOUCHED=NO` · `GIT_PUSH=NO`

### 10.8 Revision 2 gate status

**`STAGE_C_GATE: PASS` (bounded).**
Basis: typecheck clean; full suite 709/709 pass with zero regressions; prohibited-file/shortcut audit clean; XRP and DOGE resolve live with real feed IDs and fresh, positive prices; LTC discovery resolves and its price-entitlement 403 is correctly mapped to `DISCOVERY_UNAVAILABLE` and classified as an external BLOCKED limitation, not a code defect. F1/F2/F5 are CLOSED with regression tests. This PASS is bounded to the tested scope and does not certify overall task completion; overall acceptance remains the orchestrator's authority. Residual: LTC entitlement is externally BLOCKED pending a key with LTC grant or explicit acceptance.
