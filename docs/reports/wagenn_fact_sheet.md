# Wagenn — Code-Verified Technical Fact Sheet

**Snapshot:** `/home/xion/wagenn`, branch `main`, HEAD **`b657e3f`**, clean worktree at extraction time.
**Method:** read-only static inspection of source/tests/docs plus the local `bun test` baseline. No bots, transactions, RPC/provider/Telegram/Discord calls, or `.env` reads were performed.
**Evidence labels:** **Code** = verified in source (`path:line`); **Doc** = recorded in build memory/phase reports, not re-verified on-chain; **Derived** = computed from code constants.

**Test baseline (independently observed twice, orchestrator + arch-worker):**
`bun test` → **1060 pass, 0 fail, 5946 expect() calls, 45 files**, exit `0` (Bun `1.4.5`). No `test` script exists; run `bun test` directly.

---

## 1. Tech Stack & Versions

### Runtime dependencies (`package.json:16-29`)

| Area | Package | Version |
|---|---|---:|
| Runtime | Bun | **1.4.5** observed; Docker `oven/bun:1-alpine` (`Dockerfile:3`) |
| Language | TypeScript | **5.9.3** (dev); `strict`, ES2022, ESNext, Bundler (`tsconfig.json:3-9`) |
| HTTP framework | `hono` | **4.13.23** |
| Telegram | `grammy` | **1.48.0** |
| Discord | `discord.js` | **14.28.1** |
| Solana | `@solana/web3.js` | **1.98.4** |
| Solana SPL | `@solana/spl-token` | **0.4.15** |
| Anchor | `@anchor-lang/core` | **1.2.2** |
| pm-AMM | `@pm-amm/sdk` | **0.2.0** |
| Pyth | `@pythnetwork/hermes-client` | **3.1.0** |
| Base58 | `bs58` | **6.0.0** |
| DB ORM | `drizzle-orm` | **0.45.4** |
| DB driver | `postgres` | **4.2.0** |
| Migrations | `drizzle-kit` | **0.31.11** (dev) |
| Validation | `zod` | **4.6.7** |
| Bun types | `@types/bun` | **1.4.5** (dev) |

**Jupiter is not an npm dependency.** It is called via native `fetch` against `https://api.jup.ag/swap/v2` and `https://api.jup.ag/prediction/v1` (`src/config.ts:32,36`; `src/core/jupPredict.ts:6`).

### Scripts (`package.json:6-15`)

| Script | Command |
|---|---|
| `dev` | `bun --watch src/index.ts` |
| `start` | `bun src/index.ts` |
| `typecheck` | `tsc --noEmit` |
| `db:generate` | `drizzle-kit generate` |
| `db:migrate` | `drizzle-kit migrate` |
| `db:check` | `drizzle-kit check` |
| `verify:phase0` | `bun run scripts/verify-phase0.ts` |
| `e2e:canary` | `bun run scripts/e2e-mainnet-canary.ts` |

### Deployment

- **Railway:** Dockerfile builder; `healthcheckPath: /health`, `healthcheckTimeout: 120`, restart on failure, max 10 retries, 1 replica (`railway.json:3-13`).
- **Container:** `oven/bun:1-alpine`; production install from frozen lockfile; copies `src`, `drizzle`, `scripts`; `EXPOSE 3000`; non-root `USER bun`; no `.env` copied (`Dockerfile:3-28`).
- **Production entrypoint:** `scripts/start-prod.ts` runs Drizzle migrations at runtime, then boots (`scripts/start-prod.ts:13-20`; migrator `scripts/migrate.ts:20-48`).
- **HTTP server:** `Bun.serve({ port: config.port })`; `PORT` defaults to `3000` (`src/index.ts:1305-1318`; `src/config.ts:259-262`).
- **Health:** `GET /health` returns live health JSON (`src/web/server.ts:367-370`; snapshot `src/index.ts:1287-1300`).
- **Other routes:** `POST /webhook/tg` in webhook mode (constant-time secret check, 1 MiB cap), `GET /api/metrics`, `GET /metrics` (`src/web/server.ts:372-437`).

---

## 2. Complete Command Reference

### 2.1 Telegram (`grammy`) — 11 registered handlers

Registration: `src/bots/telegram.ts:5709-5721`. The advertised menu has **10 entries and omits `/start`** (`:5754-5803`). **Seven** entries carry `is_ephemeral: true` (`/wager`, `/wallet`, `/portfolio`, `/predict`, `/cap`, `/help`, `/link`); `/join`, `/create`, `/resolve` do not.

| Command | Exact syntax | Where it works | What it does |
|---|---|---|---|
| `/start` | `/start` or `/start setup_<code>` | **DM only** | Resets DM state; `setup_<code>` deep link prints wager/join hint; opens wallet home or no-wallet tray (`:4293-4318`). |
| `/wallet` | `/wallet` | **DM only** | Create/import/export/delete wallet; group calls get a DM nudge (`:4279-4291`). |
| `/portfolio` | `/portfolio` | **DM only** | Positions + balances; appends Jupiter Prediction block; claim and LP-withdraw buttons (`:5593-5612`, `:4215-4275`). |
| `/predict` | `/predict [query]` | **DM or group**; group results are ephemeral → DM → dismissible notice, never public | Browse/search Jupiter Prediction markets; registered only when `JUP_PREDICT_ENABLED` (`:3140-3191`, `:5712-5714`). |
| `/cap` | `/cap <usd>` | **DM only** | Sets per-transaction USDC cap; min **$1.00**, clamped to **$1,000** (`:5614-5648`; `MAX_TX_CAP_USDC_E6` `:687`). |
| `/create` | `/create [seedUsd] <spec>` | **Any chat; operator only** | Create `PRICE_PYTH` or `SOCIAL` market; optional leading pool seed **$2–$10** (`:4500-4545`; operator gate `:4320-4329`). Examples: `5 PRICE_PYTH ...`, `$5 XRP above ...`, `5 "Will ...?" 15m`. |
| `/wager` | `/wager <code> <yes\|no> <amount> [usdc\|sol]` | **DM or group**; group quote is ephemeral | Issues confirm quote → nonce → signed wager (`:4699-4772`). |
| `/join` | `/join <code> [cohost] [amountUsd]` | **Any chat** | Posts market card; optional Co-Host LP tranche (`:5356-5415`). |
| `/resolve` | `/resolve <code> <YES\|NO>` | **Any chat; operator only** | Resolves a SOCIAL market; gate enforced inside `resolveSocialMarket` via operator allowlist (`:5520-5591`; `src/bots/authorityOps.ts:268-320`). |
| `/help` | `/help` | DM reply; group sends DM copy | Command cheat-sheet (`:5330-5354`). |
| `/link` | `/link` | **DM only** | Issues single-use Discord link code (`:5162-5203`). |

**Operator allowlist:** `ADMIN_TG_USER_IDS` wins; otherwise a **positive** `ADMIN_TG_CHAT_ID` authorizes that user. A negative group ID fails closed (`src/config.ts:610-628`).

**No `/claim`, `/withdraw`, or `/export` commands are registered.** Claim/export/delete are button flows. Claim is via `/portfolio` (DM-only) or automatic post-resolution payout.

### 2.2 Discord (`discord.js`) — 10 commands (9 + conditional `/predict`)

Definitions: `src/bots/discord.ts:393-537`. Registration PUTs guild-scoped commands when `DISCORD_GUILD_ID` is set, else global (`:540-560`); auto-registered at boot (`src/index.ts:1249-1266`).

| Command | Options | Visibility | What it does |
|---|---|---|---|
| `/wager` | `code` req, `side` YES/NO req, `amount` req, `asset` USDC/SOL opt | Ephemeral | Same wager flow as Telegram (`:396-424`, `:2145-2200`). |
| `/join` | `code` req, `cohost` bool opt, `amount` opt | Ephemeral | Post card / Co-Host (`:425-442`, `:2521-2600`). |
| `/wallet` | — | Ephemeral; works in guild & DM | Wallet select menu (Generate/Import/Export/Delete) + deposit (`:443-445`, `:1088-1111`). |
| `/portfolio` | — | Ephemeral; guild & DM; claim/LP rows **DM-only** | Positions/balances + Prediction (`:446-448`, `:1115-1197`). |
| `/cap` | `usd` req | Ephemeral | Per-tx cap; min $1, max $1,000 (`:449-454`, `:2230-2242`). |
| `/create` | `raw` opt | Ephemeral; **operator only** | Market creation (`:455-465`, `:2004-2029`). |
| `/resolve` | `code` req, `side` YES/NO req | Ephemeral; **operator only** | SOCIAL resolution (`:466-481`, `:2801-2850`). |
| `/help` | — | Ephemeral | Cheat-sheet (`:482-484`, `:2259-2279`). |
| `/link` | `code` opt | Ephemeral | Link TG↔Discord, show status, or unlink (`:485-493`, `:2494-2526`). |
| `/predict` | `query` opt, `market` opt, `provider` Polymarket/Kalshi opt | Ephemeral; conditional on `JUP_PREDICT_ENABLED` | Browse Jupiter Prediction (`:507-532`, `:1234+`). |

**Discord operator allowlist:** `ADMIN_DISCORD_USER_IDS` (`src/bots/discord.ts:2008-2015`).

---

## 3. Dual Prediction Engine Mechanics

### 3.1 Social pm-AMM pools

**Program:** PREDICT `GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y` (`src/config.ts:20-21`).

#### Wager floor and preset ladder

- **Production mode (`DEV_SAFETY_CAPS=false`):**
  - USDC floor **$10.00** (`MIN_PRODUCTION_WAGER_USDC_E6 = 10_000_000n`, `src/config.ts:126`).
  - SOL wager must be worth **≥$10.00** at the live `solUsdE6` rate (`src/wallet/manager.ts:1922-1938`).
  - Preset ladder **$10 / $25 / $50 / $100** (`PRODUCTION_USDC_PRESETS_E6`, `src/config.ts:143-148`), filtered to **≤25% of pool depth**; the $10 floor is always retained (`src/core/canonical.ts:291-333`).
- **Dev/canary mode (default `DEV_SAFETY_CAPS=true`):**
  - USDC floor **$1.00**, cap **$2.00**; presets `$1/$2/$5/$10/$25/$50` filtered to ≤$2 (`src/config.ts:86-90`, `src/core/canonical.ts:271-315`).
  - SOL floor **0.01 SOL**, cap **0.03 SOL**; dev SOL presets `0.01 / 0.02 / 0.03` (`src/bots/assetConvert.ts:85-104`).
- Seed range for `/create <pool>`: **$2.00–$10.00** (`MIN_POOL_SEED_USDC_E6`, `src/config.ts:137`).

**README wording:** the **$10 / $25 / $50 / $100** model is the production configuration; the repo default env is dev caps, which enforces $1/$2.

#### Fee model

- **On-chain PREDICT program:** `SWAP_FEE_BPS = 200` (**2% on the USDC leg**), streaming **50% to DAO** (`4qXyczAr5DuBVaHUwmZT5Xt6hgQ6RwqBYcFGtrv8QEph`) and **50% to the market creator** per swap; `YES↔NO` flips are **0%** (**Doc:** `docs/wagenn_build_memory.md:76`; `docs/wagenn_blueprint.md:129`).
- **Wagenn creator fee:** **1.00% (100 bps)** of USDC-leg volume (`PREDICT_CREATOR_FEE_BPS`, `src/core/canonical.ts:132-155`), split **30% LP / 10% creator / 20% group admin / 40% Wagenn** with integer conservation assertion (`CREATOR_FEE_SPLIT_BPS`, `src/config.ts:112-117`; `src/core/canonical.ts:185-260`). `YES↔NO` earns no creator fee.

#### Relayer / gas sponsorship

- Relayer is **fee payer** for pm-AMM legs; user co-signs:
  - USDC wager: single atomic tx, `feePayer: relayer.publicKey`, `signers: [relayer, user]` (`src/core/pmamm.ts:948-949`).
  - SOL wager: two txs — Tx1 Jupiter SOL→USDC, Tx2 pm-AMM — both relayer-paid (`src/core/pmamm.ts:1668`, `:1717-1718`).
- ATA rent: relayer fronts creation; user reimburses `max($0.15, 1.25 × live rent)` (`src/config.ts:105-108`; `src/wallet/manager.ts:1517+`).
- **Never sponsors 0%-fee `YES↔NO` directions** (`assertSponsoredDirectionAllowed`, `src/wallet/manager.ts:2163-2169`).

#### Dynamic Pyth Hermes feed discovery (`src/core/pythFeeds.ts`)

- Static zero-network fast path for **SOL / BTC / ETH**; ETH feed ID hardcoded (`:154-162`).
- Otherwise `HermesClient.getPriceFeeds({ query: ticker, assetType: "crypto" })`, lazy-constructed, 4s timeout, 1 retry, optional access token (`:197-214`, `:332-335`).
- Exact match requires `symbol === "Crypto.<TICKER>/USD"`, `quote_currency == USD`, no `.RR`/`NAV` variants, `asset_type` absent or `crypto`; if `attributes.base` exists it must equal the ticker (`:228-262`).
- Fails closed on **0 matches** (`NO_ACTIVE_FEED`) or **>1** (`AMBIGUOUS_FEED`) (`:345-366`).
- Freshness gate: parsed latest price must have finite `publish_time` within **120s** and positive price (`PYTH_FEED_MAX_STALENESS_SECS=120`, `:170-171`, `:371-404`).
- Cache: **300s** positive and negative; transport failures are **not** negative-cached (`:168-169`, `:336-339`).

#### Market cards and auto-refresh

- `CardBroadcaster` owns refresh; flush loop ticks every **2s** (`src/workers/cardBroadcaster.ts:434`, `:489-495`).
- Per-chat tiers: **HOT 5s / 100 bps**, **WARM 20s / 200 bps**, **IDLE 60s / 500 bps**; tier derived from `last_activity_at` (`:33-37`, `:39-51`).
- Live state from Helius WS → `poolCache`; staleness threshold **15s** (`POOL_STALE_MS`, `src/core/poolCache.ts:273`).

#### Resolution and claims

- **PRICE_PYTH:** auto-resolver polls `PYTH_POLL_INTERVAL_MS` (default **15s**, range 1s–300s) (`src/config.ts:363-367`). Uses isolated authority signer; skips on missing feed/snapshot, non-positive price, publish lag >**60s**, or confidence >**5%**/`$5` (`src/workers/pythResolver.ts:1-22`, `:41-49`).
- **SOCIAL:** operator `/resolve <code> YES|NO`; authorization checks operator allowlist or resolver wallet; `AUTHORITY_OPS_ENABLED` required (`src/bots/authorityOps.ts:268-320`).
- On resolution, the hook stores a proof URL and fires `triggerAutoClaim` fire-and-forget (`src/index.ts:1186-1203`).
- **Auto-claim:** `autoClaimResolvedMarket` iterates distinct participants sequentially; one guarded tx per user; idempotency key `claim:<marketPda>:<userId>`; DMs each winner on success; per-user failures isolated and never thrown (`src/core/autoClaim.ts:999-1072`, `:635-681`). Event-driven, not a scheduled sweep.
- **Manual fallback:** DM `/portfolio` claim button → `claimUserMarketWinnings(..., source: "manual")` (`src/bots/telegram.ts:3876-3918`); Discord claim rows are **DM-only** (`src/bots/discord.ts:1180-1190`).

### 3.2 Global Markets — `/predict` (Jupiter Prediction)

**Integration:** base URL default `https://api.jup.ag/prediction/v1` (`src/config.ts:35-36`). Endpoints used: `GET /trading-status`, `GET /events?filter=trending&includeMarkets=true`, `GET /events/search`, `GET /markets/{id}`, `GET /events/{id}`, `POST /orders`, `GET /orders/status/{pubkey}`, `GET /positions?ownerPubkey=`, `DELETE /positions/{pubkey}`, `POST /positions/{pubkey}/claim`, `POST /execute` (`src/core/jupPredict.ts:903-1059`, `:1269-1284`). 6s timeout; no automatic `/orders` retry; 15s detail cache (`:6-7,44,47`).

#### Provider support vs filtering

- **Polymarket: supported**; default provider when absent (`src/core/jupPredict.ts:235`, `:745-748`).
- **Kalshi: discovery/quote only; buys gated.** `assertBuyGuards` throws `KALSHI_BUYS_DISABLED`; UI hides buy buttons and shows “Buys unavailable via Jupiter”; no Sell/Claim rows (`src/core/jupPredict.ts:796-801`; `src/bots/predictUi.ts:212,234-238,245,405`).
- **BisonFi: excluded entirely.** Provider `bisonfi` or IDs starting `BISON-` are stripped from events, rejected by `getMarket`/`buildBuyOrder`, and filtered from positions/portfolio (`src/core/jupPredict.ts:291-331`, `:920,937,981,1036-1042`; `src/bots/telegram.ts:4232-4238`).

#### Presets, gas, preflight

- Buy presets are **YES/NO at $5 and $10** (`src/bots/telegram.ts:3266-3286`; `src/bots/predictUi.ts:245-278`).
- Jupiter hard minimum order **$5.00** (`JUP_PREDICT_MIN_ORDER_USDC_E6`, `src/core/jupPredict.ts:41`; enforced `:811`).
- **Self-paid SOL gas:** user is sole fee payer/signer; no relayer path (`src/core/jupPredict.ts:5-17`, `:1110-1118`).
- Preflight floor: **0.005 SOL** (`PREDICT_MIN_SOL_LAMPORTS = 5_000_000n`, `src/core/predictSolPreflight.ts:14-19`); fails closed on unreadable balance (`:57-85`). **Inconsistency:** the user-facing message says “Deposit at least 0.01 SOL” while the enforced floor is 0.005 SOL.

#### External signer and cryptographic verification

- Requires `LIVE_TRADING_ENABLED` before any key work (`src/core/jupPredict.ts:1127-1132`).
- Deserializes `VersionedTransaction`; refuses builds without `txMeta` (`:1134-1151`).
- Fee payer must equal the user’s wallet and, when present, `build.ownerPubkey` (`:1155-1180`).
- Every required signer slot must be the user or carry a **pre-signed 64-byte non-zero signature**; unsigned external slots fail closed (`:1182-1224`). `tx.sign([wallet])` preserves pre-signed slots (`:1226`).
- Rejects stale block height (`:1228-1234`); enforces **1232-byte** max (`:1236-1242`); mandatory fail-closed simulation (`:1244-1263`).
- **Cryptographic check:** `assertValidTransactionSignatures` verifies every required Ed25519 signature against the serialized message using Node `crypto.verify` with an SPKI-wrapped key; rejects wrong length, all-zero, or invalid signatures (`src/wallet/manager.ts:2500-2556`), called before broadcast (`src/core/jupPredict.ts:1265`).
- Submission: `POST /execute` only when `execution.context` exists; otherwise RPC broadcast with idempotent confirmation (`:1268-1313`).

#### `/portfolio` tracking and Sell/Claim exits

- Positions fetched live via `GET /positions` (`src/core/jupPredict.ts:1027-1043`).
- Rendered with per-position **Sell** (open, unclaimed, non-terminal) and **Claim** (claimable, unclaimed) buttons; Kalshi skipped (`src/bots/predictUi.ts:380-429`).
- Telegram appends Prediction block only on success with **4s timeout**; on timeout/error appends nothing, leaving output byte-identical (`src/bots/telegram.ts:4222-4272`). Discord mirrors this (`src/bots/discord.ts:1124-1188`).
- Sell = `DELETE /positions/{pubkey}`; Claim = `POST /positions/{pubkey}/claim`; both signed via the same user-paid path (`src/core/jupPredict.ts:1045-1079`).

---

## 4. Wallet, Security & Cross-Platform Invariants

### Self-custodial custody

- **Cipher:** AES-256-GCM, 32-byte key, random 12-byte IV, 16-byte auth tag (`src/wallet/crypto.ts:5-24`).
- **KDF:** **None.** The key-encryption key is read directly as a 32-byte hex value from `WAGENN_MASTER_KEK_HEX` (`/^[0-9a-fA-F]{64}$/`); there is no password-derived KDF (`parseKekHex`, `src/wallet/crypto.ts:33-49`; `resolveCustodyKek`, `src/wallet/manager.ts:482`).
- **Key scrubbing:** plaintext secret zero-filled after decrypt; keypair secret zeroed in `finally`; generated keypair secret zeroed before return (`src/wallet/crypto.ts:146-183`). Relayer secret zeroed after sends (`src/core/pmamm.ts` finally blocks; `src/core/autoClaim.ts:656-658`; `src/index.ts:448-450,567-569`). Startup recovery zeroes KEK + relayer (`src/index.ts:719-722`).

### Create / import / export / delete

- **Create:** generate Ed25519 keypair, encrypt, store ciphertext (`src/wallet/manager.ts:276-456`).
- **Import:** Base58 64-byte key, CLI JSON array, or `.json` ≤4096B (`src/wallet/manager.ts:593-711`). Telegram import is **DM-only**; the message is deleted immediately even if the key is invalid (`src/bots/telegram.ts:1980-1995`). Discord import uses a modal (`src/bots/discord.ts:566-583`).
- **Export:** base58 secret, DM-only, rendered inside `<tg-spoiler>` with **30s auto-delete** (`src/bots/telegram.ts:1649-1722`; `src/wallet/manager.ts:902-910`).
- **Delete/unbind:** deletes only with zero trades and zero LP; otherwise unbinds and scrubs wallet columns while retaining history; refuses while any LP is active (`WALLET_HAS_ACTIVE_LP`); optimistic `expectedWalletPubkey` guard (`WALLET_STATE_CHANGED`) (`src/wallet/manager.ts:912-1029`).

### Spending limits — important correction

- **Per-transaction cap:** default **$25.00**, user-adjustable via `/cap`, max **$1,000** (`SAFETY_LIMITS.DEFAULT_MAX_TX_USDC_E6`, `src/config.ts:91-92`; `MAX_TX_CAP_USDC_E6`, `src/bots/telegram.ts:687`; enforced in `assertWagerSpendCaps`, `src/wallet/manager.ts:1882-1942`).
- **There is no daily dollar spending cap.** Velocity limits are **5 transactions/minute** and **40 transactions/day** per user (`src/config.ts:101-104`; `VelocityLimiter`, `src/wallet/manager.ts:2175-2202`). Do not describe a “daily spend cap” in the README.

### Telegram ↔ Discord `/link`

1. Telegram `/link` (DM only) issues a code via `LinkCodeStore.issue(tgId)` (`src/bots/telegram.ts:5162-5203`).
2. Code format **`WGN-XXXX-XXXX`**, alphabet `23456789A-Z` minus I/O, **5-minute TTL**, one active code per TG user, capacity 5,000, atomic delete-before-return consume (`src/bots/linkCodes.ts:12-19`, `:85-123`).
3. Discord `/link code:<CODE>` consumes the code, looks up the TG row, rejects already-linked conflicts, requires no standalone Discord wallet, then binds `discordId` via CAS on `discord_id IS NULL`; best-effort DMs the Telegram user (`src/bots/discord.ts:2386-2492`).
4. Unlink is nonce-gated on each side (60s nonce) (`src/bots/telegram.ts:5114-5328`; `src/bots/discord.ts:2296-2384`).

### Hardening invariants

| Invariant | What it does | Source |
|---|---|---|
| **Single-ack callback ownership** | Every callback branch answers exactly once; `x:tktcancel` and `x:ped` own their single ack and bypass the shared ack; `answerQuiet` swallows “already answered”. | `src/bots/telegram.ts:3733-3742`, `:5103-5109`, `:543-549` |
| **Protected-file SHA-256 double-gating** | 9 protected files pinned by exact SHA-256 **and** checked for no working-tree diff vs `HEAD`; `UNCOMMITTED_AUTHORIZED` is empty, so all 9 are double-gated. | `tests/jupPredict.bots.test.ts:2082-2140` |
| **`/portfolio` failure isolation** | Jupiter Prediction positions fetched with a 4s timeout inside try/catch; any provider timeout/error appends nothing, leaving the pre-Prediction portfolio byte-identical. Discord mirrors this. | `src/bots/telegram.ts:4222-4272`; `src/bots/discord.ts:1124-1188` |

Additional security facts: webhook secret SHA-256-hashed then `timingSafeEqual`; webhook body capped at 1 MiB before buffering (`src/web/server.ts:52-72`, `:381-402`); confirm nonces single-use, TTL 60s, capacity 10k, binding-hashed (`src/bots/confirmNonce.ts:51-145`); relayer program whitelist (`src/wallet/manager.ts:88`).

---

## 5. Recorded Mainnet Proofs

> **These are transcribed from repository docs. Nothing was broadcast, fetched, or checked on-chain during this pass.** They are recorded proofs, not live re-verification. Unit-test fixtures (e.g. `solscan.io/tx/ProofSig`, `RES1`, `Sig111`) are excluded.

### 5.1 Market IDs / PDAs recorded

| Identifier | What it is | Source |
|---|---|---|
| `DozPPyVJ9tsQhR5AfjDnuVtqfPGFsVifQfsNLpHhm3cw` | Reusable 14-day PREDICT market **WGN-WRVY**, `PRIVATE_TEST_MARKET_PDA`, `endTs = 1797626728`, $6.00 LP + $2.226 volume | `docs/wagenn_build_memory.md:160,188,240`; `docs/reports/phase_1_report.md:60` |
| `59bXQFZWagBZkczFnHfCX1VwuJiSxKhevEyKPGT3CZiq` | **WGN-5J88** market created live in Phase 3; rent `33,995,320` lamports | `docs/reports/phase_3_report.md:122`; `docs/wagenn_build_memory.md:322` |
| `HwoBeHgQQoSLk9L2agHfZaJmEn68e7ayrnAEDAfBuV1S` | **WGN-PEEN** market (PEEN-era) | `docs/reports/phase_1_report.md:81,121` |
| `9248…` | Second PEEN-era market; **truncated in docs only**, full base58 not recoverable | `docs/reports/phase_1_report.md:81` |

The strings `5Fg2…`, `B1Kh…`, `J7VG…`, `HMD…`, `BaJ92…`, `9F15…` in Phase 5 are **wallet addresses**, not market IDs.

### 5.2 Confirmed signatures — 34 unique full signatures

| # | Signature | What it proves | Source |
|---:|---|---|---|
| 1 | `4ZzTMvMjoHbUZ2F4t7WErzuDCj6cBHyNdMrQrmun7uz2DV9ahxpGTDFyfwMbircVsgUDQPwZNcFnnDX3JzTC54wK` | `initializeVault` | `phase_1_report.md:65`; `build_memory.md:162` |
| 2 | `2pXTaZyYgC4eqAxRdRhFYwvqhtTxGC5vcigBQMUBuqYD1uFSUCcYhWpVkxbjDESrPPjydzJ1cSpcEb65GwRLShQN` | `vaultCommit` ($3 YES + $2 NO) | `:66`; `:163` |
| 3 | `3yDGc3xRLeoT1LcH1K8XoBrJZmARgJ1Q4qmKPKbVJXT3ZdjWj2fS8D2QMtLJ4TgB6jYCrPHkWxZ3gqHBNm9RePmr` | `launchVaultMarket` (DozPPy 14-day market) | `:67`; `:164` |
| 4 | `5aG2odjeH4d7FPDxBFPB1jVFKjYurSibAuZSxghpehwtDAzUDVcgAXGk1ruQ2G89R6aJKWdZg6sw7r1wHXg5abJZ` | `claimCommitter` (5,000,000 LP shares) | `:68`; `:165` |
| 5 | `2Rmg34gPx6LhchfuRPSdhgKE95p7JWQKGKLr5fCms6bYmzKEDavYuMCLSsPmJv1g5e7sQuNmeDxjtghaUzgcdKGk` | Co-Host `depositLiquidity` ($1) | `:69`; `:166` |
| 6 | `4z4a4KtLuTpjr9yCqPaYSqZBc7htixEtmvY7xLy6JmBc7B1awZLxCd63ysWH8UTjjQPZdWifiXSDHyMQ229CYFk4` | Gasless USDC wager ($1 + $0.30 2-ATA rent) | `:70`; `:167` |
| 7 | `5AGBQLpeDc6e7XhsYJdhWYz8TTDQoj3dFzk2twbMjPWtY98u2UWR75iL4BnhhSsuaVs99XZLHW8n5po3r1BJU9Sz` | User B outcome ATAs | `:71`; `:168` |
| 8 | `5qkyPzixjUnUqattHvxoa3Ufz5SWaWa98tX62wXUnrEZoFoGEXzY1ukW5GPsQTLiAbHBeVf7Fx11SCWfVbonUHC1` | SOL wager Tx1 (Jupiter V2 SOL→USDC) | `:72`; `:169` |
| 9 | `2hhtZMBayZfipa6hoS1JwD6h1f7YRV9y9i5gFsRp4esxD5Lo5Jwp4e7Eaw2JefA75QmXVD7FNxL72Dd2CWaQVKB7` | SOL wager Tx2 (pm-AMM `usdcToYes`) | `:73`; `:170` |
| 10 | `5uFJ9JLQFzX2JAE1SXEf4YBkVTGEGUgPyxgkV8hYJ3tLtKujrwsLvBCGKmoHjwPnFvK4BZn1ShymDibuU3NcmS6w` | Idempotent 4-ATA USDC setup | `:78` |
| 11 | `2MDpqBsrUJ6gDEisGqLTW8uijH1Ltimb9DXt3DGTX5iL6UGQu93d5FbNvG35UDUNaLVrsfSVySesgTCZBSGkmbvL` | Vault 1:1 `refundCommit` (+$5.00) | `:79` |
| 12 | `2ahyQu8yhAh1CNqiFoTE2gjWBkAEeQzouLh8VpgW2DsJ7pWEDBbZrRjmaMgsYdK68Eq19zNkj6uBX9cpR7zqP6pR` | Authority `resolveMarket` YES (PEEN/HwoBe) | `:80`; `phase_5_recovery_report.md:60` |
| 13 | `5PtB38Z2mEPL9cotGDkQkcXjAwnhvdEG278bneoQDiCWY1TVhRvBoVLdYw7iZjAdkNn74P3zsNFewHzanfC2Cu5h` | Post-resolution LP settlement `claimLpResiduals + claimWinnings` (+$5.417157 on HwoBe; `2CKmxgWJ…` on `9248…` +$4.999999) | `phase_1_report.md:81` |
| 14 | `6BCNeDqRguucD7Q7sqKNwXxnGdURhfrozpozrrG8SRatKt9mRdCDcMFLDhutJZZjnSYbcVbeyJnks9HE1Pm55X8` | User A `claimWinnings` + atomic ATA close (+$1.562840 + 2,976,880 lamports) | `:82` |
| 15 | `2GGwbHTo5SLDiVs1pnKBVAkgTkxDn5qimRWbR8rsdUifVh2hdWAjXUNS11q3aYUSWLYSTGUE3ejtP3vrSNLMmuqT` | WRVY `withdrawLiquidity` 100% + 2 outcome ATAs | `phase_5_recovery_report.md:48` |
| 16 | `2v3jCUDWg27vDJ3atkakrzF8suqvuKn1wNYGpFP2m7ucsi2ohjyAfGTBBs7SgFqGDNxWDwYvhp7XRKgts3jfcpDW` | `redeemPair` 4,476,066 (relayer) | `:49` |
| 17 | `3zxn4dTHx3dyWtuMAJisPp4U4pbRLKNApSDur1x2qWK25UoTLnXve8SMQCFPj1m7rDdXpsVWkCdYddQdnb6733Xa` | `redeemPair` 2,899,574 (HMD custodial) | `:50` |
| 18 | `5iFwCpwBZoXfjTmS4eGzHCRUZbdFTsybNtGWs2AqiF9TftTaaVuh72mr2tQapnqQgTkLXABpV6XSrumb1HTw9xsY` | Gasless $1 USDC wager `BUY_NO` + 2-ATA setup | `phase_2_report.md:106`; `build_memory.md:241` |
| 19 | `CGBDHPA3uKiUEEYC1gXcVuvqTUdG5CyU7Cfm41W7HicBYzdGhXXPmwMqN7TJDYVerPWJpvSNRkYBbb4Z6nNfLff` | SOL→USDC wager Tx1 (Jupiter V2) | `phase_2_report.md:108`; `:242` |
| 20 | `5t3Y1fSsEKn4cKBEA6tPyFwh8pgcApBJfce5XxTYGN6NGHXqWV23QKxZrAiRD8FiHpTNUEjYMFMLzcgnF41QALWs` | SOL→USDC wager Tx2 (pm-AMM `usdcToYes`) | `:109` |
| 21 | `22jttPRu1h6r2Cju2nVos8UoCUTwf8bXf2EigAffPxQXbpggVo2E16R1NZCchuqq1QKnZkPYCaoZZSrGTCPjsbi1` | Market creation WGN-5J88 (rent 33,995,320 lamports) | `phase_3_report.md:122` |
| 22 | `52JDoAcH51fktnG7nyCUMUg4uK5LAcUoerrRCdb6Hri4M4N1zixgC3AnNrMhhcZGBdzbpm8Vp1kEmN68QNiFr2E9` | $1.00 `BUY_YES` wager | `:123` |
| 23 | `36GQ1VuDeJRFiNKRFQHZfK7SWefoqXqoxp4NvSmHhoFvk3ADxEnheJNA1ZmbL2VeW78gFcXBhYxT3u6TZDn43UW7` | Pyth auto-resolution NO | `:124` |
| 24 | `4VTpJ1tmGxAqieWsytDVuVKLWrjAyLooUKgZTTNZ22x4y7A2gevpU1EH3aSEKnu7iA5HaDCEzQyaE1Uts4976dTk` | Relayer→user $1 USDC funding | `:137` |
| 25 | `3PiTaaY7CJEJbS3ViKXgPRGHDZyE4H4oHqnQ44JxnyfUXYZ5mtvVqiyqzuRUQ2YtVHWxPR3H9nBqZnanJWgEa8kt` | $1 `BUY_YES` + natural ≤5s reprice | `:139` |
| 26 | `4ZkDp88vQiQPCWV1CkBVeVvtq9YibDGqrzzdh2cBYA1nCyqSRCz7Gf1CwpQEe81V1G5vwpDq8m5NcfSv4asPF8Zu` | 5Fg2 YES transfer + ATA close | `phase_5_stage_b_report.md:38` |
| 27 | `4nSVyRkZ8ZMb7yrYDqP7vQmDHuzchNBMNAE1TSHPEWwj4PrErsHe9uqxhFDjqj49HxUt4hpnd3TRNiZdpbytNGsc` | B1Kh YES transfer + ATA close | `:39` |
| 28 | `UMUxxzgCzdw67kgM8cBW6dgbtbmiFNECd8MZGMGxtB9Him3km3rjuzJkrYdb5AxScBazMqTd1Ezy16NJ3oBYvLJ` | HMD YES transfer + ATA close | `:40` |
| 29 | `4HvxwoozHtECvQXzsLTYJyjF1erpohxUmVJHwNKnYnSyV7CvdMEWeBFcivKUcQsZkGCA1x9GJB8LMWWfd84R7sTG` | Relayer redeem 4,746,317 pairs + close empty YES ATA | `:41` |
| 30 | `3ah4avzYwEY5snx8sXduh7io2bDqwWqcJtcG43H9V9Rw6fLMEBbenh4B53h4PrkDibuSRAEBehyXZfsy6vUFQAfP` | 5Fg2 USDC sweep 462,840 | `:42` |
| 31 | `5kK11Pd5Me4RTV8FDzBB9TjZGDTrKt8uk9nYKEdTQDhSYi7YVpBBbQ9dE5powJefSPK5E7vhfv4gQ17WQeTmwVq4` | HMD USDC sweep 2,950,063 | `:43` |
| 32 | `61jSHHwQAiTAwYDriGPJSZheTP34BU1mx3ZhkGvcGjMguW5KmMH6YxuhRdHK9fzyrsp5Q6uiYqiw5TWdYm3uA4Pt` | 5Fg2 close USDC ATA + transfer 2,976,880 lamports | `phase_5_stage_c_report.md:38` |
| 33 | `3BryNP6F1cPdSVf3c55n4dAuAFA9pfmvTVzXTw7a4f5iGdvAdBRr1ZErmNNvbtadcYYpFNVpGb147FqWpm7dn5TC` | B1Kh close 3 ATAs + transfer 5,000,000 lamports | `:39` |
| 34 | `38g9ErdvmHVXFAFyxP29313PWRroV589hkin4cnBKU3EtVEKgb6BC1vhNiGCfqaqY4sZd21UfwfDUAyHQ8iKUkWr` | HMD close classic USDC + Token-2022 ATA + transfer 11,650,608 lamports | `:40` |

**Solscan:** 12 of these have explicit Solscan URLs recorded (`phase_1_report.md:65-73` = 9; `phase_2_report.md:106-109` = 3). For the rest, the canonical proof URL is `https://solscan.io/tx/<signature>`.

### 5.3 Jupiter `/predict` mainnet proofs

**None recorded.** Phase 8 explicitly performed no broadcast (`docs/reports/phase_8_report.md:19,162`); Phases 9–19 state no mainnet broadcast. Any `/predict` transaction claim is currently unproven live.

---

## 6. Project Stats & Setup

### Git

- `git rev-parse --short HEAD` → **`b657e3f`**
- Working tree clean at extraction time.

### Test baseline

```
cd /home/xion/wagenn && bun test
1060 pass
0 fail
5946 expect() calls
Ran 1060 tests across 45 files.
```

Exit code `0`; Bun `1.4.5`. No `test` script in `package.json`.

### Environment variable names (names only — no secret values)

**Required at startup (mainnet-only URLs; devnet/testnet rejected):**

- `DATABASE_URL` — PostgreSQL URL, concrete (no unresolved `${{ }}`)
- `HELIUS_RPC_URL` — `https://`, mainnet
- `HELIUS_WS_URL` — `wss://`, mainnet

**Optional/defaulted — runtime & RPC:**

- `NODE_ENV` (default `development`), `PORT` (default `3000`), `LOG_LEVEL` (default `info`), `DEV_SAFETY_CAPS` (default `true`)
- `ORBITFLARE_RPC_URL`, `ORBITFLARE_API_KEY`, `JUPITER_API_KEY`

**Optional/defaulted — custody & trading:**

- `WAGENN_MASTER_KEK_HEX` (64 hex chars)
- `RELAYER_PRIVATE_KEY`, `FEE_ROUTER_PRIVATE_KEY`, `FEE_ROUTER_PUBKEY`, `PRIVATE_TEST_MARKET_PDA`
- `LIVE_TRADING_ENABLED` (default `false`), `AUTHORITY_OPS_ENABLED` (default `false`)
- `RELAYER_LOW_BALANCE_LAMPORTS` (default `250000000` = 0.25 SOL)

**Optional/defaulted — Telegram:**

- `TG_BOT_TOKEN`, `TG_MODE` (`webhook` default / `polling`), `TG_WEBHOOK_SECRET`, `PUBLIC_BASE_URL`, `ADMIN_TG_CHAT_ID`, `ADMIN_TG_USER_IDS`

**Optional/defaulted — Pyth + Discord:**

- `PYTH_RESOLVER_ENABLED` (default `false`), `PYTH_POLL_INTERVAL_MS` (default `15000`), `PYTH_API_KEY`, `PYTH_HERMES_URL`, `PYTH_SOL_USD_FEED_ID`, `PYTH_BTC_USD_FEED_ID`
- `DISCORD_BOT_TOKEN`, `DISCORD_APP_ID`, `DISCORD_GUILD_ID`, `ADMIN_DISCORD_USER_IDS`

**Optional/defaulted — Jupiter Prediction:**

- `JUP_PREDICT_ENABLED` (default `false`), `JUPITER_PREDICT_BASE_URL` (default `https://api.jup.ag/prediction/v1`)

**Conditional requirements:**

- `LIVE_TRADING_ENABLED=true` → `RELAYER_PRIVATE_KEY`, `FEE_ROUTER_PUBKEY`, `WAGENN_MASTER_KEK_HEX`
- `AUTHORITY_OPS_ENABLED=true` → `FEE_ROUTER_PRIVATE_KEY`, `FEE_ROUTER_PUBKEY`
- `PYTH_RESOLVER_ENABLED=true` → `PYTH_API_KEY`
- `JUP_PREDICT_ENABLED=true` → `JUPITER_API_KEY`, `WAGENN_MASTER_KEK_HEX`
- `TG_BOT_TOKEN` + webhook mode → `TG_WEBHOOK_SECRET`, `PUBLIC_BASE_URL`
- `DISCORD_BOT_TOKEN` → `DISCORD_APP_ID`
- `ORBITFLARE_RPC_URL` without `?api_key=` → `ORBITFLARE_API_KEY`

A `.env` file exists in the repo root but was **not opened**; `.env.example` is the safe template.

### Exact local run sequence

1. **Install:** `bun install`
2. **Migrate:** `bun run db:migrate` (Drizzle; committed migration `drizzle/0000_careless_nick_fury.sql`) or `bun run scripts/migrate.ts`
3. **Test:** `bun test`
4. **Typecheck:** `bun run typecheck`
5. **Start:** `bun run dev` (watch) or `bun run start` (`bun src/index.ts`, **does not** run migrations)
6. **Production-like:** `bun run scripts/start-prod.ts` (runs migrations, then boots)
7. **Optional pre-start:** `bun run scripts/set-webhook.ts`; clear stale Discord guild commands with `bun run scripts/purge-guild-commands.ts --guild <id>`

---

## 7. Current README Status

- **`README.md` is absent.** No `README*` file exists in the repo root.
- Repo root currently contains `Dockerfile`, `LICENSE` (Apache-2.0), `bun.lock`, `docs/`, `drizzle/`, `package.json`, `railway.json`, `scripts/`, `src/`, `tests/`.
- Existing documents worth mining for a README:
  - `docs/wagenn_blueprint.md` — product/architecture thesis (header says **v2.3**).
  - `docs/wagenn_build_memory.md` — chronological engineering log with mainnet proofs.
  - `docs/reports/phase_*_report.md` — per-phase evidence (most useful: `phase_1_report.md` §4–5, `phase_2_report.md` §5–7, `phase_3_report.md` §7, `phase_5_*`).
  - `docs/TASK.md` — task/exit-gate tracker (header says **v2.2**; version mismatch with blueprint).

---

## Accuracy Notes / Docs Drift to Avoid

1. **`is_ephemeral` count:** 7 Telegram menu entries are ephemeral, not 9 (worker draft had a miscount).
2. **Solscan links:** 12 explicit links exist, not 11.
3. **Market IDs:** the full `HwoBeHgQQoSLk9L2agHfZaJmEn68e7ayrnAEDAfBuV1S` is recorded; only `9248…` is truncated.
4. **`/resolve` gating:** the bot handler passes `operatorIds`; authorization is enforced inside `resolveSocialMarket` in `src/bots/authorityOps.ts`, not in the Telegram/Discord handler itself.
5. **No daily dollar cap:** only a per-transaction cap ($25 default / $1,000 max) and velocity limits (5/min, 40/day). Do not claim a “daily spend cap”.
6. **Production vs dev floor:** the `$10 / $25 / $50 / $100` model requires `DEV_SAFETY_CAPS=false`; the repo default is `true` ($1 floor / $2 cap).
7. **`/predict` SOL floor:** enforced 0.005 SOL, but the user message says “at least 0.01 SOL” — a code/message inconsistency.
8. **Retired commands:** `docs/TASK.md` and the blueprint still mention `/claim` and `/withdraw`; current code registers **neither**. Claim/export/delete are button flows. `executeWithdrawal` exists but no handler invokes it.
9. **No Jupiter `/predict` mainnet proof:** Phases 8–19 record no broadcast; do not claim live `/predict` transactions.
10. **Recorded signatures are not re-verified on-chain** in this read-only pass. Test counts in older build-memory entries (e.g. 1039 pass) are stale; current baseline is **1060 pass / 0 fail / 45 files**.

---

*Extraction status: read-only `PASS` bounded to the requested fact sheet. No code, docs, or git state was modified in the extraction pass; this file is the only artifact written, per the follow-up request.*
