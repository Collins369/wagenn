# WAGENN — Complete Product & Technical Architecture Blueprint (v2.3 — Mainnet-First, Locked + Phase 6 X Distribution Spec)

**Project:** Wagenn  
**Target Event:** Solana Perps & Prediction Markets Hackathon (`hackathons.solana.com/hackathons/perps-and-prediction-markets`)  
**Submission Deadline:** Tuesday, December 8, 2026 — 4:00 PM ET  
**Target Tracks:**  
1. **Solana Foundation Main Track ($50,000)** — Judged by Phoenix, World, and Solflare on real-world consumer usability, working product, and launch video.  
2. **PREDICT Spark Bounty ($1,000 investment + up to $25,000 Backable/Futard.io support)** — Weighted #1 on real, verifiable mainnet on-chain traction on PREDICT's pm-AMM (`GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y`) and #2 on technical rationale for why dynamic pm-AMM beats CLOB, LMSR, and constant-product (`x * y = k`) AMMs.

---

## 1. Executive Thesis & Product Positioning

**Prediction markets, natively inside the chats where crypto lives—without fragmenting liquidity or clogging the conversation.**

Wagenn turns ordinary group-chat debates in **Telegram** and **Discord** into live, 100% collateralized on-chain Solana binary markets (`YES / NO`). Rather than forcing users to leave their chat, sign browser popups, or fragment liquidity into 500 separate copies of the same question, Wagenn acts as the **origination, cross-group syndication, DM wallet execution, and auto-resolution layer** directly on top of **PREDICT's dynamic pm-AMM**.

### What Makes Wagenn Structurally Different
1. **1 Canonical Market Across 100+ Chats:** A single Solana `market_pda` lives simultaneously inside dozens or hundreds of Telegram groups and Discord servers. Every trade from any group hits one unified liquidity pool and syncs live odds across every connected chat.
2. **Co-Host Syndication Deepens Liquidity as Markets Go Viral:** Any external group can pull an active market into their chat via `/join <code>`. Groups joining as **Co-Hosts** inject a fresh Liquidity Tranche via `depositLiquidity()` (scaling pool depth $L$ price-neutrally) and can attach a **Conviction Fade** (`swap()`) that immediately reprices the market across every connected chat—turning inter-group rivalry into liquidity and volume.
3. **Zero Mini-App Friction (Pure DM Wallets):** Users onboard in **< 2 seconds** inside Bot DM (Telegram or Discord) via AES-256-GCM encrypted Ed25519 keypairs with server-enforced spend caps, exportable private keys, and exploit-proof zero-SOL gas sponsorship for USDC-only users.
4. **Zero-Clutter Ephemeral UX:** Shared market cards edit in-place on a 3-tier priority broadcaster (5s hot cadence), while private live-price quotes and slippage confirmations render as **single-user ephemeral messages** (Telegram Bot API 10.3 `ephemeral_message_parameters` + Discord `MessageFlags.Ephemeral`) that **auto-unsend the instant the user confirms or cancels**.
5. **USDC & SOL Native (Solana) → Multi-Chain USDC (Post-Hackathon):** Users wager in USDC (even with `0.000 SOL` in their wallet) or SOL today, while the chain-agnostic registry is structured to expand to USDC across major active chains and EVM L2s (Base, Arbitrum, Ethereum, BNB) post-hackathon.

---

## 2. Locked Economics, Pricing & Settlement Mechanics

### 2.1 Why Dynamic pm-AMM Beats CLOB, LMSR, and `x * y = k`
PREDICT's live Anchor program (`GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y`, MIT-licensed) implements Paradigm's **Dynamic pm-AMM**, purpose-built for short-duration, thin-liquidity outcome markets:

| Mechanism | Failure Mode in Chat-Native Markets | How PREDICT Dynamic pm-AMM Fixes It |
|---|---|---|
| **CLOB Order Book (Polymarket-style)** | Requires active professional market makers; obscure group questions sit with empty books and 30–50¢ spreads. | Continuous algorithmic quotes from trade #1 as soon as initial liquidity is committed. |
| **Constant Product (`x * y = k` / Pump.fun curve)** | Spreads liquidity uniformly across $(0, \infty)$; bleeds LPs severely as outcome odds move toward 0¢ or 100¢ near expiry. | Concentrates liquidity around 50¢ via $V(P) = L\,\phi(\Phi^{-1}(P))$ and pulls liquidity away from 0¢/100¢ extremes. |
| **LMSR** | Forces the creator or protocol to absorb an unbounded/subsidized maximum loss ($b \ln 2$) for every new market. | Fully self-funded by community Commitment Vaults; no protocol subsidy bankroll required. |
| **Shared Passive Global Vault** | Suffers fatal adverse selection—group insiders drain passive global LPs on niche, permissionless chat questions. | Local, opt-in liquidity via Commitment Vaults & Co-Host tranches where context-aware communities seed the pot and earn fees. |

**Dynamic pm-AMM Invariant & Time Decay:**
$$(y - x)\,\Phi\!\left(\frac{y - x}{L\sqrt{T - t}}\right) + L\sqrt{T - t}\,\phi\!\left(\frac{y - x}{L\sqrt{T - t}}\right) - y = 0$$
- $x, y$: Pool reserves of YES and NO outcome tokens.
- $L_t = L_0\sqrt{T - t}$: Active liquidity scales down smoothly as expiry $T$ approaches, continuously releasing capital back to LPs so expected Loss-vs-Rebalancing (LVR) stays uniform and last-second informed snipers cannot wipe out chat LPs.
- Prices strictly remain in $(\$0.00, \$1.00)$ with $\text{Price}(\text{YES}) + \text{Price}(\text{NO}) = \$1.00$ before swap fees.

### 2.2 100% Full Collateralization, Wins, Losses & Early Cash-Out
Every circulating pair of `1 YES + 1 NO` share is permanently backed by **exactly `$1.00 USDC`** locked inside the Solana program vault, enforced on-chain on every swap. Even a $30 friend-group pool can **never** become insolvent.

- **Hold to Expiry (Win):** Every winning share redeems for **exactly `$1.00 USDC`** at **0% redemption fee**. Users choose 1-tap **`[ Claim USDC ]`** or **`[ Claim SOL ]`** (instant Jupiter `USDC → SOL` conversion).
- **Hold to Expiry (Loss):** Losing shares expire at **`$0.00`**. Their USDC remains in the vault to fund winning payouts.
- **Early Cash-Out (Take Profit / Cut Loss):** Traders never have to wait for resolution. Tapping `Cash Out` sells YES/NO shares back into the pm-AMM at live odds (minus the 2% USDC-leg swap fee) and credits USDC immediately.

### 2.3 Commitment Vault Seed Money: Refund vs. LP
Markets originate via PREDICT **Market Type 04 (Binary Commitment Vault)**—or an instant upfront seed (Market Type 01/02) if a creator funds the minimum floor immediately:

- **Funding Phase (`FUNDING`):** Members commit USDC on `YES` or `NO` toward a target liquidity floor (e.g., `$50 USDC` for small groups, `$250 USDC` for alpha channels). Committing is **not a directional bet**—the YES/NO ratio sets the opening market odds (e.g., `$30 YES / $20 NO` opens the live pool at `60¢ / 40¢`).
- **If Target Is NOT Met by Funding Deadline (`REFUNDED`):** **100% refunded 1:1 in USDC** via claim transaction. Zero dead $4 ghost pools ever open.
- **If Target IS Met (`THIN` / `LIVE`):** **Not refunded—becomes active LP liquidity.** The vault launches a live dynamic pm-AMM pool and committers receive proportional LP positions. As time decays ($L_t = L_0\sqrt{T - t}$), released capital plus residual settlement value returns to LPs alongside Wagenn's `0.30%` LP fee rebate.
- **Honest LP Risk Disclosure:** Wagenn never markets LP deposits as risk-free yield. LPs earn when chats trade back and forth, and absorb bounded directional LVR if odds move straight to 100¢ with zero two-way volume.

### 2.4 Locked Fee Mechanics & Waterfall (0% Extra Tax on Traders)
**Where the 2.00% fee comes from:** The 2.00% fee is **deducted directly from the trader's USDC** inside PREDICT's Anchor program on every swap touching USDC:
- **Entry (`usdcToYes` / `usdcToNo`):** On a `$10.00 USDC` wager, the contract skims `$0.20` (`$0.10` PREDICT Protocol + `$0.10` Market Creator) before pricing; the remaining `$9.80 USDC` enters the pm-AMM to buy shares.
- **Early Exit (`yesToUsdc` / `noToUsdc`):** On a `$15.00 USDC` gross cash-out, the contract deducts `$0.30` (`$0.15` PREDICT + `$0.15` Creator) and sends `$14.70 USDC` net to the trader.
- **0% Fee Operations:** Winning redemptions (`claimWinnings`), `YES ↔ NO` swaps, Commitment Vault deposits/refunds, and `depositLiquidity` carry **0% swap fee**.

Because Wagenn's backend submits `create_market` with **Wagenn's Fee-Router Wallet** as the on-chain `creator`, Wagenn receives the `1.00%` creator fee and splits it transparently in `fee_ledger` using exact integer micro-USDC (`e6`) math:

| Recipient | % of Trade Volume | % of Collected 1% Creator Fee | Per $100,000 Volume | Distribution & Anti-Sybil Rule |
|---|---:|---:|---:|---|
| **PREDICT Protocol** *(hardcoded on-chain)* | **1.00%** | — | $1,000 | Dynamic pm-AMM & Commitment Vault engine. |
| **Pool & Co-Host LPs** | **0.30%** | 30% | $300 | **Pro-rata** by LP liquidity share (`L`) across initial Commitment Vault seeders + Co-Host `depositLiquidity` contributors. |
| **Creators & Group Admins** | **0.30%** | 30% | $300 | **Pro-rata:** `0.10%` fixed royalty to original market creator + `0.20%` to the chat admin whose card drove the trade (if the same group created & drove volume, they earn full `0.30%`). Admin slice requires Co-Host tier or `$250` organic volume from `≥ 5` unique wallets. |
| **Wagenn Treasury** | **0.40%** | 40% | $400 | Net platform revenue + absorbs `~$0.0007–$0.003/tx` SOL relayer transaction fees for USDC-only users (plus remainder dust / unverified Mirror admin slice). |

### 2.5 Supported Assets & Swap Execution Strategy
- **USDC (Mainnet Native — `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`):** Direct 1-step call to PREDICT `swap("usdcToYes" | "usdcToNo" | "yesToUsdc" | "noToUsdc")`.
- **SOL (Direct Live Jupiter 0-bps Instruction Builder — Mainnet-First):**
  - On SOL/USDC, deep liquidity sits across concentrated liquidity pools (Orca Whirlpools, Raydium CLMM, Meteora DLMM, JupiterZ RFQ) requiring live tick arrays and ALTs. Using Jupiter's **0-bps instruction builder** (`/swap/v1/quote` + `/swap/v1/swap-instructions` or Swap V2 `/build`, **0% Jupiter platform fee**) pays only the underlying pool fee (~1–4 bps) and avoids burning hackathon days hand-rolling CLMM tick math.
  - **No Devnet Mock Bridge:** `src/core/jupiter.ts` wires directly to the live mainnet **Jupiter 0-bps Swap API** against mainnet USDC (`EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`). All instruction paths are dry-run verified via `connection.simulateTransaction()` against live mainnet state before broadcast.
- **Post-Hackathon Multi-Chain Expansion:** Keep canonical market hashes, chat syndications, and user ledgers chain-agnostic from Day 1. Post-hackathon, attach EVM execution adapters for **USDC on Base, Arbitrum, Ethereum, and BNB** behind the identical Telegram/Discord interface.

---

## 3. Cross-Group Market Syndication ("1 Market Across 100+ GCs")

### 3.1 Canonical Market Origination
1. **Structured Price Templates (`PRICE_PYTH` — Auto-Resolved):**
   - Command: `/wager SOL above 210 by Sun 23:59 UTC`
   - Normalized schema: `{ asset, pythFeedId, operator, strikePriceE6, expiryTs }`.
   - `canonical_hash = sha256(normalized_schema)`. Matching questions across different chats automatically bind to the **single canonical `market_pda`**.
2. **Custom Social Bets (`SOCIAL` — Badged Admin-Resolved):**
   - Command: `/wager "Will Alex hit Diamond tonight?" 6h`
   - Permanently stamps the designated resolver (`Admin: @handle`) on every card and issues a short share code (e.g., `WGN-84K2`).

### 3.2 Two-Tier Syndication for Joining Ongoing Live Markets (`/join <code>`)
Commitment Vaults close once a market launches. When Group B pulls an *already live* market into their chat:

| Tier | Entry Requirement | On-Chain Pool Impact | Economic & Social Unlocks |
|---|---|---|---|
| **Tier 1: Co-Host Join (Liquidity Gate)** | Group B's admin (or a quick Group B mini-pool) contributes a **Liquidity Tranche** (e.g., `$25–$50 USDC` or SOL equiv.) via `depositLiquidity()` **plus** an optional **Conviction Entry / Fade** (`swap()` on YES or NO). | 1. `depositLiquidity()` increases global pool depth $L$ **price-neutrally** (preventing instant arb sniping).<br>2. Optional directional `swap()` **immediately reprices the market** across every connected chat and broadcasts a compact rivalry pulse (`⚡ Alpha Chat co-hosted +$25 depth & faded NO — 65¢ → 59¢`). | Unlocks **Co-Host badge**, **pro-rata `0.30%` LP share**, and **`0.30%` Admin rev-share** on every wager tapped inside Group B. |
| **Tier 2: Open Mirror ($0 Upfront)** | **$0 upfront.** Any chat can mirror the card and bet immediately. | Drives immediate directional trading volume and repricing on the shared pool. | **0% Admin rev-share** until Group B deposits a Co-Host Liquidity Tranche *or* crosses an anti-Sybil organic volume floor (`$250` from `≥ 5` unique wallets). |

---

## 4. Zero-Clutter Chat UX, DM Wallets, Safe Relayer Sponsorship & Guardrails

### 4.1 DM-Only Wallet Setup (No Mini App Friction)
1. **Trigger from Group Chat:** First-time user taps `[ 🟢 YES $5 ]` on a card → receives a private ephemeral prompt: *"No wallet yet. Tap to generate one in 2 seconds → `[ ⚡ Setup Wallet in DM ]`"* (Telegram deep-link `t.me/wagenn_bot?start=setup_WGN84K2`; Discord DM trigger).
2. **Instant Provisioning (< 200 ms):** Bot generates a fresh Solana Ed25519 keypair, encrypts the 64-byte secret key using **AES-256-GCM envelope encryption** (with a 32-byte `WAGENN_MASTER_KEK_HEX` stored strictly in Railway encrypted environment variables, never in Postgres), and scrubs plaintext buffers from memory immediately after signing (`buf.fill(0)`).
3. **DM Control Panel:**
   - Copyable Solana deposit address (accepts **USDC** and **SOL**; when a user deposits USDC from Phantom or an exchange, the sender automatically pays the user's USDC ATA creation).
   - Default per-trade spend cap **`$25.00 USDC`** (user-adjustable via `/cap <usd>`).
   - **`[ 🔑 Export Private Key ]`** — posts key in DM and **auto-deletes after 30 seconds** for full self-custody.
   - **`[ 💸 Withdraw ]`**, **`[ 📊 Portfolio & Cash Out ]`**, **`[ 🏆 Claim Winnings ]`**, and **`[ ↩️ Back to Market ]`**.

### 4.2 Safe Zero-SOL Sponsorship for USDC-Only Users & Relayer Anti-Drain Rules
Users with **`0.000 SOL` (pure USDC balance)** can safely deposit, wager, cash out, claim winnings, and withdraw **without ever holding SOL**, while keeping Wagenn's relayer mathematically immune to gas and rent-draining attacks:

1. **Why Standard Wash-Trading Cannot Farm Wagenn:**
   - A malicious admin wash-trading USDC pays **2.00% (`$20` per `$1,000`)** on every swap and can earn at most **0.60% (`$6`)** in combined Admin + LP rebates—a guaranteed **`-$14` net loss per leg** while Wagenn nets `+$4.00` against `~$0.001` in SOL gas.
2. **Exploit 1 Fix — Hard Minimum Wager Floor (`$1.00 USDC` or `0.01 SOL`):**
   - Prevents penny-bet dust spam (`$0.01` bets). At `$1.00`, Wagenn's `0.40%` treasury cut is **`$0.004`**, which exceeds Solana base + priority tx fees (`~$0.0007–$0.003` at ~$66/SOL), making every single sponsored trade cash-flow positive from trade #1.
3. **Exploit 2 Fix — Atomic Dynamic USDC Rent Reimbursement (Neutralizes ATA `CloseAccount` Drain):**
   - **Never hardcode Solana rent:** Under Solana's phased **SIMD-0437** rent reduction (Step 2 active at `5,080 lamports/byte` = **`0.00148844 SOL` / `~$0.10`** for a 165-byte SPL token account; Step 3 halving further to `0.000754475 SOL` / `~$0.05`), Wagenn MUST read exact rent dynamically via `connection.getMinimumBalanceForRentExemption(165)`.
   - **Repeat bets, early exits, claims (ATA already exists):** **`$0.00` rent fee** — Wagenn sponsors the Solana tx fee completely free out of its `0.40%` slice.
   - **First entry into a new market side (ATA does not exist yet) for a USDC-only user:** Inside the **exact same atomic transaction** where the Wagenn Relayer fronts the `0.00148844 SOL` ATA rent deposit, Wagenn appends an SPL USDC transfer of `max($0.15, live_rent_usd * 1.25)` from the user's USDC wallet → Wagenn Relayer (disclosed transparently in the quote: `New market setup: ~$0.15 USDC`). Even if an attacker immediately exports their private key and calls `CloseAccount` to pocket the `~$0.10` SOL rent, they already paid `$0.15 USDC` for it—making ATA farming **strictly negative-EV**.
   - **Atomic `CloseAccount` Rent Reclaim on Full Exit/Claim:** When a user fully sells out (`balance === 0`) or claims winning shares via Wagenn, Wagenn appends an atomic SPL `CloseAccount` instruction returning the outcome ATA's SOL rent deposit straight back to the Wagenn Relayer (and credits back a free next-market setup for loyal users).
4. **Exploit 3 Fix — Never Sponsor 0%-Fee `YES ↔ NO` Swaps:**
   - PREDICT charges `0%` fee on `YES ↔ NO` flips. Wagenn excludes `YES ↔ NO` from relayer gas sponsorship (users must hold their own SOL for `YES ↔ NO` flips, or route via USDC) and excludes `YES ↔ NO` swaps from Admin volume attribution.
5. **Strict Relayer Hardening:**
   - **Program Whitelist:** Relayer ONLY co-signs server-constructed transactions invoking `GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y`, SPL Token / ATA, ComputeBudget, and Jupiter V2. Never co-signs arbitrary instructions.
   - **Velocity Limits & Alerts:** Max **5 sponsored txs/minute** and **40 sponsored txs/day** per user; automated Telegram admin alert if relayer balance drops below **`0.25 SOL`**.

### 4.3 Ephemeral Private Quotes & Instant Unsend (Zero Chat Clog)
- **Telegram (Bot API 10.2 / 10.3):**
  - Uses `ephemeral_message_parameters: { receiver_user_id, callback_query_id }` on `sendMessage` (within the 15-second callback trigger window) to display live quotes, asset toggles (`USDC`/`SOL`), and confirmation buttons **strictly to the wagering user**.
  - Calls **`deleteEphemeralMessage`** the instant the user confirms (after Solana landing) or cancels.
  - Registers `/wallet`, `/portfolio`, and `/claim` with `is_ephemeral: true` via `setMyCommands`.
- **Discord (`discord.js` v14):**
  - Calls `interaction.deferReply({ flags: MessageFlags.Ephemeral })` within 3 seconds, displays the private live quote, and calls **`interaction.deleteReply()`** immediately on confirm or cancel.
- **Fast-Path vs. Stale-Price Confirm-Path:**
  - Every button click queries the in-memory `poolCache` (`< 0.2 ms`) for live execution price and impact.
  - **Fresh Card (`drift ≤ 2¢` AND `impact ≤ 10%` AND ATA exists):** Executes immediately via user's encrypted signer and returns a compact private toast (`answerCallbackQuery` on TG / auto-deleting ephemeral receipt on Discord).
  - **Drifted Card (`drift > 2¢`, e.g., card showed 50¢ but live pool is 65¢) OR High Impact (`> 10%`) OR First-Time ATA Setup:** Pops the private ephemeral confirmation showing exact fill (`Est. Fill: 64.3¢ · +2.1% impact · Shares: 7.62 · Payout: $7.62`) with `[ ✅ Confirm ]`, `[ 🪙 Switch SOL/USDC ]`, `[ ❌ Cancel ]`, then auto-unsends immediately.

### 4.4 Live Market Card & 3-Tier Priority Broadcaster
Driven by a single **Helius `accountSubscribe` WebSocket** listening to PREDICT's program—never blind RPC polling:

```text
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
⚡ WAGENN · LIVE ($284 Pool) · Auto: Pyth
"Will SOL close above $210 on Sun 23:59 UTC?"

YES  65% [█████████████░░░░░░░]  35%  NO
Vol: $1,140 | Chats: 6 | Traders: 34 | Ends: 14h 18m
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
[ 🟢 YES $2 ]  [ 🟢 YES $5 ]  [ 🔴 NO $2 ]  [ 🔴 NO $5 ]
[ 🪙 Asset: USDC ] [ 📊 Position / Cash Out ]
[ 🔗 Co-Host / Share (WGN-84K2) ]
```

| Chat Tier | Condition | Flush Cadence | Min Odds Delta | Platform Protection |
|---|---|---|---|---|
| **Hot** | Trade occurred in chat `< 5 min` ago | Every **5 seconds** | `≥ 1¢` (100 bps) or volume jump | Stays safely below TG's ~20 edits/min/group & 30 req/s global ceiling. |
| **Warm** | Active `< 60 min` ago | Every **20 seconds** | `≥ 2¢` (200 bps) | Collapses intermediate volatility snapshots cleanly. |
| **Idle / Old** | Quiet `> 60 min` (or Discord card `> 1 hr` old) | Every **60 seconds** | `≥ 5¢` (500 bps) + `[ 🔄 Refresh ]` button | Prevents Discord **Error `30046`** (hard edit throttle on messages > 1 hour old). Never auto-edit published Announcement channels (Error `20022`). |

### 4.5 Four Thin-Market Guardrails
1. **Commitment Vault Minimum Floor:** Blocks `$0` empty pools from ever opening for trading.
2. **Honest Status Badges:** `FUNDING ($30/$50)` | `THIN (<$150 depth)` | `LIVE ($150+)` | `LOCKED` | `RESOLVED` | `REFUNDED`.
3. **Pool-Scaled Quick-Bet Presets:**
   - Pool `< $100`: `[$1] [$3] [$5]` (SOL: `0.02 / 0.05 / 0.10`)
   - Pool `$100–$500`: `[$2] [$5] [$10]` (SOL: `0.05 / 0.10 / 0.20`)
   - Pool `> $500`: `[$5] [$15] [$25]` (SOL: `0.10 / 0.25 / 0.50`)
4. **Unaudited Beta Disclosure:** Every DM onboarding message and public `/metrics` page states clearly: *"Beta · PREDICT pm-AMM is currently unaudited · Micro-stakes ($1–$25) recommended."*

---

## 5. Single-Process Bun Architecture & Railway Hosting

### 5.1 Why Single-Process TypeScript on Bun?
Over **99% of Wagenn's end-to-end latency** is network I/O (Telegram/Discord HTTP ~150 ms + Solana slot confirmation ~400–800 ms). Using **TypeScript on Bun** gives direct access to the official `@pm-amm/sdk`, Bot API 10.3 `grammY` hooks, and `discord.js` v14—allowing mainnet-first core completion on Day 1 and live public mainnet traction by Day 3—while keeping the execution core modular enough for a future Rust (`#![forbid(unsafe_code)]`) hot-path upgrade if needed.

Collapsing everything into **one Bun process** eliminates inter-service HTTP/gRPC hops and shares an **in-memory hot pool cache** (`Map<marketPda, PoolState>`) across both bots, the quote engine, and the web metrics server:

```text
                Telegram Groups & DMs          Discord Servers & DMs
                         │                               │
                         └───────────────┬───────────────┘
                                         ▼
┌──────────────────────────────────────────────────────────────────────────────┐
│                 WAGENN-ENGINE (Single Bun Process on Railway)                │
│                                                                              │
│  ┌────────────────────┐   ┌───────────────────────────┐   ┌───────────────┐  │
│  │  Chat Adapters     │   │  In-Memory Hot Pool Cache │   │  Workers      │  │
│  │  • grammY (TG 10.3)│──▶│  Map<marketPda, State>    │◀──│  • Helius WS  │  │
│  │  • discord.js v14  │   │  (<0.2ms quotes, 0 RPC)   │   │  • 3-Tier     │  │
│  │  • DM Wallet Flow  │   └─────────────┬─────────────┘   │    Card Sync  │  │
│  │  • Ephemeral Guard │                 │                 │  • Pyth v2    │  │
│  └────────────────────┘                 ▼                 │    Resolver   │  │
│                           ┌───────────────────────────┐   └───────────────┘  │
│  ┌────────────────────┐   │  Execution & Ledger Core  │                      │
│  │  Hono Web Server   │   │  • @pm-amm/sdk + Jup V2   │                      │
│  │  • /webhook/tg     │   │  • AES-256-GCM Signer     │                      │
│  │  • /metrics (HTML) │   │  • Safe Relayer + ATA Fee │                      │
│  │  • /api/metrics    │   │  • 0.3 / 0.3 / 0.4 Split  │                      │
│  └────────────────────┘   └─────────────┬─────────────┘                      │
└─────────────────────────────────────────┼────────────────────────────────────┘
                       ┌──────────────────┴──────────────────┐
                       ▼                                     ▼
          Solana (Helius Staked RPC / WS)         Railway Managed Postgres
          • PREDICT pm-AMM (GV1FM...N16y)         (postgres.railway.internal)
          • Jupiter 0-bps Swap API                • 6 normalized tables
          • Pyth Hermes v2                        • Zero internal egress fees
```

### 5.2 All-in-One Production Hosting: Railway (Hobby Plan)
- **VPS Role:** Strictly local development, `simulateTransaction()` dry-runs, and running `e2e:canary` (micro-stake mainnet canary) via `tmux`. **Zero production workloads remain on the VPS.**
- **Railway Project (100% Production):**
  1. **Service 1 — `wagenn-engine`:** Auto-deploys from GitHub `main` via `Dockerfile` (`oven/bun:1-alpine`). Runs **24/7 always-on** (**App Sleeping OFF**) to preserve persistent Helius WebSocket, Discord Gateway, and background loops. Exposed automatically on free HTTPS (`https://wagenn.up.railway.app` or custom domain via CNAME).
  2. **Service 2 — Managed PostgreSQL:** 1-click Railway Postgres add-on connected over `postgres.railway.internal`.
- **Production Hardening Checklist on Railway:**
  - Region: **`US-East` (Virginia)** or **`EU-West` (Amsterdam)** for minimal RPC/Pyth latency.
  - Billing Safety: Set **`$15/mo` hard usage limit** (expected real cost on Hobby: `$5–$9/mo`).
  - Secrets: Store `WAGENN_MASTER_KEK_HEX`, `RELAYER_PRIVATE_KEY`, `TG_BOT_TOKEN`, `DISCORD_BOT_TOKEN`, `HELIUS_RPC_URL`, and `HELIUS_WS_URL` strictly in encrypted Railway Variables.

---

## 6. Repository Structure & Database Schema

### 6.1 Directory Layout
```text
wagenn/
├── docs/
│   ├── wagenn_blueprint.md         # Master specification (this document)
│   ├── TASK.md                     # Phased sprint tracker, embedded guardrails & exit gates
│   └── wagenn_build_memory.md      # Cumulative engineering memory
├── package.json
├── tsconfig.json
├── drizzle.config.ts
├── Dockerfile                      # oven/bun:1-alpine image for Railway
├── .env.example
├── src/
│   ├── index.ts                    # Boots Hono server, Mainnet Genesis check, Helius WS, TG bot, Discord bot, Workers
│   ├── config.ts                   # Zod-validated environment config (+ Mainnet Genesis & DEV_SAFETY_CAPS)
│   ├── db/
│   │   ├── index.ts                # Drizzle + postgres.js client
│   │   └── schema.ts               # 6 Postgres tables (strict bigint/integer math)
│   ├── wallet/
│   │   ├── crypto.ts               # AES-256-GCM envelope encryption + buffer scrubbing
│   │   └── manager.ts              # DM wallet provisioning, spend-cap, DEV_SAFETY_CAPS, dynamic priority fees & ATA rent
│   ├── core/
│   │   ├── canonical.ts            # SHA-256 Pyth hashing, timestamp sanity guard, 0.3/0.3/0.4 fee split, thin-market presets
│   │   ├── pmamm.ts                # @pm-amm/sdk mainnet wrapper (simulateTransaction gate, vaults, depositLiquidity, swap, resolve, claim)
│   │   ├── jupiter.ts              # Live 0-bps Jupiter Swap API (SOL <-> mainnet USDC)
│   │   └── poolCache.ts            # In-memory Map<marketPda, PoolState> + <0.2ms quote simulator
│   ├── bots/
│   │   ├── telegram.ts             # grammY Bot API 10.3 ephemerals, /wager, /join, DM wallet flow
│   │   ├── discord.ts              # discord.js v14 slash commands, modals, MessageFlags.Ephemeral
│   │   └── cardRenderer.ts         # Shared card formatter (status badges, odds bar, scaled presets)
│   ├── workers/
│   │   ├── heliusListener.ts       # accountSubscribe -> poolCache update -> marks syndications dirty
│   │   ├── cardBroadcaster.ts      # 3-tier priority flusher (5s / 20s / 60s + Discord 30046 guard)
│   │   └── pythResolver.ts         # Pyth Hermes v2 cron crank (15s loop) + settlement alerts
│   └── web/
│       └── server.ts               # Hono HTTP: /webhook/tg, /health, /api/metrics, /metrics HTML
└── scripts/
    ├── verify-phase0.ts            # Read-only ($0 spend) Phase 0 static, SDK, Postgres & Mainnet RPC/WS verifier
    └── e2e-mainnet-canary.ts       # Micro-stake ($1-$2) mainnet canary smoke test (bun run e2e:canary)
```

### 6.2 Postgres Schema Summary (`src/db/schema.ts`)
All monetary columns strictly use integer minor units (`bigint` `usdc_e6` = 6 decimals, `lamports_e9` = 9 decimals) and basis points (`integer` `bps` `0..10000`)—**never floating-point numbers**.

| Table | Primary & Unique Keys | Key Columns | Responsibility |
|---|---|---|---|
| `users` | `id` (UUID PK), `tg_id` (unique), `discord_id` (unique), `wallet_pubkey` (unique) | `username`, `enc_secret_key_b64`, `enc_iv_b64`, `enc_auth_tag_b64`, `max_tx_usdc_e6` (default `25_000_000n`), `default_asset` (`USDC`\|`SOL`) | Unified TG + Discord identity and AES-256-GCM encrypted DM wallet custody. |
| `markets` | `market_pda` (PK), `short_code` (unique), `canonical_hash` (unique nullable) | `market_type` (`PRICE_PYTH`\|`SOCIAL`), `question`, `pyth_feed_id`, `price_operator`, `strike_price_e6`, `expiry_ts`, `resolver_wallet`, `resolver_handle`, `resolution_proof_url`, `winning_side`, `creator_user_id`, `status`, `target_usdc_e6`, `pool_usdc_e6`, `yes_price_bps`, `volume_usdc_e6`, `unique_traders` | Canonical market registry and live cached state for every on-chain PREDICT pool. |
| `group_syndications` | `id` (UUID PK), `unique(market_pda, platform, chat_id)` | `chat_title`, `admin_user_id`, `admin_wallet`, `join_tier` (`ORIGIN`\|`CO_HOST`\|`MIRROR`), `admin_fee_unlocked`, `lp_deposited_usdc_e6`, `volume_usdc_e6`, `card_message_id`, `card_created_at`, `last_rendered_bps`, `last_edited_at`, `last_activity_at`, `is_dirty` | Tracks every TG group and Discord server hosting a canonical market, priority-tier edit timestamps, and admin attribution. |
| `lp_positions` | `id` (UUID PK), `idx(market_pda, user_id)` | `source_chat_id`, `lp_shares_raw`, `usdc_contributed_e6`, `fee_rebate_accrued_e6`, `withdrawn` | Tracks Commitment Vault seeders and Co-Host `depositLiquidity` contributors for pro-rata `0.30%` LP fee rebates. |
| `trades` | `id` (UUID PK), `pm_amm_tx_sig` (unique) | `jupiter_tx_sig`, `market_pda`, `user_id`, `source_platform`, `source_chat_id`, `action` (`COMMIT_YES/NO`, `BUY_YES/NO`, `SELL_YES/NO`), `input_asset` (`USDC`\|`SOL`), `input_amount_raw`, `usdc_amount_e6`, `shares_delta_raw`, `exec_price_bps`, `creator_fee_usdc_e6`, `ata_rent_reimb_usdc_e6` | Immutable audit log powering P&L, receipts, group attribution, and `/metrics` judge telemetry. |
| `fee_ledger` | `id` (UUID PK), `idx(settled, beneficiary_wallet)` | `trade_id`, `market_pda`, `bucket` (`LP_PRO_RATA`\|`CREATOR`\|`GROUP_ADMIN`\|`WAGENN`), `beneficiary_wallet`, `amount_usdc_e6`, `settled`, `payout_tx_sig` | Exact integer accounting of the `0.30% / 0.30% / 0.40%` split from PREDICT's `1.00%` on-chain creator fee. |

---

## 7. Non-Negotiable Engineering Guardrails (Embedded in `TASK.md`)

### Core Architecture, Custody & Economics Guardrails
1. **Verify `@pm-amm/sdk` First — Never Guess Instructions:** Before writing any Solana instruction builder, inspect `https://predict-pm-amm.dev/llms.txt`, `https://predict-pm-amm.dev/hackathon.md` (strictly for verifying instruction signatures and account PDAs—never for devnet faucet usage), and installed `node_modules/@pm-amm/sdk` type definitions. Match exact exported method signatures and account PDAs.
2. **Never Execute Blindly on Stale Card Prices:** Every wager MUST quote current `poolCache` / on-chain reserves and enforce explicit `minOut` slippage bounds. If drift `> 2¢` or impact `> 10%`, require private ephemeral user confirmation.
3. **Zero Chat Clutter (Ephemeral First):**
   - Telegram: Use Bot API 10.3 `ephemeral_message_parameters` within the 15s callback window and ALWAYS call `deleteEphemeralMessage` on confirm/cancel.
   - Discord: ALWAYS `deferReply({ flags: MessageFlags.Ephemeral })` within 3s and call `deleteReply()` on confirm/cancel.
   - Never post wallet setup prompts, private balance checks, or individual confirm dialogs publicly into group chats.
4. **Rate-Limit Discipline:** Never edit Telegram/Discord market cards directly inside a trade handler. Mark `group_syndications.is_dirty = true` and let `cardBroadcaster.ts` enforce tiered intervals (`5s / 20s / 60s`).
5. **Strict Integer Money Math:** Use `bigint` micro-USDC (`e6`), lamports (`e9`), and integer `bps` (`0..10000`) everywhere. Verify `lp + creator + admin + wagenn === creatorFeeUsdcE6` on every single trade.
6. **Relayer Anti-Drain & Dynamic Rent Rules:**
   - NEVER hardcode Solana account rent—always call `connection.getMinimumBalanceForRentExemption(165)` dynamically (SIMD-0437 changes rent in phased steps).
   - Enforce **`$1.00 USDC`** (or `0.01 SOL`) minimum wager floor.
   - Charge atomic dynamic USDC rent reimbursement (`max($0.15, live_rent_usd * 1.25)`) ONLY when a USDC-only user requires a brand-new outcome ATA, and append atomic `CloseAccount` rent reclaim back to the relayer on full exit/claim.
   - NEVER sponsor gas on `0%`-fee `YES ↔ NO` swaps; exclude them from admin volume attribution.
   - Enforce strict program whitelist, per-user velocity caps (5 tx/min, 40 tx/day), and `0.25 SOL` relayer low-balance alerts.
7. **Custody & Security Hygiene:**
   - Never log decrypted keypairs or `WAGENN_MASTER_KEK_HEX`. Zero-fill decrypted buffers immediately after signing (`buf.fill(0)`).
   - Enforce `user.maxTxUsdcE6` server-side before signing any transaction.
   - Set Wagenn's Fee-Router pubkey as the on-chain `creator` on every `createMarket` call.
   - Always display resolver identity (`Auto: Pyth` vs `Admin: @handle`) and `Beta · Unaudited pm-AMM` on mainnet interfaces.

### Mainnet-First Safety Guardrails
8. **Startup Genesis Assertion:** On boot, verify `connection.getGenesisHash() === "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d"` (Solana Mainnet-Beta) and crash immediately on mismatch.
9. **Mandatory Dry-Run First:** Every new instruction path (`@pm-amm/sdk`, Jupiter, ATA creation, `CloseAccount`) MUST pass `connection.simulateTransaction()` against live mainnet state (`$0` cost) before live broadcast is enabled.
10. **Timestamp Sanity Guard:** Hard-reject any `createMarket` call where `expiryTs` looks like milliseconds or exceeds `Math.floor(Date.now() / 1000) + 30 * 86400` so pools can never be permanently locked.
11. **Dev Safety Caps (`DEV_SAFETY_CAPS=true`):** While developing on mainnet, enforce hard code caps of **`$2.00 USDC` / `0.03 SOL`** per wager and **`$10.00 USDC`** max vault/seed until explicitly disabled for public launch.
12. **Zero Blind Retry Loops:** Never auto-retry a signed mainnet transaction without an explicit idempotency/signature check.
13. **Single Private Test Market Reuse:** Reuse **ONE `$5` private test market** (self-resolved) for 90% of bot, Helius WS, Jupiter, and card-sync debugging instead of spawning throwaway markets.
14. **Dynamic Priority Fees & Rent From Day 1:** Wire Helius `getPriorityFeeEstimate` (`ComputeBudgetProgram`) and dynamic `connection.getMinimumBalanceForRentExemption(165)` (SIMD-0437) directly into Phase 1 transaction building.

---

## 8. Phased 4-Day Mainnet-First Execution Plan & Exit Gates (Fri Dec 4 – Tue Dec 8, 2026, 4:00 PM ET)

### Phase 0 — Mainnet Infra, RPCs & SDK Grounding (Day 1 — Fri Dec 4 AM) · `$0` Mainnet Spend
- **Deliverables:**
  1. Configure **Mainnet Helius Developer RPC + WebSocket** (10M credits, 50 RPS, staked connections) and **Mainnet OrbitFlare 7-day Developer RPC** (failover).
  2. Read `predict-pm-amm.dev/hackathon.md` and `llms.txt` strictly to verify `@pm-amm/sdk` instruction signatures and account PDAs for Commitment Vault creation/commit/launch/refund, `depositLiquidity`, `swap`, `resolve`, `claimWinnings`, and `withdrawLiquidity`; verify live mainnet Jupiter 0-bps Swap API and Pyth Hermes v2 contracts.
  3. Initialize Bun repository on VPS, install dependencies, configure Zod env (`DEV_SAFETY_CAPS=true` default + Mainnet Genesis assertion `5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d`), provision Railway Postgres, push Drizzle 6-table schema (`bun run db:push`), create `Dockerfile` (`oven/bun:1-alpine`), and verify `bun run typecheck`.
- **Gate 0 (`$0` Mainnet Spend):** Clean TypeScript build (`bun run typecheck`), live Postgres 6-table push (`bun run db:push`), read-only mainnet `getGenesisHash()` + Helius WS handshake, verified `@pm-amm/sdk` types, and read-only mainnet program account check on `GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y`.

### Phase 1 — Core Mainnet Solana Engine, DM Wallet Crypto, Relayer Guard & Fee Ledger (Day 1 — Fri Dec 4 PM)
- **Deliverables:**
  1. `src/wallet/crypto.ts` + `manager.ts`: AES-256-GCM DM wallet generator, in-memory signer with buffer zeroing, `max_tx_usdc_e6` + `DEV_SAFETY_CAPS` (`$2.00 USDC` / `0.03 SOL` wager, `$10.00 USDC` max seed) enforcement, Helius `getPriorityFeeEstimate` (`ComputeBudgetProgram`), dynamic `getMinimumBalanceForRentExemption(165)` ATA rent-reimbursement instruction builder, atomic `CloseAccount` rent reclaim, velocity limits, zero blind retry loops, and Wagenn SOL relayer `feePayer`.
  2. `src/core/canonical.ts`: SHA-256 Pyth hash dedup, timestamp sanity guard (`expiryTs` strictly seconds and `≤ now + 30d`), `WGN-XXXX` code generator, exact integer `0.30% / 0.30% / 0.40%` fee splitter, `$1.00` minimum floor, thin-market button preset calculator.
  3. `src/core/pmamm.ts` + `jupiter.ts` + `poolCache.ts`: full `@pm-amm/sdk` mainnet client with mandatory `simulateTransaction()` dry-run gate, live Jupiter 0-bps SOL ↔ mainnet USDC (`EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`) swap adapter, and `< 0.2 ms` in-memory quote simulator.
- **Gate 1 (`bun run e2e:canary`):** Every instruction path passes `simulateTransaction()` against live mainnet (`$0` cost) first, then micro-stake (`$1–$2` test swaps) mainnet canary (`scripts/e2e-mainnet-canary.ts`) passes end-to-end on Solana Mainnet-Beta using a single `$5` private test market: Commitment Vault creation → YES/NO commits → pm-AMM launch → Co-Host `depositLiquidity` + Conviction Swap → **USDC-only (`0.000 SOL`) wager with atomic ATA rent reimbursement** & SOL wager → self-resolution → `$1.00` USDC claim + atomic `CloseAccount` rent reclaim → verified `fee_ledger` integer split.

### Phase 2 — Telegram Bot (Bot API 10.3 Ephemerals), DM Wallets & Live Mainnet Sync (Day 2 — Sat Dec 5)
- **Deliverables:**
  1. `src/workers/heliusListener.ts` + `cardBroadcaster.ts`: Helius mainnet `accountSubscribe` updating `poolCache` and flushing dirty cards on 5s/20s/60s priority schedule.
  2. `src/bots/telegram.ts` + `cardRenderer.ts`:
     - DM onboarding (`start=setup_<code>`), `/wallet`, `/cap`, `/withdraw`, 30s auto-deleting key export, `/portfolio` (early `Cash Out` + `Claim USDC / Claim SOL`).
     - Group `/wager` (Pyth template + custom social; Commitment Vault or instant seed) and `/join <code>` (Tier 1 Co-Host + optional Fade, or Tier 2 Open Mirror).
     - Bot API 10.3 `ephemeral_message_parameters` private live-quote prompt + immediate `deleteEphemeralMessage` cleanup.
  3. `src/web/server.ts`: Hono HTTP server serving Telegram webhooks, `/health`, `/api/metrics`, and live `/metrics` HTML telemetry page.
- **Gate 2:** Real private Telegram test group executes micro-stake (`$1–$2`) mainnet USDC-only (`0 SOL`) and SOL wagers against the single reusable `$5` private test market (`DEV_SAFETY_CAPS=true`) in `< 2s` with zero permanent chat clutter and 5-second live card updates.

### Phase 3 — Pyth Auto-Resolver & Cross-Platform Discord Sync (Day 2 Night – Day 3 AM — Sat Dec 5 PM / Sun Dec 6 AM)
- **Deliverables:**
  1. `src/workers/pythResolver.ts`: 15-second loop polling expired `PRICE_PYTH` markets, querying Pyth Hermes v2 (`@pythnetwork/hermes-client`) for exact expiry-second signed price, executing on-chain resolution, storing proof URL, flipping cards to `RESOLVED`, and alerting winners. Plus `/resolve <code> YES|NO` locked strictly to the badged resolver wallet for `SOCIAL` markets.
  2. `src/bots/discord.ts`: `discord.js` v14 slash commands (`/wager`, `/join`, `/wallet`, `/portfolio`), native Modals, shared Embed card, `MessageFlags.Ephemeral` live-quote confirmation + `deleteReply()` cleanup, and Discord Error `30046` 60s throttle + `[ 🔄 Refresh ]` button.
- **Gate 3:** One single mainnet `market_pda` is live simultaneously in a Telegram group and a Discord server; a micro-stake Co-Host Fade in Discord reprices the Telegram card within 5 seconds, and Pyth Hermes auto-resolves a short-expiry mainnet price market cleanly.

### Phase 4 — Railway Production Deployment & Live Traction Sprint (Day 3 — Sun Dec 6 PM – Mon Dec 7 AM)
- **Deliverables:**
  1. Launch readiness pass (zero devnet-to-mainnet cutover needed—codebase is already native mainnet): audit all invariants, flip `DEV_SAFETY_CAPS=false` for public launch (`$1–$25` quick-bet presets, `$25` default per-tx cap), verify relayer velocity caps + `0.25 SOL` balance alert, and confirm unaudited beta notices.
  2. Deploy `wagenn-engine` + Managed Postgres to **Railway (Hobby)** (`US-East` / `EU-West`, App Sleeping OFF, `$15` hard limit). Confirm live HTTPS `/metrics` link and zero dependency on dev VPS.
  3. **Live Mainnet Traction Push:** Spin up 5–6 fast-resolving micro-stake markets resolving Sun Dec 6 – Tue Dec 8 morning (BTC/SOL Sunday/Monday UTC closes, live football/NBA games, hackathon submission milestone) and syndicate them across real crypto Telegram & Discord chats via Co-Host joins to generate verifiable mainnet wallets, trades, volume, and PREDICT fees.
- **Gate 4:** Live Railway `/metrics` page displays real mainnet wallets, trades, volume, PREDICT fees, and at least 2 resolved & paid-out mainnet markets with Solscan links.

### Phase 5 — Launch Video, Technical Write-Up & Final Submission (Day 4 — Mon Dec 7 PM to Tue Dec 8, 4:00 PM ET)
- **Deliverables:**
  1. **90-Second Launch Video:**
     - `0:00–0:20`: Real Telegram debate → `/wager` Commitment Vault → group funds it → live pm-AMM launches.
     - `0:20–0:45`: Discord server runs `/join` Co-Host Fade → odds reprice simultaneously across TG and Discord cards.
     - `0:45–1:05`: User taps `YES $5 USDC` (with `0 SOL` in wallet) or `YES 0.1 SOL` → private ephemeral live quote pops up → confirms → ephemeral message auto-unsends → clean card updates in-place.
     - `1:05–1:30`: Pyth Hermes auto-resolves → 1-tap `Claim USDC / Claim SOL` in DM → cut to live Railway `/metrics` mainnet traction dashboard.
  2. **Submission Package:** Public GitHub repo (`README.md` + `docs/wagenn_blueprint.md`), live bot handles (`@wagenn_bot` + Discord invite), live Railway `/metrics` URL, verified mainnet Solscan proofs, and concise defense of *why dynamic pm-AMM + Commitment Vaults beats CLOB, LMSR, and `x*y=k` for chat-native markets*.
  3. Submit on `hackathons.solana.com/hackathons/perps-and-prediction-markets` **at least 3 hours prior to Tuesday, Dec 8, 4:00 PM ET**.

---

### Phase 6 — X (`@wagenn`) Public Distribution, Origination & Settlement Layer (Post-Hackathon · Does Not Block Dec 8 Gate 5)
> **Scope Boundary:** Phase 6 executes **post-hackathon** and introduces the first additive `src/db/schema.ts` migration after Gate 5. Phases 0–5 remain strictly locked with zero schema drift for the Tuesday, Dec 8 submission.

- **Deliverables (3 Incremental Sub-Stages):**
  1. **Stage 6A (V1 — OAuth Identity, Origination & Scoreboards):**
     - Add `[ 🐦 Share to X ]` Web Intent buttons (`x.com/intent/tweet`) to Telegram & Discord cards (`$0.00` X API cost).
     - DM-initiated OAuth 2.0 PKCE (`users.read` once) via Hono (`/auth/x/start`, `/auth/x/callback`) binding immutable numeric `x_user_id` + `x_handle` to existing funded TG/Discord wallets.
     - `src/bots/x.ts` Owned-Read mention poller (`GET /2/users/:bot_id/mentions` + `since_id`), `@wagenn wager ...` and `@wagenn join <code> ...` commands, dynamic PNG card renderer (`src/web/cardImage.ts`), URL-free summoned replies (`$0.010`), DM-2FA `SOCIAL` resolution, and automated `PRICE_PYTH` PNG settlement scoreboards (`$0.015`).
  2. **Stage 6B (V2 — Public KOL Flex Bets):**
     - Enable `@wagenn yes|no <amount> <code>` for linked users with **Two-Tier Receipt Routing** (`$1.00–$9.99` -> TG/Discord DM receipt only at `$0.001` X cost; `$10.00+` -> DM receipt + 1 URL-free public summoned reply at `$0.011` X cost), separate `x_max_tx_usdc_e6` cap, and `≤ 5%` price-impact abort.
  3. **Stage 6C (V3 — Open CT Funnel via Solana Actions / Blinks):**
     - Serve `GET/POST /api/actions/market/:code` + `/actions.json` from Hono backed by `poolCache` (`< 0.2 ms`) so unregistered X users trade directly via Phantom/Backpack (user-paid SOL gas, `$0.00` X API cost) into the exact same canonical PREDICT `market_pda` following Dialect Registry verification.
- **Gate 6:** End-to-end verified OAuth `x_user_id` binding from TG/Discord DM, zero-URL audit across all `@wagenn` replies (`0` `$0.200` link-tax calls), silent drop of unlinked mentions, DM-2FA `SOCIAL` resolution check, live X -> TG -> Discord sync on one canonical `market_pda`, and automated Pyth PNG scoreboard reply on settlement.

---

## 9. Phase 6 Specification: X (`@wagenn`) Public Distribution & Cost-Optimized Execution

### 9.1 Operating Model: "TG & Discord = Vault, X = Public Stage"
X operates with a distinct surface area from Telegram and Discord—it does **not** replicate a chat-native trading terminal or wallet custody flow:
- **TG & Discord Remain the Exclusive Registration & Custody Layer:** All wallet generation, private key import/export, AES-256-GCM encryption, deposit funding, spend-cap management, early cash-outs, and high-frequency ephemeral micro-betting stay strictly inside Telegram and Discord. Zero private keys or wallet setup flows ever touch X.
- **X (`@wagenn`) Serves as Public Origination, Social Proof & Receipts:** Already-funded TG/Discord users link their X account once and tag `@wagenn` directly inside Crypto Twitter debates to spin up canonical markets, drop Co-Host fades, place public conviction stakes, and trigger automated settlement scoreboards.
- **Cross-Platform Liquidity Spillover:** Every market originated on X mints a canonical PREDICT `market_pda` and `WGN-XXXX` short code. Private Telegram alpha groups and Discord servers immediately pull that exact pool into their chats via `/join <code>`, uniting X's viral top-of-funnel distribution with TG/Discord's deep, high-frequency liquidity—never fragmenting pools across venues.

### 9.2 Feature Architecture & Cost-Cut Engineering (Official 2026 X API Pay-Per-Use)
X's 2026 pay-per-use API rate card introduces three major pricing cliffs: a **`$0.200` penalty on any post containing a URL** (vs. `$0.010` for a URL-free summoned reply), a **`$0.010` charge per User object read**, and **`$0.001` Owned Reads** (5x cheaper than search/webhook reads). Every X adapter module is engineered explicitly around these cliffs:

1. **Identity Binding (`X ↔ TG/Discord Wallet`):**
   - *Function:* Cryptographically links a user's X identity to their funded Wagenn Postgres record without trusting spoofable `@handle` inputs.
   - *Cost Cut:* Trigger **OAuth 2.0 PKCE** (`users.read` scope only) from a `[ Link X Account ]` button in TG/Discord DM pointing to Hono (`/auth/x/start`). Call `GET /2/users/me` **once** on link (**`$0.010` lifetime cost per user**) and cache immutable `x_user_id` + `x_handle` in `users`. On all future mentions, read only `author_id` from the tweet payload and resolve user metadata locally from Postgres at **`$0.00`**.
2. **Mention Listener (Command Ingestion):**
   - *Function:* Detects `@wagenn` command tags (`wager`, `join`, `yes/no`, `resolve`) and routes valid commands to the execution core.
   - *Cost Cut:* Register the `@wagenn` bot account as the **owner of the X Developer App** and poll `GET /2/users/:bot_id/mentions` with `since_id` every 5–10s (ceiling: 450 requests / 15 min). Because this qualifies as an **Owned Read**, empty polls cost **`$0.000`** and each incoming mention costs **`$0.001`**. Never request `expansions=author_id` or `user.fields` (avoids `$0.010`/mention). **Silently drop unlinked `author_id`s** with zero write calls. Fetch parent tweets (`GET /2/tweets/:parent_id`, `$0.005`) lazily **only** when the tag omits inline terms (e.g., `@wagenn wager this $25`).
3. **Market Creation & Co-Host Syndication (`@wagenn wager` / `@wagenn join`):**
   - *Function:* Lets linked KOLs and traders launch canonical `PRICE_PYTH` or `SOCIAL` markets—or inject Co-Host LP tranches + Conviction Fades—directly inside X arguments, earning the standard `0.30%` LP + `0.30%` Creator/Admin fee waterfall.
   - *Cost Cut:* **Zero URLs in any bot reply (20x savings).** Reply directly (`in_reply_to_tweet_id`) as a **summoned plain reply (`$0.010`)** with a dynamically rendered PNG market card (odds bar, pool depth, expiry, bold `WGN-XXXX` code) and omit the optional `$0.005` Media Metadata alt-text call. Keep Telegram/Discord onboarding deep links pinned permanently in `@wagenn`'s bio/pinned post (`$0.00` recurring). Add a `[ 🐦 Share to X ]` Web Intent button (`https://x.com/intent/tweet?text=...&url=...`) inside TG/Discord so *users* share clickable links from their own X client at **`$0.00` API cost** to Wagenn.
4. **Public Tag-to-Bet & Two-Tier Receipt Routing (`@wagenn yes|no <amount> <code>`):**
   - *Function:* Allows linked users to publicly back their take mid-thread as verifiable on-chain social proof against the unified PREDICT pool.
   - *Cost Cut (Two-Tier Routing):*
     - **Tier 1 — Small X Bets (`$1.00–$9.99`):** Execute on-chain and deliver the full receipt (clickable Solscan link + Cash Out button) **exclusively to the user's TG/Discord DM (`$0.00` X write cost)**. Total X cost = **`$0.001`** (cash-flow positive even on `$1.00` wagers earning `$0.004` at Wagenn's `0.40%` treasury cut).
     - **Tier 2 — Public Flex Bets (`$10.00+`):** Deliver the full DM receipt **and** post one URL-free summoned reply (`$0.010`) confirming the stake on X (`✅ @user backed YES $25 @ 62¢ · Code: WGN-84K2`). Total X cost = **`$0.011`** vs. **`≥ $0.040`** in Wagenn treasury revenue.
     - Never embed Solscan or web URLs in X replies; all clickable links live in the free TG/Discord DM receipt.
5. **Event-Snapshot Card Discipline & Optional Solana Actions / Blinks (V3):**
   - *Function:* Prevents hitting X's 5-edit / 30-minute edit ceiling while exposing live odds to unregistered Crypto Twitter users.
   - *Cost Cut:* `cardBroadcaster.ts` skips the `5s / 20s / 60s` live edit loop for `platform === 'X'` (`$0.00`); X threads use **event snapshots only** (launch card, major Co-Host fade, final settlement). In Stage 6C, Hono serves `GET/POST /api/actions/market/:code` backed by `poolCache` (`< 0.2 ms`) so unregistered CT users view fresh odds on demand and sign trades directly via Phantom/Backpack (user-paid SOL gas, `$0.00` X API cost) once Dialect Registry verification is approved.
6. **Resolution & Automated "Receipts" Scoreboard:**
   - *Function:* Settles markets cleanly and drops a high-virality proof-of-payout scoreboard directly under the original debate.
   - *Cost Cut:* For `PRICE_PYTH`, `pythResolver.ts` settles on-chain automatically and posts **one URL-free plain reply (`$0.015`)** with a rendered PNG scoreboard (winning side, exact Pyth expiry price, pool payout, plain-text tx signature). For `SOCIAL` markets, `@wagenn resolve <code> YES|NO` ingests the mention (`$0.001`) and pushes a **free 2FA confirmation button (`[ ✅ Confirm Resolve YES ]`) to the badged resolver's TG/Discord DM (`$0.00`)**—never using X DMs (`$0.025` round-trip) and never signing from an unconfirmed tweet.

### 9.3 Official X API vs. Third-Party Services Policy
- **Launch 100% on Official X API:** Official OAuth 2.0 PKCE, Owned-Read mentions (`$0.001`), and official write endpoints (`$0.010` / `$0.015`) carry zero monthly minimums, stay cash-flow positive at low volume, and eliminate account-ban risk.
- **Never Use Third-Party Write / Cookie Automation:** Third-party write relays script X's private endpoints using the bot's login session/cookies, violating X's Terms and risking permanent suspension of `@wagenn`. All OAuth and writes remain **100% Official X API permanently**.
- **Conditional Hybrid Reader (Future High-Volume Only):** Third-party read-only APIs (e.g., `TwitterAPI.io` / `TwexAPI` at `~$0.00005–$0.00015`/tweet vs. `$0.005` official) are deferred strictly until Wagenn adds high-volume *external* non-owned reading (e.g., scanning 50,000+ CT tweets/month for trending market discovery or pulling bulk KOL follower counts).

### 9.4 X-Specific Security, Anti-Exploit & Platform Guardrails
1. **Immutable `x_user_id` Binding Only:** Never authorize wallet debits from plain `@handle` matching; always verify against OAuth-bound numeric `x_user_id`.
2. **Deterministic Parser & Prompt-Injection Immunity:** Parse X mentions strictly with a deterministic command grammar—never pass tweet text into an LLM agent with signing authority, and block known automated/bot `author_id`s (mitigating tweet-triggered drain vectors such as the May 2026 Grok-Bankrbot prompt-injection exploit).
3. **Separate X Spend Cap & Tight Slippage Abort:** Enforce an independent per-trade `x_max_tx_usdc_e6` ceiling (lower than or equal to `max_tx_usdc_e6`) and hard-abort autonomous X bets if live price impact exceeds **`5%`** (sending a TG/Discord DM prompt to confirm manually if the user still wants the fill).
4. **Mandatory DM 2FA for `SOCIAL` Resolution:** Public X accounts face elevated SIM-swap and session-hijack risk; `SOCIAL` resolutions initiated on X MUST require a 1-tap confirmation inside the resolver's Telegram or Discord DM before `authoritySigner.ts` signs.
5. **Summoned-Reply Compliance & Spend Ceiling:** Apply X's Automated Account label to `@wagenn`, reply strictly when explicitly `@mentioned` (except 1 automated settlement scoreboard on a bot-created thread), never reply more than once per user mention, and enforce a hard monthly billing cap inside the X Developer Console.

### 9.5 Additive Codebase & Schema Delta (Post-Hackathon Migration)
- **`src/db/schema.ts` (Additive Migration Only — Zero Breaking Changes):**
  - `users`: add nullable unique `x_user_id` (`text`), `x_handle` (`text`), and `x_max_tx_usdc_e6` (`bigint`, default `25_000_000n`).
  - `group_syndications`: reuse existing `unique(market_pda, platform, chat_id)` with `platform = 'X'`, `chat_id = root_tweet_id`, and `admin_user_id = linked_creator_or_kol_id` to preserve exact `0.30%` Creator/Admin attribution.
- **New & Extended Modules:**
  - `src/bots/x.ts` — Official Owned-Read mention poller (`since_id`), deterministic parser, two-tier receipt router, URL-free reply & scoreboard poster, and DM-2FA bridge.
  - `src/web/xAuth.ts` — OAuth 2.0 PKCE routes (`/auth/x/start`, `/auth/x/callback`) mounted on Hono (`src/web/server.ts`).
  - `src/web/cardImage.ts` — Server-side PNG renderer for market launch cards and final settlement scoreboards.
  - `src/web/blinks.ts` *(Stage 6C)* — `/actions.json` + `GET/POST /api/actions/market/:code` Solana Actions endpoints (user as `feePayer`, never relayer-sponsored).
  - `src/workers/cardBroadcaster.ts` — Guard to skip `5s / 20s / 60s` edit cadence for `platform === 'X'` and emit milestone snapshots only.

### 9.6 Cost-Optimized Unit Economics & Monthly Projections (Official 2026 Pay-Per-Use)

| X Action | Naive API Cost | Optimized Cost | Break-Even Volume (`0.40%` Wagenn Cut) | Cost-Saving Lever Applied |
|---|---:|---:|---:|---|
| **Link X Account (1x)** | `$0.010` | **`$0.010`** | `$2.50` lifetime | OAuth `users/me` once; cache `x_user_id` in Postgres. |
| **Empty Mention Poll** | `$0.005+` | **`$0.000`** | `$0.00` | Owned Read `GET /users/:id/mentions` with `since_id`. |
| **Spam / Unlinked Tag** | `$0.215` | **`$0.001`** | — | Drop unknown `author_id`s silently; zero writes. |
| **Create Market / Co-Host** | `$0.215` | **`$0.011`** | `$2.75` pool vol | `$0.001` Owned Read + `$0.010` URL-free summoned reply + PNG. |
| **Small Bet (`$1–$9.99`)** | `$0.215` | **`$0.001`** | **`$0.25`** | Execute + send receipt to TG/Discord DM only (`$0` write). |
| **Public Flex Bet (`$10+`)** | `$0.215` | **`$0.011`** | **`$2.75`** | `$0.001` Owned Read + `$0.010` URL-free summoned reply. |
| **TG/Discord → X Share** | `$0.200` | **`$0.000`** | `$0.00` | `x.com/intent/tweet` posted by user's client. |
| **Final Scoreboard Reply** | `$0.200` | **`$0.015`** | `$3.75` pool vol | 1 URL-free plain reply + rendered PNG scoreboard. |

| Monthly Traction Tier | Estimated Monthly Official X API Usage | Monthly X Bill | Min Volume to Cover Bill (`0.40%` Cut) |
|---|---|---:|---:|
| **Early Launch** | 50 OAuth links · 500 mentions · 200 replies · 50 scoreboards | **`$3.75 / mo`** | `$938` |
| **Active Traction** | 500 OAuth links · 5,000 mentions · 1,500 replies · 200 scoreboards | **`$28.00 / mo`** | `$7,000` |
| **Viral Month** | 2,000 OAuth links · 25,000 mentions · 6,000 replies · 500 scoreboards | **`$112.50 / mo`** | `$28,125` |

---

## 10. Further Post-Hackathon Expansion Roadmap
1. **Multi-Chain USDC Rollout:** Extend Wagenn's chain-agnostic market registry to support **USDC on Base, Arbitrum, Ethereum, and BNB** via chain-specific execution adapters and CCTP routing.
2. **Rust Hot-Path Execution Upgrade:** Swap the execution/indexer core to a `#![forbid(unsafe_code)]` Rust service using Yellowstone gRPC + low-latency QUIC transport if daily volume scales into institutional throughput.
3. **Multi-Outcome Markets & Live Sports Feeds:** Enable PREDICT Market Types 03 & 05 (3–8 outcomes: Home / Draw / Away, tournament winners) with automated sports oracle resolvers.
4. **Sponsored B2B Distribution Marketplace:** Allow protocols and ecosystems to pay flat fees to drop clearly labeled, objectively settled markets + seed Commitment Vaults across opted-in Telegram and Discord communities.
5. **On-Chain Fee-Splitter Anchor PDA:** Upgrade `fee_ledger` accounting into a trustless on-chain Anchor splitter automatically streaming the `0.30% LP / 0.30% Creators & Admins / 0.40% Wagenn` shares per settlement.
