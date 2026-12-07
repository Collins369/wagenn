# Phase 7 — Dynamic Pyth Hermes USD Feed Discovery: Final Orchestrator Report

**Project:** Wagenn (`/home/xion/wagenn`)
**Date:** 2026-12-07
**Phase:** 7
**Author of record:** Flash-Orchestrator
**Evidence basis:** `arch-worker` read-only investigation; `build-worker` implementation + fix cycle; `test-worker` independent Stage C verification/re-verification; orchestrator final git/prohibited-path reconciliation.
**Persisted stage reports:** `docs/reports/phase_7_stage_a_report.md`, `docs/reports/phase_7_stage_b_report.md`, `docs/reports/phase_7_stage_c_report.md`.

## 1. Scope & Gate Status

**Objective:** Make `/create PRICE_PYTH <asset> <ABOVE|BELOW> <strike> <YYYY-MM-DD>` create auto-resolving Pyth markets for active Pyth crypto/USD tickers via dynamic Hermes discovery, deterministic canonical-hash dedup, and gated Postgres persistence.

**Scope expansion (user-approved):** Stage A proved the existing `/create` path was a non-persisting on-chain stub with no strike parsing, no canonical dedup, and no `markets` insert. The user explicitly approved full end-to-end implementation. This was not a discovery-only change.

**Overall status: `PARTIAL`** — implementation and all local gates are PASS; XRP and DOGE live-resolve with fresh prices; **LTC is externally BLOCKED** by Hermes API-key entitlement (403 with key, 401 without), correctly surfaced as `DISCOVERY_UNAVAILABLE`. The “any active ticker” acceptance criterion is therefore not proven for LTC. No known code defect remains.

**Guardrails honored:** no `src/db/schema.ts`, `package.json`, `bun.lock`, `src/workers/pythResolver.ts`, or `src/core/canonical.ts` changes; no `.env`/Railway changes; no mainnet broadcast; no bot start; no `bun run e2e:canary`; no `git push`. HEAD remains `68e1833`; `origin/main...HEAD = 0 0`.

## 2. Task Breakdown & Exact Files Changed

**Tracked code modifications, independently verified state (`git diff --stat` before documentation-only updates):**
```text
 src/bots/authorityOps.ts      | 343 ++++++++++++++++++++++++++++++++++++++++++
 src/bots/discord.ts           |  43 +++++-
 src/bots/telegram.ts          |  48 +++++-
 src/index.ts                  |  97 +++++++-----
 tests/phase2.telegram.test.ts |  57 +++++++
 tests/phase3.discord.test.ts  |  46 +++++-
 6 files changed, 588 insertions(+), 46 deletions(-)
```

**Final documentation-only addition to the tracked diff (memory append):**
```text
 docs/wagenn_build_memory.md | 43 ++++++
 7 files changed, 631 insertions(+), 46 deletions(-)
```

**New source/test files (untracked):**
- `src/core/pythFeeds.ts` — ticker/feed-id normalization; static SOL/BTC/ETH fast path (zero network); Hermes discovery; positive/negative 300s caches; strict exact-symbol filter; 120s freshness + price>0 gate; typed `PythFeedUnavailableError`.
- `src/core/pythCreateSpec.ts` — `PRICE_PYTH` parsing, strike→e6 with sub-$0.000001 rejection, date/expiry sanity.
- `tests/pythFeeds.test.ts` — discovery, cache, staleness, lookalike, normalization, real-live-payload regression.
- `tests/pythCreateSpec.test.ts` — strike/spec/date/canonical determinism.
- `tests/pythCreatePersist.test.ts` — canonical dedup across chats, persistence gating, simulation no-write, error propagation.

**Docs:**
- New: `docs/reports/phase_7_stage_a_report.md`, `phase_7_stage_b_report.md`, `phase_7_stage_c_report.md`, `phase_7_report.md`.
- Updated: `docs/wagenn_build_memory.md` (append-only Phase 7 entry).
- Preserved untouched: pre-existing untracked `docs/reports/phase_5_*` and historical `phase_1_report.md`.

**Key wiring:**
- `src/index.ts` — threads `db`/platform into `createTelegramAuthorityOps`; routes both bots through the shared create orchestrator; removed obsolete `parseWagerArgs`.
- `src/bots/authorityOps.ts` — `createPythMarketFromSpec`: parse → resolve feed → canonical hash → existing-market dedup → on-chain create → persist only on `sent === true && signature` → syndication upsert.
- `src/bots/telegram.ts` / `discord.ts` — typed failure messages, `chatId` context, distinct existing-market success message.

**Prohibited paths:** empty status/diff for `src/db/schema.ts`, `package.json`, `bun.lock`, `src/workers/pythResolver.ts`, `src/core/canonical.ts`.

## 3. Grounded Findings / Decisions / Closed Defects

### Decisions
1. Store `pyth_feed_id` as `0x` + lowercase 64-hex; canonical hashing strips the prefix, so dedup is stable.
2. Static fast path for SOL/BTC/ETH returns synchronously with zero client/network calls. It is built from locked config constants, not full env validation; an env override of SOL/BTC feed IDs does not alter the fast path (documented residual).
3. Dynamic discovery normalizes ticker (`$`/case/`^[A-Z0-9]{1,12}$`), checks positive cache → 300s negative cache → `getPriceFeeds({query, assetType:"crypto"})` → strict filter → one `getLatestPriceUpdates([id], {parsed:true})` freshness call. Transport/auth failures are not negative-cached.
4. Strict filter fails closed on 0 matches (`NO_ACTIVE_FEED`) and >1 exact match (`AMBIGUOUS_FEED`), rejecting `.RR`, NAV/wrapped, non-USD, and non-crypto feeds.
5. Canonical dedup occurs before on-chain create; existing canonical asks reuse the market and add a syndication, never a second on-chain market.
6. Persistence is gated on a real send (`sent === true` AND non-null signature); simulated creates write nothing and do not claim success.
7. Sub-$0.000001 strikes are rejected; `0.000001` → `1n`; >6 fractional digits are rejected, not truncated.
8. F5 messaging: dedup-existing replies `Market <CODE> already exists; this chat joined it.`; new creates still reply `Market creation submitted.`

### Findings and dispositions
| ID | Finding | Disposition |
|---|---|---|
| C1 | Arch investigation proved the existing PRICE_PYTH create flow was a non-persisting stub; canonical dedup/persistence never existed. | **CLOSED** — user explicitly approved full scope expansion; full flow implemented and independently verified. |
| F1 | Live Hermes metadata omits `attributes.base`; strict filter rejected all dynamic tickers; test fixtures fabricated `base`. | **CLOSED** — filter now accepts missing `base`, still rejects present-but-mismatched base, exact `Crypto.<TICKER>/USD` remains authoritative; real-payload fixture + live XRP/DOGE prove it. |
| F2 | Test-fidelity gap (fabricated `base`) let 702 tests pass while live discovery was broken. | **CLOSED** — `liveMeta()` fixture mirrors the real payload (no `base`, `asset_type:"Crypto"`, `display_symbol`, `description`, `schedule`, `min_channel`); 5 regression tests. |
| F3 | LTC price endpoint: 403 with key (`Not entitled … no grant accepts this feed`), 401 without token. | **BLOCKED (external)** — code correctly maps to `DISCOVERY_UNAVAILABLE`; requires an LTC-entitled key or explicit acceptance of LTC unavailability. |
| F4 | Freshness accepts slightly-future `publish_time` (≈−5s clock skew). | **CLOSED** — within the specified 120s window; no lower clamp added because it could reject legitimate fresh updates. |
| F5 | Dedup-existing path replied “Market creation submitted.” though nothing was created. | **CLOSED** — distinct existing-market message in both Telegram and Discord, tested in both bot suites. |
| Prefix normalization | Arch-worker proved no `pythResolver.ts` prefix/case bug. | **CLOSED** — resolver untouched as required. |

## 4. Exact Verification Commands & Observed Outputs

All commands run from `/home/xion/wagenn` by the independent `test-worker` on the final re-verified tree (Bun 1.4.5).

| Command | Exit | Observed output |
|---|---:|---|
| `bun run typecheck` (`tsc --noEmit`) | 0 | No diagnostics. |
| `bun test` (full, no filter) | 0 | **709 pass, 0 fail**, 4,360 expect() calls, **22 files**, **3.56s**. |
| `bun test tests/pythFeeds.test.ts tests/pythCreateSpec.test.ts tests/pythCreatePersist.test.ts` | 0 | **43 pass, 0 fail**, 217 expect() calls, 3 files, 583ms. |
| `git status --porcelain` | 0 | Verification-time snapshot: 6 tracked modifications + 5 new source/test files + 6 reports. Final docs-inclusive status below. |
| `git status --porcelain src/db/schema.ts package.json bun.lock src/workers/pythResolver.ts src/core/canonical.ts` | 0 | **empty** (prohibited files untouched). |
| `git diff -- <prohibited paths>` | 0 | **empty**. |
| `git diff --stat` | 0 | Code-only verified state: 6 files, +588/−46. Final docs-inclusive worktree: 7 files, +631/−46 (memory append included). |
| `git rev-list --left-right --count origin/main...HEAD` | 0 | `0 0` (no push/commits). |

**Full `git status --porcelain` (orchestrator final reconciliation, docs included):**
```text
 M docs/wagenn_build_memory.md
 M src/bots/authorityOps.ts
 M src/bots/discord.ts
 M src/bots/telegram.ts
 M src/index.ts
 M tests/phase2.telegram.test.ts
 M tests/phase3.discord.test.ts
?? docs/reports/phase_5_recovery_report.md
?? docs/reports/phase_5_stage_b_report.md
?? docs/reports/phase_5_stage_c_report.md
?? docs/reports/phase_7_report.md
?? docs/reports/phase_7_stage_a_report.md
?? docs/reports/phase_7_stage_b_report.md
?? docs/reports/phase_7_stage_c_report.md
?? src/core/pythCreateSpec.ts
?? src/core/pythFeeds.ts
?? tests/pythCreatePersist.test.ts
?? tests/pythCreateSpec.test.ts
?? tests/pythFeeds.test.ts
```
The code/test results above were produced before the documentation-only memory/report writes; those docs do not affect typecheck/test outcomes.

### Live read-only Hermes evidence (independent re-run, $0, key redacted)
| Ticker | Resolved feed ID | Symbol | Live price | publish_time / age | Result |
|---|---|---|---|---|---|
| XRP | `0xec5d399846a9209f3fe5881d70aae9268c94339ff9817e8d18ff19fa05eea1c8` | `Crypto.XRP/USD` | `$0.80842825` | `1796634094` (2026-12-07T09:01:34Z), ≈−5s | **PASS** (fresh, >0) |
| DOGE | `0xdcef50dd0a4cd2dcc17e45df1676dcb336a11a61c69df7a0299b0150c672d25c` | `Crypto.DOGE/USD` | `$0.05070321` | `1796634094`, ≈−5s | **PASS** (fresh, >0) |
| LTC | `0x6e3f3fa8253588df9326580180233eb791e03b443a3ba7a1d892e73874e19a54` | `Crypto.LTC/USD` | unavailable | price endpoint 403 with key / 401 without | **BLOCKED external**; code returns `DISCOVERY_UNAVAILABLE` |

Live attributes confirmed the actual Hermes shape has **no `base` key**: `{"asset_type":"Crypto","description":"RIPPLE / US DOLLAR","display_symbol":"XRPUSD","quote_currency":"USD","schedule":"America/New_York;O,O,O,O,O,O,O;","symbol":"Crypto.XRP/USD","min_channel":"real_time"}`. The new fixture matches this shape. Note: XRP/DOGE ages were ≈−5s at observation due to host/Pyth clock skew; both are within the 120s freshness gate.

## 5. Sub-Agent Skill Execution Audit Table

| Worker / skill | Mechanism | Result |
|---|---|---|
| arch-worker — `rabbit_hole_protocol` | `skill` tool | SUCCESS |
| arch-worker — `repository_investigator` | `skill` tool | SUCCESS |
| arch-worker — `implementation_blueprinter` | `skill` tool | SUCCESS |
| arch-worker — `provider_integration_builder` | `skill` tool denied twice; canonical file fallback | SUCCESS via fallback; **SKILL_DRIFT** |
| arch-worker — reconciliation follow-up (`rabbit_hole_protocol`, `repository_investigator`) | `skill` tool | SUCCESS |
| build-worker — `rabbit_hole_protocol`, `vertical_slice_builder`, `provider_integration_builder`, `concurrency_state_engineer` | `skill` tool | SUCCESS |
| build-worker — `unit_test_engineer` | `skill` tool denied twice; canonical `skills/tests/unit_test_engineer.md` fallback | SUCCESS via fallback; **SKILL_DRIFT** (lives under `tests/`, not `build/`) |
| test-worker — `rabbit_hole_protocol`, `quality_gate_engineer`, `outcome_verification_engineer`, `live_test_engineer`, `reconciliation_engineer`, `code_review_engineer` | `skill` tool | SUCCESS; no SKILL_DRIFT |
| orchestrator — `rabbit_hole_protocol`, `build_memory_keeper` | `skill` tool | SUCCESS |

**Loaded via `skill` tool:** all rows above except the two disclosed fallbacks.
**Read from canonical disk path after denial:** `provider_integration_builder`, `unit_test_engineer`.
**Missing/skipped:** none silently; both skill-tool denials are disclosed SKILL_DRIFT.

## 6. Residual Notes / Next Gate Prerequisites

1. **LTC external entitlement (`BLOCKED`, not code):** the configured `PYTH_API_KEY` lacks the LTC spot-feed grant. Smallest continuation: provision a key with LTC entitlement, or explicitly accept LTC as unavailable. Then re-run the live LTC resolve; no code change is expected.
2. **Operational prerequisite:** the freshness price endpoint requires `PYTH_API_KEY`; without it, dynamic discovery returns `DISCOVERY_UNAVAILABLE`. Ensure the deployment environment sets it. Static SOL/BTC/ETH do not need it.
3. **Real Postgres integration not exercised:** dedup/race behavior is unit-tested against a Drizzle-shaped fake; unique constraints were verified against the read-only schema, not a live DB transaction. No DB was modified.
4. **On-chain orphan race (residual, low):** two concurrent creates that pass the dedup pre-check can each submit `initializeMarket`; the DB unique constraint prevents duplicate rows but not duplicate on-chain markets. Monitor/log.
5. **DB insert failure after a real on-chain send** returns `FAILED` (no false success) but leaves an unrecorded on-chain market for operator reconciliation.
6. **Static fast-path env override:** SOL/BTC/ETH static map uses locked constants; an env override of the SOL/BTC feed ID does not alter the fast path. Documented residual.
7. **No git push, no Railway deploy, no mainnet broadcast, no bots started.** Working tree remains uncommitted on `main` at `68e1833`.

## 7. Final Verdict

**Overall Phase 7 status: `PARTIAL`.** The feature is implemented, local quality gates are 100% green, and XRP/DOGE dynamic discovery is independently proven live. LTC's live price check is `BLOCKED` by external Hermes credential entitlement, so the “ANY active ticker” acceptance criterion is not fully proven. There is no known unresolved code defect in the tested scope. No push/deploy/spend was performed.
