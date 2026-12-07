# Phase 7 Stage B — Dynamic Pyth Hermes USD Feed Discovery: Implementation

**Project:** Wagenn (`/home/xion/wagenn`)
**Date:** 2026-12-07
**Phase:** 7
**Stage:** B — implementation + focused validation (independent verification pending)
**Author of record:** build-worker
**Approved basis:** `docs/reports/phase_7_stage_a_report.md` (arch-worker evidence; user explicitly approved full scope)

## 1. Scope & Gate Status

**Objective:** Make `/create PRICE_PYTH <asset> <ABOVE|BELOW> <strike> <YYYY-MM-DD>`
create auto-resolving Pyth markets for any active Pyth crypto/USD ticker, with
dynamic Hermes discovery, canonical-hash dedup, and gated Postgres persistence.

**Stage B gate status: PASS (bounded), independent verification pending.**
- Implementation of the approved spec is complete for the files listed in §2.
- Focused, relevant test suites run green (exact counts in §4).
- `bun run typecheck` is clean.
- Full `bun test` was intentionally NOT run as final verification (test-worker
  owns that), and NO live Hermes/DB/mainnet call was made.

**Constraints honored:**
- Only `/home/xion/wagenn` inspected/modified.
- `src/db/schema.ts`, `package.json`, `bun.lock`, `src/workers/pythResolver.ts`,
  `src/core/canonical.ts` untouched (git audit in §4).
- No mainnet broadcast, no `e2e:canary`, no bot start, no Telegram/Discord live
  send, no Railway change, no `git push`, no `.env` read.
- Pre-existing untracked `phase_5_*` reports and `phase_7_stage_a_report.md`
  preserved; Stage A report not overwritten.
- No new dependencies; `@pythnetwork/hermes-client@3.1.0` reused.

## 2. Task Breakdown & Exact Files Changed

**New files:**
| File | Purpose |
|---|---|
| `src/core/pythFeeds.ts` (414 lines) | Ticker/feed-id normalization, static SOL/BTC/ETH fast path, Hermes discovery with strict filter, positive + negative caches, 120s freshness gate, typed `PythFeedUnavailableError`. |
| `src/core/pythCreateSpec.ts` (176 lines) | `parseStrikeToE6`, `parsePythCreateSpec`, strict date validation via existing `assertExpirySanity`, `PythCreateSpecError`. |
| `tests/pythFeeds.test.ts` (433 lines) | Discovery/cache/staleness/lookalike/normalization/transport tests. |
| `tests/pythCreateSpec.test.ts` (177 lines) | Strike/spec/date/canonical-determinism tests. |
| `tests/pythCreatePersist.test.ts` (486 lines) | Orchestration, dedup-across-chats, simulation guard, unsupported-ticker, canonical-dedup, error propagation. |

**Modified files:**
| File | Change |
|---|---|
| `src/bots/authorityOps.ts` (+343) | Added `createPythMarketFromSpec` orchestrator + `CreatePythMarketResult`, `upsertPythSyndication`. |
| `src/index.ts` (+97/−42 net) | `createTelegramAuthorityOps` now threads `db` + `platform`; routes both bots through the orchestrator; removed obsolete `parseWagerArgs`/`ParsedWagerArgs`. |
| `src/bots/telegram.ts` (+25) | `/create` passes chat/platform context and maps typed failure message. |
| `src/bots/discord.ts` (+20) | `/create` passes chat context (optional `chatId` added to request type) and maps typed failure message. |
| `tests/phase2.telegram.test.ts` (+27) | Added one test proving the exact unsupported-feed message at the bot layer. |

## 3. Grounded Findings / Decisions / Closed Defects

### Implementation decisions

1. **Static fast path uses locked config constants, not `getConfig()`.**
   `STATIC_USD_FEEDS` is built from `config.PYTH_SOL_USD_FEED_ID`,
   `config.PYTH_BTC_USD_FEED_ID` (both exported mainnet constants) plus a new
   module-local `PYTH_ETH_USD_FEED_ID`. Rationale: keeps the fast path
   side-effect free and independent of full-env validation (which would require
   `DATABASE_URL`, RPC URLs, etc.). Defaults match the env-transform defaults.
   *Deviation note:* an operator env override of the SOL/BTC feed id would not
   alter the static map. This is acceptable because those are documented locked
   mainnet constants; noted as a residual.
2. **Discovery client is lazy and injectable.** `resolvePythUsdFeed(ticker,
   { client?, nowSecs?, maxStalenessSecs? })`; the real `HermesClient` is
   constructed only on a dynamic cache-miss with no injected client
   (`timeout: 4000`, `httpRetries: 1`, `accessToken` when `PYTH_API_KEY` set).
3. **Caches keyed by normalized ticker.** Positive TTL and negative TTL are both
   300s. Transport/auth/timeout failures (`DISCOVERY_UNAVAILABLE`) are never
   negative-cached, so a transient outage cannot poison discovery.
4. **Strict filter fails closed.** Exact `base` (uppercased), exact
   `quote_currency === "USD"`, exact `symbol === "Crypto.<TICKER>/USD"`
   (case-sensitive literal per spec), rejection of `.RR`/`NAV`/non-crypto
   `asset_type`. 0 matches → `NO_ACTIVE_FEED`; >1 → `AMBIGUOUS_FEED`; never
   guesses. Stale/zero-price → `NO_ACTIVE_FEED` + negative cache.
5. **Sub-$0.000001 strike rejection and no silent truncation** in
   `parseStrikeToE6`: regex enforces ≤6 fractional digits; `e6 < 1n` rejected.
6. **Canonical dedup before on-chain create.** `computePythCanonicalHash` is fed
   the normalized asset (`$XRP`/`xrp` → `XRP`) and normalized feed id, so both
   forms hash identically. Existing row → reuse + upsert syndication; no second
   on-chain create.
7. **Persistence is gated on a real send.** Postgres writes only when
   `result.sent === true` AND `signature` is non-null; otherwise `SIMULATED`
   with message `Market creation simulated; no market was persisted.` and zero
   writes.
8. **Race backstop.** Insert uses
   `onConflictDoNothing({ target: markets.canonicalHash }).returning(...)`; an
   empty return triggers a re-select by canonical hash and is treated as
   existing. Syndication upsert targets the real unique
   `(market_pda, platform, chat_id)` index.
9. **`OperatorDisabledError` preserved.** `src/index.ts` still throws it before
   any parse/network when `AUTHORITY_OPS_ENABLED=false`; the orchestrator
   rethrows it unchanged from `createMarketWithAuthority` so bot disabled-path
   replies are unchanged.
10. **No schema/package/resolver/canonical changes.** All columns
    (`canonical_hash`, `pyth_feed_id`, `price_operator`, `strike_price_e6`,
    `expiry_ts`, syndication unique index) already existed.

### Findings disposition

- **F7 (canonical `$` normalization):** `CLOSED` — parser normalizes the ticker
  before hashing; tested (`xrp` vs `$XRP` identical hash, one market row).
- **F8 (persistence gating):** `CLOSED` — simulated create writes nothing;
  tested.
- **F1 (no persistence path):** addressed by the new orchestrator; bot-level
  end-to-end still requires Stage C independent verification.
- **Live Hermes attribute-key verification (`symbol`/`base`/`quote_currency`/
  `asset_type` exact values):** `DEFERRED` to Stage C — no live call performed
  here. The strict filter is deliberately NOT loosened pre-emptively.
- **Real Postgres unique-constraint behavior:** modeled with an in-memory
  Drizzle-shaped fake; `DEFERRED` to integration/test-worker verification.

## 4. Exact Verification Commands & Observed Outputs

All commands run from `/home/xion/wagenn`.

| Command | Exit | Observed output |
|---|---|---|
| `bun test tests/pythFeeds.test.ts tests/pythCreateSpec.test.ts tests/pythCreatePersist.test.ts tests/phase2.telegram.test.ts tests/phase3.discord.test.ts` | 0 | `165 pass`, `0 fail`, `741 expect() calls`, 5 files, 2.23s |
| `bun test tests/phase3.resolve.test.ts tests/phase3_5.linking.test.ts tests/phase4.launch.test.ts` | 0 | `71 pass`, `0 fail`, `268 expect() calls`, 3 files, 3.46s |
| `bun run typecheck` (`tsc --noEmit`) | 0 | No diagnostics |
| `git status --porcelain` | 0 | 5 tracked modifications + 5 new untracked source/test files + 4 preserved untracked docs (`phase_5_*`, `phase_7_stage_a_report.md`) |
| `git status --porcelain src/db/schema.ts package.json bun.lock src/workers/pythResolver.ts src/core/canonical.ts` | 0 | **empty** (prohibited files untouched) |
| `git diff --stat` | 0 | `authorityOps.ts +343`, `discord.ts +20/−... `, `telegram.ts +25`, `index.ts +97/−42`, `phase2.telegram.test.ts +27` |

**Not run (by design):** full `bun test` (test-worker owns independent
verification), `bun run e2e:canary`, any live Hermes/DB/RPC call, bot start,
deploy, push.

## 5. Sub-Agent Skill Execution Audit Table

| Skill | Mechanism attempted | Result |
|---|---|---|
| `rabbit_hole_protocol` | `skill` tool, exact ID | **SUCCESS** — loaded and applied. |
| `vertical_slice_builder` | `skill` tool, exact ID | **SUCCESS** — loaded and applied. |
| `provider_integration_builder` | `skill` tool, exact ID | **SUCCESS** — loaded and applied. |
| `unit_test_engineer` | `skill` tool, exact ID (attempt 1) | **DENIED** (`permission.rejected`). |
| `unit_test_engineer` | `skill` tool, exact ID retry (attempt 2) | **DENIED** (`permission.rejected`). |
| `unit_test_engineer` | canonical disk read: `.../skills/build/unit_test_engineer.md` | **NOT FOUND** (file does not live under `build/`). |
| `unit_test_engineer` | canonical disk read: `/home/xion/opencode/skillset/engineer/skills/tests/unit_test_engineer.md` | **SUCCESS** via fallback — read and applied. **SKILL_DRIFT** flagged. |
| `concurrency_state_engineer` | `skill` tool, exact ID | **SUCCESS** — loaded and applied (informed the canonical-dedup + unique-constraint + re-select design). |

**Loaded via `skill` tool:** `rabbit_hole_protocol`, `vertical_slice_builder`,
`provider_integration_builder`, `concurrency_state_engineer`.
**Read from canonical disk path after denial:** `unit_test_engineer` (also
flagged: it lives under `skills/tests/`, not `skills/build/`).
**Missing/skipped:** none silently; `unit_test_engineer` skill-tool path is a
disclosed SKILL_DRIFT.

## 6. Residual Notes / Next Gate Prerequisites

**Residual risks / limitations:**
1. **Live Hermes attribute shape is unverified.** The strict filter requires
   `attributes.base`, `attributes.quote_currency`, `attributes.symbol ===
   "Crypto.<TICKER>/USD"`, and (when present) `asset_type === "crypto"`. Stage C
   must perform a read-only live lookup for XRP/LTC/DOGE and report the actual
   values. If the provider differs (e.g. symbol casing), do NOT silently loosen
   the check — decide explicitly.
2. **Real Postgres constraint behavior is modeled, not exercised.** Dedup/race
   correctness was tested against an in-memory Drizzle-shaped fake; the unique
   indexes (`markets.canonical_hash`, `group_syndications(market_pda, platform,
   chat_id)`) must be confirmed by integration/test-worker against a real DB.
3. **On-chain orphan race (residual, pre-existing class).** Two concurrent
   creates that both pass the pre-check can each submit `initializeMarket`; the
   DB unique constraint + re-select prevents duplicate rows but not duplicate
   on-chain markets. Unchanged by this stage; monitor/log recommended.
4. **Static-map env override.** As noted in §3.1, the static SOL/BTC/ETH map is
   built from locked constants; an env override of `PYTH_SOL_USD_FEED_ID` /
   `PYTH_BTC_USD_FEED_ID` would not change the fast path.
5. **DB insert failure after on-chain send** returns `FAILED` (does not claim
   success) but leaves the on-chain market unrecorded by design; operator
   reconciliation is required.
6. **`chatId` fallback `"unknown"`** in the index wrapper exists only for
   pathological inputs; both bot handlers always pass a concrete chat id.

**What test-worker must independently verify (Stage C):**
- Full `bun test` at 100% pass with zero regressions.
- `bun run typecheck` clean on the final tree.
- Read-only live Hermes lookup for XRP/LTC/DOGE (feed id + fresh price) and
  confirmation of the `attributes` keys.
- `git status` / `git diff --stat` confirming `src/db/schema.ts`,
  `package.json`, `bun.lock`, `src/workers/pythResolver.ts`, `src/core/canonical.ts`
  untouched.
- No `bun run e2e:canary`, no bot start, no broadcast, no deploy, no push.

**Stage B verdict:** `PASS` — bounded to the approved implementation and focused,
offline validation. Independent full-suite and live-provider verification remain
`PENDING` under Stage C.

---

## Revision 2 — Stage C F1/F2 fix (fix cycle 1)

**Date:** 2026-12-07
**Trigger:** `docs/reports/phase_7_stage_c_report.md` (`STAGE_C_GATE: FAIL`).
**Author:** build-worker (fix cycle, not the independent verifier).

### Gate status after fix cycle

- **F1 (BLOCKING): CLOSED** — root cause confirmed and corrected; live XRP/DOGE
  now resolve through the real path.
- **F2 (test fidelity): CLOSED** — real-payload fixture + regression tests added.
- **F5 (dedup-existing reply): CLOSED** — both bots now report the canonical
  market already exists instead of claiming a new create.
- **F4 (future publish_time): NO CHANGE (accepted)** — benign ±1–2s clock skew
  inside the 120s window; a lower clamp risks rejecting legitimate fresh updates.
- **F3 / LTC entitlement: BLOCKED (external)** — with-key 403 "Not entitled";
  no-key 401. Auth behavior intentionally unchanged.

### Files changed in this fix cycle

Modified (tracked):
- `src/core/pythFeeds.ts` (untracked file; 421 lines) — `isExactUsdCryptoMatch`
  no longer requires `attributes.base`; a present `base` must still match.
- `src/bots/telegram.ts` (+21 over Rev 1) — added `createSuccessMessage`; dedup
  hit replies "Market … already exists; this chat joined it."
- `src/bots/discord.ts` (+23 over Rev 1) — same `createSuccessMessage` behavior.
- `tests/pythFeeds.test.ts` (untracked; 515 lines) — live-shaped fixture +
  F1 regression tests + split base-mismatch tests.
- `tests/pythCreatePersist.test.ts` (untracked; 489 lines) — XRP feed client
  updated to real-shaped attributes (no `base`, `asset_type: "Crypto"`).
- `tests/phase2.telegram.test.ts` (+30 over Rev 1) — dedup-existing message test.
- `tests/phase3.discord.test.ts` (+46) — dedup-existing message test + harness
  options (`configOverrides`, `operatorUserIds`, `createMarket`).

Tracked diff stat for Rev 1 + Rev 2 combined:
```
 src/bots/authorityOps.ts      | 343 ++++++++++++++++++++++++++++++++++++++++++
 src/bots/discord.ts           |  43 +++++-
 src/bots/telegram.ts          |  48 +++++-
 src/index.ts                  |  97 +++++++-----
 tests/phase2.telegram.test.ts |  57 +++++++
 tests/phase3.discord.test.ts  |  46 +++++-
 6 files changed, 588 insertions(+), 46 deletions(-)
```

### F1 root cause & fix location

- **Cause (PROVEN):** live Hermes `/v2/price_feeds` omits `attributes.base`
  (observed keys: `asset_type, description, display_symbol, quote_currency,
  schedule, symbol, min_channel`). The old filter computed
  `base = attributes.base?.toUpperCase()` and rejected when `base !== ticker`,
  so every dynamic ticker failed `NO_ACTIVE_FEED`.
- **Fix:** `isExactUsdCryptoMatch` in `src/core/pythFeeds.ts` now treats `base`
  as optional. If present, `rawBase.toUpperCase() !== ticker` → reject. The
  authoritative base/quote check is the exact `symbol === "Crypto.<TICKER>/USD"`
  (case-sensitive literal). `quote_currency === "USD"`, `.RR`/NAV rejection,
  `asset_type` lowercased `"crypto"` (live `"Crypto"` → `"crypto"`), ambiguity
  fail-closed, caches, and freshness are unchanged.

### F2 real-payload fixture & tests

- Added `liveMeta(id, ticker)` in `tests/pythFeeds.test.ts` mirroring the live
  attribute set (`asset_type: "Crypto"`, `description`, `display_symbol`,
  `quote_currency: "USD"`, `schedule`, `symbol`, `min_channel`; **no** `base`).
- Regression tests resolve XRP, DOGE, and LTC from that payload; they fail if
  `base` is required again.
- Separate tests prove: a present-but-mismatched `base` is rejected even when
  `symbol` matches, and a symbol base mismatch (`Crypto.XRPX/USD` for XRP) is
  rejected.
- `tests/pythCreatePersist.test.ts` XRP discovery fixture updated to the same
  real shape.

### F5 disposition (CLOSED)

Both `handleCreateCommand` paths now call `createSuccessMessage(result)`:
on `{ ok: true, existing: true, shortCode }` they reply
`Market <CODE> already exists; this chat joined it.`; otherwise they keep
"Market creation submitted." Legacy/injected `{}` results still map to the old
message. Tested in both Telegram and Discord.

### LTC entitlement probe (read-only, $0)

Exact result (key redacted), real LTC id
`0x6e3f3fa8…74e19a54`:
- `getLatestPriceUpdates([LTC_ID], { parsed: true })` **with configured key** →
  `FAIL status=403`, body: `Not entitled: feed 6e3f3fa8… (no grant accepts this
  feed (asset type 'crypto', instrument type 'spot'))`.
- Same call **without accessToken** → `FAIL status=401`, body `unauthorized`.

Per instruction: unauthenticated does NOT work, so **no auth behavior changed**.
LTC remains **BLOCKED (external entitlement)** — it needs a key with an LTC
spot grant. Discovery for LTC still succeeds; only the freshness price fetch is
entitled-blocked (resolve returns `DISCOVERY_UNAVAILABLE`, not
`NO_ACTIVE_FEED`).

### Live read-only smoke after F1 fix (real `resolvePythUsdFeed`, cache reset)

| Ticker | Result | feed id | price | publish_time / age |
|---|---|---|---|---|
| XRP | **OK** | `0xec5d399846a9209f3fe5881d70aae9268c94339ff9817e8d18ff19fa05eea1c8` | `$0.80895041` (raw `80895041`, expo −8) | `1796633969`, age `0s` |
| DOGE | **OK** | `0xdcef50dd0a4cd2dcc17e45df1676dcb336a11a61c69df7a0299b0150c672d25c` | `$0.05062232` (raw `5062232`, expo −8) | `1796633971`, age `0s` |
| LTC | **BLOCKED (external 403)** | discovery finds `0x6e3f3fa8…` | price fetch `403 Not entitled` | resolve → `DISCOVERY_UNAVAILABLE` |

### Exact commands & observed outputs (this fix cycle)

| Command | Exit | Output |
|---|---|---|
| `bun run typecheck` (`tsc --noEmit`) | 0 | no diagnostics |
| `bun test tests/pythFeeds.test.ts tests/pythCreateSpec.test.ts tests/pythCreatePersist.test.ts tests/phase2.telegram.test.ts tests/phase3.discord.test.ts` | 0 | **172 pass**, `0 fail`, `760 expect() calls`, 5 files, 1.11s |
| `bun run /tmp/opencode/pyth_fix_probe.ts` (real client, read-only) | 0 | see live table + LTC probe above |
| `git status --porcelain src/db/schema.ts package.json bun.lock src/workers/pythResolver.ts src/core/canonical.ts` | 0 | **empty** |

**Not run (by design):** full `bun test` (test-worker re-runs), `e2e:canary`, bot
start, broadcast, deploy, push.

### Skill telemetry (this turn)

- `rabbit_hole_protocol` — `skill` tool: **SUCCESS**.
- `provider_integration_builder` — `skill` tool: **SUCCESS**.
- `unit_test_engineer` — `skill` tool **DENIED** (attempt 1) and **DENIED**
  (retry); loaded canonical `/home/xion/opencode/skillset/engineer/skills/tests/unit_test_engineer.md` via disk fallback: **SUCCESS**. **SKILL_DRIFT flagged.**

### Residual risks / next gate

1. LTC is externally blocked (needs an entitled key); XRP/DOGE live-resolve.
2. Real Postgres unique-constraint/race behavior still modeled by an in-memory
   fake; integration/test-worker should confirm against a real DB.
3. On-chain orphan race on concurrent creates remains (pre-existing class).
4. Stage C must re-run full `bun test` + typecheck and independently re-verify the
   live XRP/DOGE resolution and LTC blocked status.

**Fix-cycle verdict:** `READY_FOR_STAGE_C_RERUN` — F1/F2/F5 closed with live
XRP/DOGE evidence; LTC documented as external BLOCKED. Independent re-run owns
the final gate.
