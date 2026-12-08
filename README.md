# Wagenn

Chat-native Solana prediction markets for Telegram and Discord. Create custom Pyth-settled social pm-AMM pools inside a group thread, or trade global Polymarket liquidity with `/predict` from one shared self-custodial wallet without leaving chat.

![Solana Mainnet](https://img.shields.io/badge/Solana-Mainnet-14F195?style=flat-square&logo=solana&logoColor=black)
![Runtime](https://img.shields.io/badge/Bun-1.4.5-fbf0df?style=flat-square)
![Tests](https://img.shields.io/badge/Tests-1%2C060%20Passing-2ea44f?style=flat-square)
![License](https://img.shields.io/badge/License-Apache--2.0-blue?style=flat-square)

---

### Links

* **Telegram Bot:** `https://t.me/wagenn_bot`
* **Discord Bot (Add to Server):** `https://discord.com/oauth2/authorize?client_id=1578884506407149580`
* **Discord Demo Server:** `https://discord.gg/AKZ4XwHzW`
* **Overview (X Article):** `https://x.com/AxexLabs/status/2130398169565434103`

---

## Dual Prediction Engine

Wagenn runs two Solana execution paths inside the same Telegram and Discord interface, with no external mini-apps or browser wallet popups.

| Feature | Social pm-AMM Pools (`/create`, `/wager`, `/join`) | Global Markets (`/predict`) |
|---|---|---|
| **Protocol** | On-chain `PREDICT` pm-AMM (`GV1FMG...wN16y`) via `@pm-amm/sdk` | Jupiter Prediction API (`api.jup.ag/prediction/v1`) |
| **Markets** | Custom `PRICE_PYTH` (dynamic Pyth Hermes feeds) and `SOCIAL` markets | **Polymarket** (live buy, sell, and claim); Kalshi discovery-only; BisonFi excluded |
| **Gas Model** | **Relayer-sponsored** on USDC and SOL wagers (0%-fee `YES↔NO` flips are not sponsored) | **Self-paid SOL gas** (`0.005 SOL` preflight floor; `0.01 SOL` recommended) |
| **Wager Floor & Presets** | Prod (`DEV_SAFETY_CAPS=false`): `$10` min, `$10 / $25 / $50 / $100` ladder | `$5` hard min, `$5 / $10` YES/NO quick presets |
| **Live Updates** | Helius WebSocket `poolCache` and tiered `CardBroadcaster` auto-refresh | Live market quotes and `/portfolio` positions (4s timeout, failure-isolated) |
| **Resolution & Payout** | Automated Pyth resolver or operator `/resolve`, followed by sequential `autoClaim` and DM | One-tap **Sell** and **Claim** buttons directly inside `/portfolio` |

---

## Why the PREDICT pm-AMM

Wagenn's social markets are short-lived, small-seed (`$2` to `$10`), and launched directly inside group chats where no professional market makers are quoting spreads. Outcome tokens also behave nothing like perpetual spot assets: their terminal value is binary (`0` or `1` USDC at expiry `T`), and volatility compresses and accelerates sharply as expiration approaches.

We built Wagenn's social rail on the on-chain `PREDICT` pm-AMM (`GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y`, implementing Paradigm's Moallemi and Robinson pm-AMM design) because it is engineered specifically for binary outcome dynamics.

### Core Mechanics Used by Wagenn

* **Gaussian invariant and uniform price LVR:** Under Gaussian score dynamics, YES probability maps from reserves as `P = Φ((y - x) / L)`, governed by the invariant `(y - x) · Φ((y - x) / L) + L · φ((y - x) / L) - y = 0` and pool value `V(P) = L · φ(Φ⁻¹(P))`. Liquidity concentrates around `50%` (where uncertainty and group debate peak) and pulls back toward `0%` and `100%`, keeping fractional Loss-Versus-Rebalancing (LVR) uniform across all price states instead of punishing LPs at extremes.
* **Dynamic time-decay (`L_t = L_0 · √(T - t)`):** Even a static pm-AMM faces rising LVR near expiry as outcomes snap toward `0` or `1`. The dynamic pm-AMM decays effective liquidity as `√(T - t)` and releases withdrawn liquidity to LPs continuously, targeting a constant expected rate of LVR across the full market horizon.
* **On-chain solvency and Commitment Vaults:** Every swap is checked on-chain against USDC collateral (`1 YES + 1 NO = 1 USDC` redemption invariant). PREDICT's Commitment Vault (`initializeVault`, `vaultCommit`, `launchVaultMarket`) also allows groups to set initial odds collectively and convert committers directly into LP shareholders, or refund `1:1` if the launch threshold is not met.

### Why pm-AMM Beats Alternatives for Social Chat Markets

| Mechanism | Why It Breaks for Chat-Native Social Pools | How PREDICT pm-AMM Solves It |
|---|---|---|
| **Order Book (CLOB)** | Requires active market makers quoting continuous two-sided spreads. Works well for deep global events (which is why Wagenn routes `/predict` to Polymarket), but leaves a 15-minute or 3-hour group market with empty books, wide spreads, and failed fills. | Instant, deterministic two-sided execution from the first `$2` to `$10` seed with zero active market makers. |
| **Constant-Product AMM (`x · y = k`)** | Designed for unbounded assets under geometric Brownian motion, not `[0, 1]` binary payoffs. Traps capital at price extremes and exposes LPs to unbounded LVR near expiry, making Co-Host LPing structurally unprofitable. | Concentrates depth near `50%`, reduces exposure at extremes, and decays liquidity with `√(T - t)` to bound and stabilize expected LP LVR. |
| **LMSR** | Guarantees continuous quotes, but behaves as a subsidized market maker with a fixed worst-case subsidy (`b · ln(2)`). LVR is non-uniform across prices (elevated at extremes) and there is no built-in time-decaying liquidity release for profit-seeking LPs. | Uniform fractional LVR across prices plus continuous time-decaying liquidity withdrawal, allowing LPs to model fee revenue against predictable LVR. |
| **Parimutuel Pools** | Needs no LPs to launch, but locks funds until resolution with no live executable odds or early exit. Users cannot take profit mid-event, cut losses, or react to breaking news during a livestream. | Continuous on-chain price discovery, instant early exits, and `1:1` `YES + NO` collateral redemption before or after expiry. |

### What pm-AMM Makes Possible in Wagenn

1. **Instant micro-seeded chat markets:** Any group can launch a `$5` seeded market (a 15-minute Pyth price sprint or a 180-minute livestream call) and take live USDC or SOL wagers immediately without waiting for external liquidity providers.
2. **Viable Co-Host LPing (`/join <code> cohost <usd>`):** Because dynamic liquidity decay prevents LPs from getting wiped out by end-of-market arbitrage and the `PREDICT` program streams `200 bps` swap fees (with Wagenn routing `30%` of its `100 bps` creator share to LPs), community members can co-fund pools economically rather than subsidizing losses.
3. **Live odds cards and mid-event exits:** Every swap updates on-chain reserves in real time, streaming over Helius WebSockets into Wagenn's tiered `CardBroadcaster` so group members watch probabilities move live and can exit before settlement.
4. **Crowd-bootstrapped market launches:** Using PREDICT's Commitment Vault instructions, communities can discover opening odds through pre-launch commits instead of relying on an admin to guess the starting probability.

---

## Verified Solana Mainnet Proofs

All core flows have been executed on Solana mainnet. Full logs covering 34+ pm-AMM transactions are archived in [`docs/wagenn_build_memory.md`](docs/wagenn_build_memory.md) and [`docs/reports/`](docs/reports/).

| Lifecycle Proof | Engine | Mainnet Transaction |
|---|---|---|
| Vault market launch (`WGN-WRVY`, `DozPPy...`) | Social pm-AMM | [Solscan](https://solscan.io/tx/3yDGc3xRLeoT1LcH1K8XoBrJZmARgJ1Q4qmKPKbVJXT3ZdjWj2fS8D2QMtLJ4TgB6jYCrPHkWxZ3gqHBNm9RePmr) |
| Co-Host LP deposit (`depositLiquidity`) | Social pm-AMM | [Solscan](https://solscan.io/tx/2Rmg34gPx6LhchfuRPSdhgKE95p7JWQKGKLr5fCms6bYmzKEDavYuMCLSsPmJv1g5e7sQuNmeDxjtghaUzgcdKGk) |
| Gasless USDC wager + 2-ATA setup | Social pm-AMM | [Solscan](https://solscan.io/tx/4z4a4KtLuTpjr9yCqPaYSqZBc7htixEtmvY7xLy6JmBc7B1awZLxCd63ysWH8UTjjQPZdWifiXSDHyMQ229CYFk4) |
| Gasless SOL wager Tx1 (Jupiter V2 SOL→USDC) | Social pm-AMM | [Solscan](https://solscan.io/tx/5qkyPzixjUnUqattHvxoa3Ufz5SWaWa98tX62wXUnrEZoFoGEXzY1ukW5GPsQTLiAbHBeVf7Fx11SCWfVbonUHC1) |
| Gasless SOL wager Tx2 (pm-AMM `usdcToYes`) | Social pm-AMM | [Solscan](https://solscan.io/tx/2hhtZMBayZfipa6hoS1JwD6h1f7YRV9y9i5gFsRp4esxD5Lo5Jwp4e7Eaw2JefA75QmXVD7FNxL72Dd2CWaQVKB7) |
| Live `PRICE_PYTH` market creation (`WGN-5J88`) | Social pm-AMM | [Solscan](https://solscan.io/tx/22jttPRu1h6r2Cju2nVos8UoCUTwf8bXf2EigAffPxQXbpggVo2E16R1NZCchuqq1QKnZkPYCaoZZSrGTCPjsbi1) |
| Automated Pyth Hermes resolution (`NO`) | Social pm-AMM | [Solscan](https://solscan.io/tx/36GQ1VuDeJRFiNKRFQHZfK7SWefoqXqoxp4NvSmHhoFvk3ADxEnheJNA1ZmbL2VeW78gFcXBhYxT3u6TZDn43UW7) |
| Winner `claimWinnings` + atomic ATA rent reclaim | Social pm-AMM | [Solscan](https://solscan.io/tx/6BCNeDqRguucD7Q7sqKNwXxnGdURhfrozpozrrG8SRatKt9mRdCDcMFLDhutJZZjnSYbcVbeyJnks9HE1Pm55X8) |
| Polymarket Buy (`$5` YES, 2-signer verified) | Global `/predict` | [Solscan](https://solscan.io/tx/VG2omXVkswU4NfD1MvGueDULFipmtCqnkShNWTbN6u4nmLqqLHaUb31afkgt5KAyr3rtnzjRZqDcvggNN1KS5S9) |
| Polymarket Sell exit back to USDC | Global `/predict` | [Solscan](https://solscan.io/tx/bd2aLoARXGQ9XG6kHMDpgrTbbmD4tJzATDZrFAd3by3HipxjVv3gn7hwN7yEYp3DY4yky2Fny1znQHJkzXSRGhF) |

---

## How to Use Wagenn

Set up a wallet once with `/wallet` (generate a fresh Solana keypair or import an existing one), then use the five core workflows below in Telegram or Discord:

1. **Create a Market (`/create`)** *(Operator Only)*  
   Create a Pyth-settled price market (`PRICE_PYTH`) or a custom `SOCIAL` market for any real-world, community, or CT event with an optional leading pool seed (`$2` to `$10` USDC).
   ```text
   # Telegram: Pyth price market ($5 seed)
   /create $5 XRP above 2.50 15m

   # Telegram: Custom social market ($5 seed)
   /create 5 "Will Ansem say "Pumpfun" during his livestream?" 180m

   # Discord: Pyth price or custom social market
   /create raw:$5 XRP above 2.50 15m
   /create raw:5 "Will Ansem say "Pumpfun" during his livestream?" 180m
   ```

2. **Join an Existing Market (`/join`)**  
   Post a live, auto-refreshing market card into any chat using its short market code, or add liquidity as a Co-Host LP.
   ```text
   # Telegram: Post the live market card
   /join WGN-WRVY

   # Telegram: Join and deposit a $10 Co-Host LP tranche
   /join WGN-WRVY cohost 10

   # Discord
   /join code:WGN-WRVY
   /join code:WGN-WRVY cohost:true amount:10
   ```

3. **Place a Wager (`/wager`)**  
   Bet `YES` or `NO` on any active pm-AMM market in `USDC` or `SOL` (relayer-sponsored gas; `$10` minimum in production). Wagenn returns an ephemeral confirmation ticket with a single-use nonce before signing. You can also tap the `$10 / $25 / $50 / $100` quick-bet buttons directly on a market card.
   ```text
   # Telegram: Wager $10 USDC on YES
   /wager WGN-WRVY yes 10 usdc

   # Telegram: Wager 0.1 SOL on NO (auto-swapped via Jupiter V2)
   /wager WGN-WRVY no 0.1 sol

   # Discord
   /wager code:WGN-WRVY side:YES amount:10 asset:USDC
   ```

4. **Trade Global Markets (`/predict`)**  
   Browse trending Polymarket markets or search by keyword via the Jupiter Prediction API. Group queries respond ephemerally so group chats stay clean. Select an event and market, pick a `$5` or `$10` `YES`/`NO` preset, and tap **Confirm** (uses your DM wallet's own SOL for gas). Track and exit open positions anytime via `/portfolio`.
   ```text
   # Telegram: Browse trending markets or search by topic
   /predict
   /predict bitcoin

   # Discord
   /predict
   /predict query:bitcoin
   ```

5. **Resolve a Market (`/resolve`)** *(Operator Only, `SOCIAL` Markets)*  
   Settle a `SOCIAL` market to `YES` or `NO` once the outcome is final. Resolution triggers sequential `autoClaim` payouts and DMs winners, with manual claim buttons also available in `/portfolio`. `PRICE_PYTH` markets settle automatically via the Pyth Hermes resolver and do not require this command.
   ```text
   # Telegram
   /resolve WGN-WRVY YES

   # Discord
   /resolve code:WGN-WRVY side:YES
   ```

> **Quick in-app guides:** Run `/help` inside Telegram or Discord anytime to pull up quick usage instructions and command syntax right in chat.

---

## Command Reference

Telegram registers **11 handlers** (10 menu commands, 7 marked `is_ephemeral: true`, plus `/start`). Discord registers **10 ephemeral slash commands** (9 core plus conditional `/predict`). Claim, private key export, and wallet deletion are native button flows inside `/portfolio` and `/wallet`.

| Command | Syntax | Scope | Description |
|---|---|---|---|
| `/start` | `/start [setup_<code>]` | Telegram DM | Initializes DM tray and supports deep-linked market setup hints |
| `/wallet` | `/wallet` | TG DM · Discord Ephemeral | Generate, import, export, or delete/unbind your self-custodial wallet |
| `/predict` | `/predict [query]` | TG DM/Group (ephemeral) · Discord | Browse and trade live Polymarket markets via Jupiter Prediction API |
| `/portfolio` | `/portfolio` | TG DM · Discord (claim/LP DM-only) | Unified USDC/SOL balances, pm-AMM positions, and Jupiter Prediction Sell/Claim |
| `/wager` | `/wager <code> <yes\|no> <amt> [usdc\|sol]` | Ephemeral Quote | Issues a single-use nonce confirmation ticket and executes a pm-AMM wager |
| `/join` | `/join <code> [cohost] [amountUsd]` | Any Chat | Posts an auto-refreshing market card or adds a Co-Host LP tranche |
| `/cap` | `/cap <usd>` | TG DM · Discord Ephemeral | Sets your per-transaction USDC cap (`$1` min, `$25` default, `$1,000` max) |
| `/link` | `/link [code]` | TG DM → Discord | Generates a 5-min `WGN-XXXX-XXXX` code on Telegram to bind one shared wallet on Discord |
| `/create` | `/create [seedUsd] <spec>` | Operator Only | Creates a `PRICE_PYTH` or `SOCIAL` pm-AMM market (`$2` to `$10` pool seed) |
| `/resolve` | `/resolve <code> <YES\|NO>` | Operator Only | Resolves a `SOCIAL` market via operator allowlist and triggers auto-claim |
| `/help` | `/help` | DM / Ephemeral | Quick in-app command guide |

---

## Live Testing & Fee Responsibility

Wagenn separates operator infrastructure costs from user trading funds across three distinct wallets. Knowing which wallet pays for what makes live testing straightforward whether you are testing the hosted bot or running your own instance.

### Wallet & Fee Breakdown

| Wallet | Config Variable | Asset Needed | What It Pays For |
|---|---|---|---|
| **User Wallet** | Managed via `/wallet` (self-custodial) | **USDC** and/or **SOL** | **Social pm-AMM:** Wager principal (`$10` min USDC or SOL equivalent in prod; `$1` to `$2` USDC or `0.01` to `0.03 SOL` in dev canary mode), Co-Host LP deposits, and ATA rent reimbursement (`max($0.15, 1.25x live rent)`) when new outcome token accounts are created.<br>**Global `/predict`:** Sole fee payer and signer. Pays the USDC stake (`$5` min) **plus all SOL network fees** for buys, sells, and claims (`0.005 SOL` preflight floor enforced; keep `>= 0.01 SOL`). |
| **Relayer Wallet** | `RELAYER_PRIVATE_KEY` | **SOL** (low-balance alert at `0.25 SOL`) | Pays SOL transaction fees (`feePayer`) for all sponsored pm-AMM user wagers: single-tx USDC wagers and both legs of SOL wagers (Tx1 Jupiter V2 SOL→USDC + Tx2 pm-AMM buy). Fronts SPL ATA creation rent (reimbursed by the user) and submits post-resolution `autoClaim` transactions. Never sponsors 0%-fee `YES↔NO` flips and is never used for `/predict`. |
| **Fee-Router / Authority Wallet** | `FEE_ROUTER_PUBKEY` & `FEE_ROUTER_PRIVATE_KEY` | **SOL** (rent + gas) & **USDC** (pool seeds) | `FEE_ROUTER_PUBKEY` receives Wagenn's 1% (`100 bps`) creator fee share from `PREDICT` USDC-leg swaps. When `AUTHORITY_OPS_ENABLED=true`, `FEE_ROUTER_PRIVATE_KEY` signs and pays SOL rent/gas for market creation (`~0.034 SOL` account rent observed per market), seeds initial pool liquidity (`$2` to `$10` USDC), and signs `PRICE_PYTH` auto-resolutions and operator `/resolve` calls. |

### How to Run a Live Test

**Option A: Testing on the hosted bot**  
The hosted Railway instance already funds the Relayer and Fee-Router wallets. You only need to fund your personal wallet from `/wallet`:

1. **Test `/predict` (Polymarket):** Deposit at least **`$5` USDC** plus **`0.01 SOL`** (for Solana gas and token account rent; preflight blocks balances under `0.005 SOL`). Run `/predict`, pick a liquid multi-day market, buy `$5` YES or NO, then open `/portfolio` to track and sell the position back to USDC.
2. **Test Social pm-AMM (`/wager`):** Deposit at least **`$10.50` USDC** (covers the `$10` production minimum wager plus first-time outcome ATA rent reimbursement) or **`$10+` worth of SOL**. You do not need extra SOL for gas on USDC wagers because the hosted relayer covers the network fee. Run `/join <code>` and wager via the card buttons or `/wager`.

**Option B: Self-hosting a live instance**  
Before enabling `LIVE_TRADING_ENABLED=true` (and optionally `AUTHORITY_OPS_ENABLED=true`), fund all three wallets on Solana mainnet:

1. **Relayer wallet (`RELAYER_PRIVATE_KEY`):** Fund with at least **`0.30 SOL`** (stays above the `0.25 SOL` low-balance threshold and covers sponsored wager fees and ATA rent fronting).
2. **Fee-Router / Authority wallet (`FEE_ROUTER_PRIVATE_KEY`):** Fund with **`0.10+ SOL`** (each created pm-AMM market consumes roughly `0.034 SOL` in account rent, plus resolution tx fees) and **`$10+` USDC** if creating seeded pools (`$2` to `$10` per market).
3. **Test user wallet (`/wallet`):** Fund with USDC (and `0.01 SOL` if testing `/predict`). Keep `DEV_SAFETY_CAPS=true` if you want to test pm-AMM loops cheaply with `$1` to `$2` wagers before switching `DEV_SAFETY_CAPS=false` for the `$10` production floor.

### Mainnet Wallet Addresses & Pre-Test Funding

* **Relayer Wallet (`RELAYER_PUBLIC_KEY`):** `J7VGjxQD4UDmST94o73jAWVt8VSUFC9nAutStaEiuVPZ`
* **Fee-Router / Authority Wallet (`FEE_ROUTER_PUBKEY`):** `9F15drRNcZM15TrS2qbdE76pR7kUNTepRAKUirBdqcL8`

Before running a live mainnet test, confirm that both infrastructure wallets hold at least their minimum operating balances alongside your personal test wallet:

* **Relayer Wallet:** At least `0.30 SOL` (stays above the `0.25 SOL` low-balance threshold and covers sponsored pm-AMM transaction fees and ATA rent fronting).
* **Fee-Router / Authority Wallet:** At least `0.10 SOL` (covers roughly `0.034 SOL` in account rent per created market plus resolution gas) and `$10+ USDC` (covers `$2` to `$10` USDC initial pool seeds).
* **Your Test Wallet (`/wallet`):**
  * For `/predict` (Polymarket): At least `$5 USDC` and `0.01 SOL` (`0.005 SOL` preflight floor enforced for gas).
  * For social pm-AMM (`/wager`): At least `$10.50 USDC` (covers the `$10` production minimum plus first-time outcome ATA rent reimbursement) or `$10+` worth of SOL. If running in dev canary mode (`DEV_SAFETY_CAPS=true`), `$2.50 USDC` or `0.03 SOL` is sufficient.
  * 

---

## Key Mechanics & Security Invariants

### Self-Custodial Wallet Architecture
* **Generate or import:** Users can generate a fresh Ed25519 keypair or import an existing Solana private key (Base58, CLI JSON array, or `.json` file up to 4 KB). Telegram imports only work in DM, and the bot deletes the user's message immediately even if parsing fails.
* **Encryption & memory hygiene:** Keys are encrypted at rest with **AES-256-GCM** (32-byte hex KEK via `WAGENN_MASTER_KEK_HEX`, random 12-byte IV, 16-byte auth tag). Plaintext secret buffers and keypairs are zero-filled in `finally` blocks immediately after signing.
* **Safe export & delete:** Private key export is DM-only inside `<tg-spoiler>` tags with **30-second auto-delete**. Wallet deletion refuses while LP positions remain active (`WALLET_HAS_ACTIVE_LP`) and uses optimistic state guards.

### Transaction & Provider Hardening
* **Cryptographic signature verification (`/predict`):** Before submitting any externally built Jupiter transaction, Wagenn validates `feePayer === userWallet`, accepts only pre-signed 64-byte non-zero external signer slots (failing closed on any unsigned external signer), rejects stale block heights and oversized transactions (`>1,232` bytes), runs mandatory RPC simulation, and verifies every required Ed25519 signature via Node `crypto.verify`.
* **Strict provider gating:** Polymarket executes end-to-end; Kalshi is discovery and quote-only (`KALSHI_BUYS_DISABLED`); BisonFi (`provider: "bisonfi"` or `BISON-` IDs) is stripped from browse, search, and positions and rejected before any `/orders` call.
* **Failure isolation & callback integrity:** `/portfolio` isolates Jupiter Prediction reads behind a 4-second timeout so upstream errors leave core balances and positions untouched. Telegram enforces single-ack callback ownership, SHA-256 constant-time webhook secret verification (`1 MiB` body cap), and single-use 60s confirmation nonces.
* **Spend & rate guardrails:** User-configurable per-transaction cap (`$25` default, `$1,000` max) plus velocity limits (`5 tx/min`, `40 tx/day`).
* **Protected-file double-gating:** Automated tests enforce both exact SHA-256 hash pinning and a clean `git diff HEAD` across 9 critical files.

### Dynamic Pyth Feeds, Card Broadcaster & Fees
* **Pyth Hermes discovery:** Instant zero-network fast path for `SOL`, `BTC`, and `ETH`, plus dynamic `Crypto.<TICKER>/USD` discovery via `@pythnetwork/hermes-client` with strict ambiguity rejection (`NO_ACTIVE_FEED` / `AMBIGUOUS_FEED`) and a 120s price freshness gate. The auto-resolver polls on `PYTH_POLL_INTERVAL_MS` (default `15s`) using an isolated authority signer.
* **Tiered card refresh:** `CardBroadcaster` ticks every `2s` with activity-based throttling (**HOT:** `5s / 100 bps`, **WARM:** `20s / 200 bps`, **IDLE:** `60s / 500 bps`) fed by Helius WebSocket `poolCache` (`15s` staleness threshold).
* **Fee economics:** The on-chain `PREDICT` program charges `2%` (`200 bps`) on USDC-leg swaps (`50%` DAO / `50%` market creator; `0%` on `YES↔NO` flips). Wagenn's `1%` (`100 bps`) creator share splits **30% LP / 10% creator / 20% group admin / 40% Wagenn** with strict integer conservation.

---

## Tech Stack

| Layer | Technology |
|---|---|
| **Runtime & Language** | Bun `1.4.5`, TypeScript `5.9.3` (`strict`) |
| **HTTP & Webhooks** | `hono` `4.13.23`, `Bun.serve` (`/health`, `/webhook/tg`, `/api/metrics`) |
| **Chat Platforms** | `grammy` `1.48.0` (Telegram), `discord.js` `14.28.1` (Discord) |
| **Solana & DeFi** | `@solana/web3.js` `1.98.4`, `@solana/spl-token` `0.4.15`, `@anchor-lang/core` `1.2.2`, `@pm-amm/sdk` `0.2.0` |
| **Oracles & APIs** | `@pythnetwork/hermes-client` `3.1.0`, Jupiter Swap V2 & Prediction API v1 (native `fetch`) |
| **Database & Validation** | PostgreSQL, `drizzle-orm` `0.45.4`, `postgres` `4.2.0`, `drizzle-kit` `0.31.11`, `zod` `4.6.7` |
| **Deployment** | Railway (`Dockerfile` on `oven/bun:1-alpine`, non-root `bun` user, `/health` probe) |

---

## Local Setup & Testing

```bash
# 1. Install dependencies
bun install

# 2. Configure environment (mainnet RPCs required; devnet/testnet rejected at boot)
cp .env.example .env

# 3. Run Drizzle migrations
bun run db:migrate

# 4. Typecheck and run the full test suite (1,060 pass / 0 fail / 5,946 assertions / 45 files)
bun run typecheck
bun test

# 5. Start locally (dev watch or production-like with auto-migration)
bun run dev
# or: bun run scripts/start-prod.ts
```

### Key Environment Variables (see `.env.example`)

* **Required Core (Mainnet):** `DATABASE_URL`, `HELIUS_RPC_URL`, `HELIUS_WS_URL`
* **Safety & Mode:** `DEV_SAFETY_CAPS` (defaults to `true` for `$1/$2` canary bounds; set `false` in production for the `$10 / $25 / $50 / $100` ladder), `LIVE_TRADING_ENABLED`, `AUTHORITY_OPS_ENABLED`
* **Custody & Relayer (when live trading enabled):** `WAGENN_MASTER_KEK_HEX` (64 hex chars), `RELAYER_PRIVATE_KEY`, `FEE_ROUTER_PUBKEY`, `FEE_ROUTER_PRIVATE_KEY` (for authority ops)
* **Bots:** `TG_BOT_TOKEN`, `TG_MODE` (`webhook` | `polling`), `TG_WEBHOOK_SECRET`, `PUBLIC_BASE_URL`, `ADMIN_TG_USER_IDS`, `DISCORD_BOT_TOKEN`, `DISCORD_APP_ID`, `DISCORD_GUILD_ID` (omit for global slash registration), `ADMIN_DISCORD_USER_IDS`
* **Pyth & Jupiter:** `PYTH_RESOLVER_ENABLED`, `PYTH_API_KEY`, `JUP_PREDICT_ENABLED`, `JUPITER_API_KEY`

---

## Known Limitations

* **Operator-gated `/create` and `/resolve`:** Market creation and `SOCIAL` market settlement are currently restricted to `ADMIN_TG_USER_IDS` and `ADMIN_DISCORD_USER_IDS` rather than open to group members or external market hosts.
* **Single-environment KEK custody:** Wallet encryption reads a static 32-byte hex key from `WAGENN_MASTER_KEK_HEX` directly without KMS envelope encryption or automated key rotation.
* **Limited `/predict` provider execution:** Polymarket trades end-to-end, while Kalshi is restricted to discovery and quotes (`KALSHI_BUYS_DISABLED`) and BisonFi is excluded entirely.
* **Preflight copy mismatch on `/predict`:** The SOL gas preflight enforces a `0.005 SOL` minimum balance, while the user-facing error prompt asks users to deposit at least `0.01 SOL`.
* **Platform scope:** Wagenn currently ships on Telegram and Discord only, with no native X (Twitter) bot execution yet.

---

## Post-Hackathon Roadmap

Wagenn v1 was built for the Solana Perps and Prediction Markets Hackathon. Planned post-hackathon upgrades directly address the limitations above and expand distribution:

1. **Decentralized & Scoped `SOCIAL` Resolution**
   * **In-group social markets (Telegram & Discord):** Replace single-operator `/resolve` with either a multi-sig quorum (group admins and Co-Host LPs signing off on the outcome) or a bond-backed optimistic resolution flow with a dispute window so no single user holds unilateral settlement power.
   * **X / public social markets:** Assign resolution privileges to designated user social accounts scoped strictly to specific markets (for example, a verified creator, livestream host, or appointed community resolver authorized to settle only that market).
2. **Permissionless Market Creation**  
   Open `/create` beyond the operator allowlist so group admins and verified community hosts can launch seeded `PRICE_PYTH` and `SOCIAL` pools directly with configurable spam and seed guardrails.
3. **KMS Envelope Encryption & Key Rotation**  
   Upgrade custody from a static `WAGENN_MASTER_KEK_HEX` environment key to KMS-backed envelope encryption with zero-downtime key rotation, and evaluate session-key or MPC signing models.
4. **Expanded `/predict` Venue Adapters & Preflight Alignment**  
   Align the `/predict` SOL preflight check and user-facing copy cleanly, and add dedicated execution adapters for Kalshi or `atomic_swap` venues once programmatic trading support stabilizes on Jupiter Prediction API.
5. **X (Twitter) Bot Integration**  
   Bring the shared self-custodial wallet and market lifecycle natively to X so users can spin up markets from posts or replies, wager via linked accounts, and settle public social wagers right where conversations happen.

---

## License

Licensed under the [Apache-2.0 License](LICENSE).
