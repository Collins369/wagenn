# UX Catalog — Social pm-AMM & Pyth Oracle Telegram Flows

**Status:** Offline UX audit (read-only; no production change).
**Repository:** `/home/xion/wagenn`
**Baseline:** `HEAD d10f300` (`d10f3004e153f106cdfb5b1de12d86162bae36a615e08128d755cf025364eb5d`); only `docs/TASK_UX.md` modified in the worktree.
**Companion validator:** `scripts/preview-social-pyth-cards.ts` (imports the real exported renderers; dry-run validates every state).

---

## 0. How to read this catalog

Source code in the current tree is authoritative. Where the prior inventory
and the source disagreed, the source wins and the discrepancy is recorded in
§12. This catalog is mechanically generated from the same state registry the
preview script uses, so every fenced `text` block below is exactly what the
script validates (and, for previewable states, what it will send).

**Marker legend**

- `[exported renderer]` — the text comes from an imported production function/constant.
- `[inline-mirror]` — the text/keyboard is built inside a non-exported handler and is mirrored exactly.
- `[unreachable]` — the renderer supports the branch but no current producer emits it.
- `[dead]` — a reachable defensive handler with no UI producer.
- `[absent]` — the feature/copy does not exist in the codebase.
- AMBIENT toast — a callback `answerCallbackQuery` text, not a message render.

Preview convention: ephemeral surfaces (ticket, confirm quote, Co-Host panel,
group portfolio) are shown as **normal messages** to `PREVIEW_CHAT_ID`; Telegram
ephemerals cannot be sent to arbitrary chats. Callback-data is inert `mock_ux`
data; displayed text uses `mock_ux_ab12` so the production formatting is identical
while no real `WGN-` code is ever actionable.

---

## 1. Coverage

**Total catalog states: 102** — previewable: 87, metadata-only: 15.

| Category | Title | States | Previewable | Metadata-only |
|---|---|---:|---:|---:|
| A | Market Creation (Social & Pyth) | 16 | 15 | 1 |
| B | Active Group Market Cards | 13 | 12 | 1 |
| C | Betting, Quotes & Confirmations | 14 | 10 | 4 |
| D | Guardrails, Errors & Group→DM Handoffs | 11 | 8 | 3 |
| E | Lifecycle, Lock & Pyth Resolution | 14 | 11 | 3 |
| F | Claim & Payout | 12 | 10 | 2 |
| G | Creator / LP Deposit & Withdrawal / Portfolio | 22 | 21 | 1 |
| **Total** | — | **102** | **87** | **15** |

The preview script prints the same totals and fails if its registry and this
catalog's embedded `CATALOG_STATE_INDEX` differ on IDs or origin classification.

---

## 2. State Index

| State ID | Name | Category | Surface | Parse mode | Renderer source | Preview origin |
|---|---|---|---|---|---|---|
| A1 | /create rejected: non-operator | A | any chat (plain reply) | none | `src/bots/telegram.ts:4532-4536` | inline-mirror |
| A2 | /create disabled (no authority dep / OperatorDisabledError) | A | any chat (plain reply) | none | `src/bots/telegram.ts:4538-4541` | inline-mirror |
| A3 | /create generic failure | A | any chat (plain reply) | none | `src/bots/telegram.ts:4561-4570` | inline-mirror |
| A4 | Invalid spec / usage | A | any chat (plain reply) | none | `src/core/pythCreateSpec.ts:88-96` | exported |
| A5 | Social-like without quotes | A | any chat (plain reply) | none | `src/core/pythCreateSpec.ts:99-100` | exported |
| A6 | Spec validation errors | A | any chat (plain reply) | none | `src/core/pythCreateSpec.ts:103-105` | inline-mirror |
| A7 | Seed / pool pre-flight errors | A | any chat (plain reply) | none | `src/bots/authorityOps.ts:617-689` | inline-mirror |
| A8 | Simulated only (live trading off / dry-run) | A | any chat (plain reply) | none | `src/bots/authorityOps.ts:918-923` | inline-mirror |
| A9 | Created on-chain but not recorded | A | any chat (plain reply) | none | `src/bots/authorityOps.ts:978-983` | inline-mirror |
| A10 | SUCCESS: dedup / existing market | A | group (card confirmation) / DM (plain reply) | none | `src/bots/telegram.ts:4424-4428` | inline-mirror |
| A11 | SUCCESS: SOCIAL market created | A | group (card confirmation) / DM (plain reply) | none | `src/bots/telegram.ts:4429-4443` | inline-mirror |
| A12 | SUCCESS: PRICE_PYTH market created | A | group (card confirmation) / DM (plain reply) | none | `src/bots/telegram.ts:4444-4446` | inline-mirror |
| A13 | Seed-outcome hint suffix | A | suffix of a plain reply | none | `src/bots/telegram.ts:4371-4405` | inline-mirror |
| A14 | Newly broadcast group card (creation result) | A | group chat (HTML card, silently pinned) | HTML | `src/bots/telegram.ts:4601-4670` | exported |
| A15 | Create confirmation delivery surface (ladder) | A | delivery mechanic (text = A10–A12 + A13) | none | `src/bots/telegram.ts:4573-4593` | inline-mirror |
| A16 | /start setup_<code> deep-link helper | A | DM (plain reply) | none | `src/bots/telegram.ts:4328-4340` | inline-mirror |
| B1 | Pyth market card, LIVE (non-hot) | B | group chat (HTML card; edit) | HTML | `src/bots/cardRenderer.ts:471-526` | exported |
| B2 | Social/custom market card, LIVE | B | group chat (HTML card) | HTML | `src/bots/cardRenderer.ts:471-517` | exported |
| B3 | FUNDING card (new, pool $0) | B | group chat (HTML card) | HTML | `src/bots/authorityOps.ts:944` | exported |
| B4 | THIN card (pool < target) | B | group chat (HTML card) | HTML | `src/bots/cardRenderer.ts:368-383` | exported |
| B5 | HOT marker variant | B | group chat (HTML card) | HTML | `src/bots/cardRenderer.ts:481-482` | exported |
| B6 | LOCKED card (betting closed) | B | group chat (HTML card) | HTML | `src/bots/cardRenderer.ts:376-377` | exported |
| B7 | RESOLVED YES card | B | group chat (HTML card) | HTML | `src/bots/cardRenderer.ts:378-379` | exported |
| B8 | RESOLVED NO card | B | group chat (HTML card) | HTML | `src/bots/cardRenderer.ts:378-379` | exported |
| B9 | REFUNDED card (renderer-only) | B | group chat (HTML card, hypothetical) | HTML | `src/bots/cardRenderer.ts:380-381` | unreachable |
| B10 | Creator fallback variant | B | group chat (HTML card) | HTML | `src/bots/cardRenderer.ts:473` | exported |
| B11 | Co-host count variant | B | group chat (HTML card) | HTML | `src/bots/cardRenderer.ts:474` | exported |
| B12 | Refresh interaction on a card | B | callback toast (+ broadcaster edit) | none | `src/bots/telegram.ts:2774-2833` | inline-mirror |
| B13 | t:<CODE> fallback → refresh | B | callback (defensive route) | none | `src/bots/telegram.ts:3828-3835` | dead |
| C1 | Stake ticket ephemeral (USDC) | C | group ephemeral (HTML) — previewed as a normal message | HTML | `src/bots/telegram.ts:4801-4897` | inline-mirror |
| C2 | Stake ticket ephemeral (SOL) | C | group ephemeral (HTML) — previewed as a normal message | HTML | `src/bots/telegram.ts:4822-4896` | inline-mirror |
| C3 | Custom wager screen | C | group ephemeral (HTML, edited in place) — previewed as a normal message | HTML | `src/bots/telegram.ts:4929-4976` | inline-mirror |
| C4 | Ticket asset toggle (in place) | C | callback alert + edited ticket | none | `src/bots/telegram.ts:5027-5077` | inline-mirror |
| C5 | Ticket Back | C | callback alert + re-rendered ticket | none | `src/bots/telegram.ts:4979-5024` | inline-mirror |
| C6 | Ticket Cancel | C | callback toast (ephemeral deleted) | none | `src/bots/telegram.ts:5083-5136` | inline-mirror |
| C7 | Confirm-wager quote (tap path) | C | group ephemeral (HTML) — previewed as a normal message | HTML | `src/bots/telegram.ts:2064-2086` | inline-mirror |
| C8 | Confirm-wager quote (/wager) | C | DM normal message / group ephemeral (HTML) | HTML | `src/bots/telegram.ts:4679-4722` | inline-mirror |
| C9 | Confirm-wager quote after preset tap (in-place) | C | group ephemeral edit | HTML | `src/bots/telegram.ts:2127-2141` | inline-mirror |
| C10 | Quote asset toggle | C | callback alert + reissued C7 | none | `src/bots/telegram.ts:2148-2196` | inline-mirror |
| C11 | Confirm tap → execution receipt (DM) | C | DM (plain text receipt) | none | `src/bots/telegram.ts:2566-2696` | inline-mirror |
| C12 | Post-bet card update | C | group card edit (HTML) | HTML | `src/workers/cardBroadcaster.ts:687-704` | exported |
| C13 | Cancel tap on quote | C | callback toast | none | `src/bots/telegram.ts:2698-2711` | inline-mirror |
| C14 | Asset-preference callback a:<CODE>:<USDC\|SOL> | C | callback toast | none | `src/bots/telegram.ts:2713-2729` | dead |
| D1 | No wallet / unregistered tap → onboarding | D | callback alert / plain reply | none | `src/bots/telegram.ts:2631` | inline-mirror |
| D2 | Market closed/locked/expired rejection | D | callback alert | none | `src/bots/telegram.ts:4908` | inline-mirror |
| D3 | /cap per-transaction cap exceeded | D | callback alert / plain reply | none | `src/bots/telegram.ts:2660` | inline-mirror |
| D4 | Insufficient USDC / SOL | D | callback alert / plain reply | none | `src/bots/telegram.ts:2456-2458` | inline-mirror |
| D5 | Below minimum / invalid amount | D | callback alert / plain reply | none | `src/bots/telegram.ts:2653` | inline-mirror |
| D6 | Expired / used / foreign callbacks | D | callback alert | none | `src/bots/telegram.ts:2580` | inline-mirror |
| D7 | Slippage / min-liquidity / RPC failure | D | absent | none | `src/bots/telegram.ts:441-445` | absent |
| D8 | Live-trading disabled | D | callback alert / plain reply | none | `src/bots/telegram.ts:2590-2610` | inline-mirror |
| D9 | Create/ops unavailable | D | plain reply | none | `src/bots/telegram.ts:5578` | inline-mirror |
| D10 | Refresh failures | D | callback toast | none | `src/bots/telegram.ts:2785` | inline-mirror |
| D11 | Group→DM zero-leak ladder | D | delivery mechanic | none | `src/bots/telegram.ts:559-623` | inline-mirror |
| E1 | LOCKED (awaiting settlement) | E | card-only (= B6) | HTML | `src/bots/cardRenderer.ts:376-377` | exported |
| E2 | RESOLVED YES card | E | group chat (HTML card) | HTML | `src/bots/cardRenderer.ts:487-511` | exported |
| E3 | RESOLVED NO card | E | group chat (HTML card) | HTML | `src/bots/cardRenderer.ts:487-511` | exported |
| E4 | /resolve usage error | E | any chat (plain reply) | none | `src/bots/telegram.ts:5559` | inline-mirror |
| E5 | /resolve unknown market | E | any chat (plain reply) | none | `src/bots/authorityOps.ts:282-287` | inline-mirror |
| E6 | /resolve on a PRICE_PYTH market | E | any chat (plain reply) | none | `src/bots/authorityOps.ts:289-294` | inline-mirror |
| E7 | /resolve already resolved | E | any chat (plain reply) | none | `src/bots/authorityOps.ts:296-303` | inline-mirror |
| E8 | /resolve unauthorized | E | any chat (plain reply) | none | `src/bots/authorityOps.ts:325-330` | inline-mirror |
| E9 | /resolve disabled | E | any chat (plain reply) | none | `src/bots/telegram.ts:5595-5597` | inline-mirror |
| E10 | /resolve simulated | E | any chat (plain reply) | none | `src/bots/authorityOps.ts:399-405` | inline-mirror |
| E11 | /resolve failure | E | any chat (plain reply) | none | `src/bots/telegram.ts:5603` | inline-mirror |
| E12 | /resolve success | E | any chat (plain reply) | none | `src/bots/telegram.ts:5607-5613` | inline-mirror |
| E13 | Voided / Cancelled / Refundable market | E | unreachable renderer branch (= B9) | HTML | `src/bots/cardRenderer.ts:380-381` | unreachable |
| E14 | Disputed / manual resolution | E | absent | none | `src/bots/authorityOps.ts:273-438` | absent |
| F1 | DM /portfolio claim button (resolved) | F | DM (HTML) — summary + claim row | HTML | `src/bots/telegram.ts:4089-4100` | inline-mirror |
| F2 | Claim success receipt | F | DM plain text | none | `src/core/autoClaim.ts:108-129` | exported |
| F3 | Nothing to claim | F | DM plain text | none | `src/core/autoClaim.ts:117-118` | exported |
| F4 | Claim on unresolved market | F | DM plain text | none | `src/core/autoClaim.ts:119-120` | exported |
| F5 | Claim, live trading off | F | DM plain text | none | `src/core/autoClaim.ts:121-122` | exported |
| F6 | Claim, no user | F | DM plain text | none | `src/core/autoClaim.ts:123-124` | exported |
| F7 | Claim RPC/network failure | F | DM plain text | none | `src/core/autoClaim.ts:125-127` | exported |
| F8 | Group claim tap rejected | F | callback alert | none | `src/bots/telegram.ts:3866-3872` | inline-mirror |
| F9 | Auto-paid DM notification | F | DM plain text | none | `src/core/autoClaim.ts:1045-1050` | inline-mirror |
| F10 | Unresolved-position buttons | F | DM (HTML) — summary + unresolved-position rows | HTML | `src/bots/telegram.ts:4104-4129` | inline-mirror |
| F11 | Refund claim (void market) | F | absent | none | `src/core/autoClaim.ts:117-118` | absent |
| F12 | Group card on RESOLVED has no claim affordance | F | card-only (= B7/B8) | HTML | `src/bots/cardRenderer.ts:950-982` | exported |
| G1 | Co-Host panel (ephemeral) | G | group ephemeral (HTML) — previewed as a normal message | HTML | `src/bots/telegram.ts:2255-2338` | inline-mirror |
| G2 | Co-Host panel, unregistered variant | G | group ephemeral (HTML) | HTML | `src/bots/telegram.ts:2291-2320` | inline-mirror |
| G3 | Co-Host terminal rejection | G | callback alert / DM | none | `src/bots/telegram.ts:2260-2266` | inline-mirror |
| G4 | Co-Host custom amount DM prompt | G | DM (HTML) | HTML | `src/bots/telegram.ts:2363-2397` | inline-mirror |
| G5 | Co-Host custom amount invalid retry | G | DM plain text | none | `src/bots/telegram.ts:2548-2551` | inline-mirror |
| G6 | Co-Host deposit success receipt | G | DM plain text / reply | none | `src/bots/telegram.ts:2236-2247` | inline-mirror |
| G7 | Co-Host deposit rejections | G | DM plain text / reply | none | `src/bots/telegram.ts:2403-2527` | inline-mirror |
| G8 | /join usage error | G | any chat (plain reply) | none | `src/bots/telegram.ts:5392` | inline-mirror |
| G9 | /join unknown market | G | any chat (plain reply) | none | `src/bots/telegram.ts:5401` | inline-mirror |
| G10 | /join cohost validation | G | any chat (plain reply) | none | `src/bots/telegram.ts:5424-5460` | inline-mirror |
| G11 | /join cohost deposit not executed → mirror | G | any chat (plain reply) | none | `src/bots/telegram.ts:5486-5492` | inline-mirror |
| G12 | /join cohost success | G | any chat (plain reply) | none | `src/bots/telegram.ts:5540-5542` | inline-mirror |
| G13 | /join posts the group card | G | group card (= B) | HTML | `src/bots/telegram.ts:5524-5535` | exported |
| G14 | DM /portfolio summary | G | DM (HTML) | HTML | `src/bots/telegram.ts:4200-4230` | inline-mirror |
| G15 | Group ephemeral 📊 Portfolio | G | group ephemeral (HTML) — previewed as a normal message | HTML | `src/bots/telegram.ts:2731-2768` | exported |
| G16 | DM /portfolio LP withdraw button | G | DM (HTML) — summary + LP-withdraw row | HTML | `src/bots/telegram.ts:4178-4187` | inline-mirror |
| G17 | LP withdraw success | G | DM plain text | none | `src/core/autoClaim.ts:135-158` | exported |
| G18 | LP withdraw non-success | G | DM plain text | none | `src/core/autoClaim.ts:146-156` | exported |
| G19 | LP withdraw group/forged rejection | G | callback alert | none | `src/bots/telegram.ts:3908-3922` | inline-mirror |
| G20 | Auto-withdraw DM notification | G | DM plain text | none | `src/core/autoClaim.ts:1085-1101` | inline-mirror |
| G21 | Portfolio empty states | G | group ephemeral (HTML) | HTML | `src/bots/cardRenderer.ts:321-355` | exported |
| G22 | Portfolio dismiss | G | callback alert (ephemeral deleted) | none | `src/bots/telegram.ts:1716-1742` | inline-mirror |

---

## Category A — Market Creation (Social & Pyth)

_Coverage: 16 states (15 previewable, 1 metadata-only)._

Market creation is a **single operator command** `/create <spec>`; there is no interactive wizard (no asset menu, no target-price prompt, no direction toggle, no expiry picker, no liquidity prompt message). Every state below is an operator `ctx.reply(...)` (plain text) or the resulting group card.

### A1 — /create rejected: non-operator `[inline-mirror]`

- **Trigger & surface:** Any non-allowlisted user runs /create; any chat (plain reply).
- **Source:** `src/bots/telegram.ts:4532-4536`
- **Parse mode:** none (plain text)
- **Exact copy:**
```text
Market creation is unavailable: only a configured operator may use /create.
```
- **Button grid:**
```text
(no inline keyboard)
```

### A2 — /create disabled (no authority dep / OperatorDisabledError) `[inline-mirror]`

- **Trigger & surface:** deps.authorityOps absent or OperatorDisabledError thrown; any chat (plain reply).
- **Source:** `src/bots/telegram.ts:4538-4541`, `src/bots/telegram.ts:4562-4565`
- **Parse mode:** none (plain text)
- **Exact copy:**
```text
Market creation is currently disabled (operator-gated).
```
- **Button grid:**
```text
(no inline keyboard)
```

### A3 — /create generic failure `[inline-mirror]`

- **Trigger & surface:** Unexpected throw in handleCreateCommand; any chat (plain reply).
- **Source:** `src/bots/telegram.ts:4561-4570`
- **Parse mode:** none (plain text)
- **Exact copy:**
```text
Market creation is unavailable right now.
```
- **Button grid:**
```text
(no inline keyboard)
```

### A4 — Invalid spec / usage `[exported renderer]`

- **Trigger & surface:** classifyCreateSpec → INVALID; createMarketFromSpec returns INVALID_SPEC; any chat (plain reply).
- **Source:** `src/core/pythCreateSpec.ts:88-96`, `src/bots/authorityOps.ts:1087-1088`, `src/bots/telegram.ts:4555-4558`
- **Parse mode:** none (plain text)
- **Exact copy:**
```text
Usage: /create <spec>
• PRICE_PYTH: XRP above 0.50 in 15m
• PRICE_PYTH: XRP above 0.50 by Mon 15:00 UTC
• PRICE_PYTH: XRP above 0.50 by 2026-12-07 15:00 UTC
• Legacy: PRICE_PYTH XRP ABOVE 0.50 2026-12-07
• Seeded: 5 XRP above 0.50 in 15m (optional $2–$10 pool)
• SOCIAL: "Will Wagenn complete live social auto-payout?" 15m
• Seeded SOCIAL: 5 "Will ...?" 15m (optional $2–$10 pool)
```
- **Button grid:**
```text
(no inline keyboard)
```

### A5 — Social-like without quotes `[exported renderer]`

- **Trigger & surface:** classifyCreateSpec → INVALID_SOCIAL_LIKE; any chat (plain reply).
- **Source:** `src/core/pythCreateSpec.ts:99-100`, `src/bots/authorityOps.ts:1081-1086`
- **Parse mode:** none (plain text)
- **Exact copy:**
```text
Social market questions must be wrapped in quotes, e.g. "Will Wagenn ship Phase 10?" 15m
```
- **Button grid:**
```text
(no inline keyboard)
```

### A6 — Spec validation errors `[inline-mirror]`

- **Trigger & surface:** parsePythCreateSpec / parseSocialCreateSpec throw typed errors; any chat (plain reply).
- **Source:** `src/core/pythCreateSpec.ts:103-105`, `src/core/pythCreateSpec.ts:121-171`, `src/core/pythCreateSpec.ts:254-409`, `src/core/pythCreateSpec.ts:453-458`, `src/core/pythCreateSpec.ts:590-631`, `src/core/pythFeeds.ts:92-106`, `src/bots/authorityOps.ts:795-799`
- **Parse mode:** none (plain text)
- **Exact copy:**
```text
Duration "5m" is too short: minimum is 6m (expiry must be more than 5 minutes in the future).
```
- **Exact sub-state literals (source-authoritative):**
```text
Invalid strike price "<text>": use a positive USD amount with at most 6 decimals.
```
  _Source:_ `src/core/pythCreateSpec.ts:121-124`
```text
Strike price "<text>" is below the minimum of $0.000001.
```
  _Source:_ `src/core/pythCreateSpec.ts:131-136`
```text
Invalid pool seed "<text>": use a positive USDC amount with at most 6 decimals.
```
  _Source:_ `src/core/pythCreateSpec.ts:158-163`
```text
Pool seed "<text>" must be a positive USDC amount.
```
  _Source:_ `src/core/pythCreateSpec.ts:167-172`
```text
Invalid operator "<tok>": expected ABOVE or BELOW.
```
  _Source:_ `src/core/pythCreateSpec.ts:453-458`
```text
Invalid expiry date "<date>": expected YYYY-MM-DD.
```
  _Source:_ `src/core/pythCreateSpec.ts:254-257, 265-268, 277-280`
```text
Invalid expiry time "<tail>": use a valid HH:MM UTC time.
```
  _Source:_ `src/core/pythCreateSpec.ts:322-325`
```text
Invalid expiry date "<tail>": expected YYYY-MM-DD HH:MM UTC.
```
  _Source:_ `src/core/pythCreateSpec.ts:333-336, 344-347`
```text
Expiry "<tail>" is in the past.
```
  _Source:_ `src/core/pythCreateSpec.ts:350-355`
```text
Invalid expiry "<tail>": expected "<Day> HH:MM UTC", e.g. Mon 15:00 UTC.
```
  _Source:_ `src/core/pythCreateSpec.ts:366-369`
```text
Invalid expiry "<tail>": expected "HH:MM UTC", "<Day> HH:MM UTC", or "YYYY-MM-DD HH:MM UTC".
```
  _Source:_ `src/core/pythCreateSpec.ts:406-409`
```text
Duration "<label>" is too short: minimum is 6m (expiry must be more than 5 minutes in the future).
```
  _Source:_ `src/core/pythCreateSpec.ts:103-105, 500-505, 626-631`
```text
Social question is missing its closing quote.
```
  _Source:_ `src/core/pythCreateSpec.ts:590-596`
```text
Social question must be between 1 and 200 characters.
```
  _Source:_ `src/core/pythCreateSpec.ts:601-607`
```text
Social question cannot contain line breaks or control characters.
```
  _Source:_ `src/core/pythCreateSpec.ts:608-614`
```text
Invalid duration "<rest>": use a duration like 15m, 2h, or 30d.
```
  _Source:_ `src/core/pythCreateSpec.ts:616-622`
```text
expiryTs must be at least 5 minutes in the future
```
  _Source:_ `src/core/canonical.ts:80`
```text
expiryTs exceeds the 30-day maximum horizon
```
  _Source:_ `src/core/canonical.ts:83`
```text
Invalid ticker "<raw>"
```
  _Source:_ `src/core/pythFeeds.ts:100-106`
```text
No active Pyth USD price feed found for <TICKER>
```
  _Source:_ `src/core/pythFeeds.ts:92-98`
```text
No active Pyth USD price feed found for <TICKER>
```
  _Source:_ `src/core/pythFeeds.ts:354-359 (AMBIGUOUS_FEED; same text as NO_ACTIVE_FEED)`
```text
Pyth feed lookup is temporarily unavailable; try again.
```
  _Source:_ `src/bots/authorityOps.ts:813-817`
```text
Invalid market specification.
```
  _Source:_ `src/bots/authorityOps.ts:795-799, 1114-1118`
- **Button grid:**
```text
(no inline keyboard)
```
- **Notes:**
  - Preview shows the exported `durationTooShortMessage` variant; the complete exact literal set (with source refs) is listed above in this section.
  - `AMBIGUOUS_FEED` reuses the `NO_ACTIVE_FEED` text — a copy quirk, not a UI distinction.

### A7 — Seed / pool pre-flight errors `[inline-mirror]`

- **Trigger & surface:** Leading $N seed token present; runPoolSeedPreflight rejects; any chat (plain reply).
- **Source:** `src/bots/authorityOps.ts:617-689`, `src/bots/authorityOps.ts:875-887`, `src/bots/authorityOps.ts:1130-1144`
- **Parse mode:** none (plain text)
- **Exact copy:**
```text
Pool seed must be at least $2.00 USDC.
```
- **Exact sub-state literals (source-authoritative):**
```text
Open /wallet in DM to create or import a wallet before seeding a pool.
```
  _Source:_ `src/bots/authorityOps.ts:636-641`
```text
Pool seed must be at least $2.00 USDC.
```
  _Source:_ `src/bots/authorityOps.ts:644-651`
```text
Pool seed exceeds the $10.00 USDC maximum.
```
  _Source:_ `src/bots/authorityOps.ts:653-660`
```text
Pool seed exceeds your per-transaction cap ($X.XX).
```
  _Source:_ `src/bots/authorityOps.ts:662-669`
```text
Insufficient USDC — need $X.XX, balance is $Y.YY.
```
  _Source:_ `src/bots/authorityOps.ts:678-685`
- **Button grid:**
```text
(no inline keyboard)
```
- **Notes:**
  - `formatPoolUsdc` always renders two decimals, so these seed errors are `$2.00` / `$10.00` (unlike `formatUsdc`).

### A8 — Simulated only (live trading off / dry-run) `[inline-mirror]`

- **Trigger & surface:** Create returned sent !== true or no signature; any chat (plain reply).
- **Source:** `src/bots/authorityOps.ts:918-923`, `src/bots/authorityOps.ts:1178-1184`
- **Parse mode:** none (plain text)
- **Exact copy:**
```text
Market creation simulated; no market was persisted.
```
- **Button grid:**
```text
(no inline keyboard)
```

### A9 — Created on-chain but not recorded `[inline-mirror]`

- **Trigger & surface:** Post-create DB insert failed; any chat (plain reply).
- **Source:** `src/bots/authorityOps.ts:978-983`, `src/bots/authorityOps.ts:1216-1235`
- **Parse mode:** none (plain text)
- **Exact copy:**
```text
Market was created on-chain but could not be recorded; contact an operator.
```
- **Button grid:**
```text
(no inline keyboard)
```
- **Notes:**
  - Generic create failures are sliced to 220 chars (`authorityOps.ts:913-914, 1173-1174`).

### A10 — SUCCESS: dedup / existing market `[inline-mirror]`

- **Trigger & surface:** Create returned existing:true; group (card confirmation) / DM (plain reply).
- **Source:** `src/bots/telegram.ts:4424-4428`, `src/bots/telegram.ts:4494-4496`
- **Parse mode:** none (plain text)
- **Exact copy:**
```text
Market mock_ux_ab12 already exists; this chat joined it. Use the card above to trade.
```
- **Button grid:**
```text
(no inline keyboard)
```
- **Notes:**
  - No-card variant omits the `Use the card above to trade.` sentence.

### A11 — SUCCESS: SOCIAL market created `[inline-mirror]`

- **Trigger & surface:** Create returned ok:true, marketType:SOCIAL; group (card confirmation) / DM (plain reply).
- **Source:** `src/bots/telegram.ts:4429-4443`, `src/bots/telegram.ts:4497-4507`
- **Parse mode:** none (plain text)
- **Exact copy:**
```text
✅ SOCIAL market created: mock_ux_ab12 — "Will Wagenn ship Phase 10?" · resolves 2026-12-15 15:00 UTC · admin @alice.
```
- **Button grid:**
```text
(no inline keyboard)
```
- **Notes:**
  - Card-path variant: `✅ SOCIAL market <CODE> is live: "<question>" · resolves <YYYY-MM-DD HH:MM> UTC · admin @<handle>.`

### A12 — SUCCESS: PRICE_PYTH market created `[inline-mirror]`

- **Trigger & surface:** Create returned ok:true, PRICE_PYTH; group (card confirmation) / DM (plain reply).
- **Source:** `src/bots/telegram.ts:4444-4446`, `src/bots/telegram.ts:4508-4510`
- **Parse mode:** none (plain text)
- **Exact copy:**
```text
✅ Market mock_ux_ab12 created.
```
- **Button grid:**
```text
(no inline keyboard)
```
- **Notes:**
  - Card-path: `✅ Market <CODE> is live. Use the card above to trade.`

### A13 — Seed-outcome hint suffix `[inline-mirror]`

- **Trigger & surface:** Appended to A10–A12 when a seed was requested; suffix of a plain reply.
- **Source:** `src/bots/telegram.ts:4371-4405`
- **Parse mode:** none (plain text)
- **Exact copy:**
```text

💧 Pool seeded with $5.00 USDC.
```
- **Button grid:**
```text
(no inline keyboard)
```
- **Notes:**
  - Executed: `\n💧 Pool seeded with $X.XX USDC.` (or `\n💧 Pool seeded.`), optional `\n⚠️ <warning>`.
  - Not executed (reason≠EXISTING_MARKET): `\n⚠️ Pool seed was not deposited (<reason>). Market is live but unfunded — retry with /join <CODE> cohost <amount>.`
  - Warnings: `LP position was not recorded in the ledger; the pool may show unfunded.` / `Could not verify the LP ledger row; pool depth may be stale.`

### A14 — Newly broadcast group card (creation result) `[exported renderer]`

- **Trigger & surface:** Successful /create in a group posts the normal card, then the A10–A12 confirmation; group chat (HTML card, silently pinned).
- **Source:** `src/bots/telegram.ts:4601-4670`, `src/bots/telegram.ts:898-923`
- **Parse mode:** `HTML`
- **Exact copy:**
```text
🎟️ <code>mock_ux_ab12</code> · LIVE

├ Creator: <b>@alice</b>
└ Co-hosts: <b>0</b>

<blockquote><b>Will SOL/USD be above $200 by 2026-12-15 15:00 UTC?</b>

🟩 YES 62% : 38% NO 🟥
███████░░░░░</blockquote>

├ Pool: <b>$420.00</b>
├ VOL: <b>$80.00</b>
├ Mirrors: <b>2</b>
└ Traders: <b>9</b>

Ends: 6d 11h 42m
Wager with <a href="https://x.com/dili369_">wagenn</a>
```
- **Button grid:**
```text
Row 1: [ 🟢 YES ] → o:mock_ux_ab12:y [ 🔴 NO ] → o:mock_ux_ab12:n
Row 2: [ 📊 Portfolio ] → p:mock_ux_ab12 [ 🔄 Refresh ] → r:mock_ux_ab12
Row 3: [ 💧 Co-Host ] → c:mock_ux_ab12
```
- **Notes:**
  - Private /create replies text only (no card).

### A15 — Create confirmation delivery surface (ladder) `[inline-mirror]`

- **Trigger & surface:** After the card, confirmation is delivered private→ephemeral→DM→plain; delivery mechanic (text = A10–A12 + A13).
- **Source:** `src/bots/telegram.ts:4573-4593`
- **Parse mode:** none (plain text)
- **Copy:** _metadata-only — no standalone message render_ (see notes).
- **Button grid:**
```text
(no inline keyboard)
```
- **Notes:**
  - No distinct copy; the text is A10/A11/A12 plus the A13 hint.

### A16 — /start setup_<code> deep-link helper `[inline-mirror]`

- **Trigger & surface:** Private /start setup_<code>; DM (plain reply).
- **Source:** `src/bots/telegram.ts:4328-4340`
- **Parse mode:** none (plain text)
- **Exact copy:**
```text
Market mock_ux_ab12: place a wager with /wager mock_ux_ab12 yes <amount>, or /join mock_ux_ab12 to post the card.
```
- **Button grid:**
```text
(no inline keyboard)
```
- **Notes:**
  - Unknown code variant: `Unknown market code: <code>.`

---

## Category B — Active Group Market Cards

_Coverage: 13 states (12 previewable, 1 metadata-only)._

All category-B cards are produced by the SAME exported renderer (`renderCard` / `buildCardButtons`). Social vs Pyth differs only in the question text and the (unrendered) resolver model field. Send/edit uses `parse_mode: "HTML"` with `link_preview_options: { is_disabled: true }`.

### B1 — Pyth market card, LIVE (non-hot) `[exported renderer]`

- **Trigger & surface:** /join, /create or broadcaster edit; group chat (HTML card; edit).
- **Source:** `src/bots/cardRenderer.ts:471-526`, `src/bots/cardRenderer.ts:920-982`, `src/bots/telegram.ts:898-923`, `src/workers/cardBroadcaster.ts:687-704`
- **Parse mode:** `HTML`
- **Exact copy:**
```text
🎟️ <code>mock_ux_ab12</code> · LIVE

├ Creator: <b>@alice</b>
└ Co-hosts: <b>0</b>

<blockquote><b>Will SOL/USD be above $200 by 2026-12-15 15:00 UTC?</b>

🟩 YES 62% : 38% NO 🟥
███████░░░░░</blockquote>

├ Pool: <b>$420.00</b>
├ VOL: <b>$80.00</b>
├ Mirrors: <b>2</b>
└ Traders: <b>9</b>

Ends: 6d 11h 42m
Wager with <a href="https://x.com/dili369_">wagenn</a>
```
- **Button grid:**
```text
Row 1: [ 🟢 YES ] → o:mock_ux_ab12:y [ 🔴 NO ] → o:mock_ux_ab12:n
Row 2: [ 📊 Portfolio ] → p:mock_ux_ab12 [ 🔄 Refresh ] → r:mock_ux_ab12
Row 3: [ 💧 Co-Host ] → c:mock_ux_ab12
```
- **Notes:**
  - Inventory B1 sample used hot-triggering values (VOL≥$100, traders≥10, mirrors≥3) yet omitted `🔥`; source adds it. This B1 uses a non-hot mock (VOL $80, 9 traders, 2 mirrors). B5 demonstrates the 🔥 marker.

### B2 — Social/custom market card, LIVE `[exported renderer]`

- **Trigger & surface:** /join or /create for a quoted SOCIAL market; group chat (HTML card).
- **Source:** `src/bots/cardRenderer.ts:471-517`, `src/bots/cardRenderer.ts:357-362`
- **Parse mode:** `HTML`
- **Exact copy:**
```text
🎟️ <code>mock_ux_ab12</code> · LIVE

├ Creator: <b>@alice</b>
└ Co-hosts: <b>0</b>

<blockquote><b>Will Wagenn ship Phase 10?</b>

🟩 YES 45% : 55% NO 🟥
█████░░░░░░░</blockquote>

├ Pool: <b>$250.00</b>
├ VOL: <b>$40.00</b>
├ Mirrors: <b>1</b>
└ Traders: <b>6</b>

Ends: 6d 11h 42m
Wager with <a href="https://x.com/dili369_">wagenn</a>
```
- **Button grid:**
```text
Row 1: [ 🟢 YES ] → o:mock_ux_ab12:y [ 🔴 NO ] → o:mock_ux_ab12:n
Row 2: [ 📊 Portfolio ] → p:mock_ux_ab12 [ 🔄 Refresh ] → r:mock_ux_ab12
Row 3: [ 💧 Co-Host ] → c:mock_ux_ab12
```
- **Notes:**
  - The resolver model field is NOT rendered as a line; Social vs Pyth is visible only via the question text.

### B3 — FUNDING card (new, pool $0) `[exported renderer]`

- **Trigger & surface:** Create persists status FUNDING before funding; group chat (HTML card).
- **Source:** `src/bots/authorityOps.ts:944`, `src/bots/authorityOps.ts:1206`
- **Parse mode:** `HTML`
- **Exact copy:**
```text
🎟️ <code>mock_ux_ab12</code> · FUNDING

├ Creator: <b>@alice</b>
└ Co-hosts: <b>0</b>

<blockquote><b>Will SOL/USD be above $200 by 2026-12-15 15:00 UTC?</b>

🟩 YES 50% : 50% NO 🟥
██████░░░░░░</blockquote>

├ Pool: <b>$0.00</b>
├ VOL: <b>$0.00</b>
├ Mirrors: <b>1</b>
└ Traders: <b>0</b>

Ends: 6d 11h 42m
Wager with <a href="https://x.com/dili369_">wagenn</a>
```
- **Button grid:**
```text
Row 1: [ 🟢 YES ] → o:mock_ux_ab12:y [ 🔴 NO ] → o:mock_ux_ab12:n
Row 2: [ 📊 Portfolio ] → p:mock_ux_ab12 [ 🔄 Refresh ] → r:mock_ux_ab12
Row 3: [ 💧 Co-Host ] → c:mock_ux_ab12
```

### B4 — THIN card (pool < target) `[exported renderer]`

- **Trigger & surface:** Pool below target depth; group chat (HTML card).
- **Source:** `src/bots/cardRenderer.ts:368-383`
- **Parse mode:** `HTML`
- **Exact copy:**
```text
🎟️ <code>mock_ux_ab12</code> · THIN

├ Creator: <b>@alice</b>
└ Co-hosts: <b>0</b>

<blockquote><b>Will SOL/USD be above $200 by 2026-12-15 15:00 UTC?</b>

🟩 YES 55% : 45% NO 🟥
███████░░░░░</blockquote>

├ Pool: <b>$150.00</b>
├ VOL: <b>$25.00</b>
├ Mirrors: <b>1</b>
└ Traders: <b>3</b>

Ends: 6d 11h 42m
Wager with <a href="https://x.com/dili369_">wagenn</a>
```
- **Button grid:**
```text
Row 1: [ 🟢 YES ] → o:mock_ux_ab12:y [ 🔴 NO ] → o:mock_ux_ab12:n
Row 2: [ 📊 Portfolio ] → p:mock_ux_ab12 [ 🔄 Refresh ] → r:mock_ux_ab12
Row 3: [ 💧 Co-Host ] → c:mock_ux_ab12
```

### B5 — HOT marker variant `[exported renderer]`

- **Trigger & surface:** isHotMarket && non-terminal; group chat (HTML card).
- **Source:** `src/bots/cardRenderer.ts:481-482`, `src/bots/cardRenderer.ts:194-208`
- **Parse mode:** `HTML`
- **Exact copy:**
```text
🎟️ <code>mock_ux_ab12</code> · LIVE 🔥

├ Creator: <b>@alice</b>
└ Co-hosts: <b>0</b>

<blockquote><b>Will SOL/USD be above $200 by 2026-12-15 15:00 UTC?</b>

🟩 YES 62% : 38% NO 🟥
███████░░░░░</blockquote>

├ Pool: <b>$420.00</b>
├ VOL: <b>$1.2K</b>
├ Mirrors: <b>3</b>
└ Traders: <b>12</b>

Ends: 6d 11h 42m
Wager with <a href="https://x.com/dili369_">wagenn</a>
```
- **Button grid:**
```text
Row 1: [ 🟢 YES ] → o:mock_ux_ab12:y [ 🔴 NO ] → o:mock_ux_ab12:n
Row 2: [ 📊 Portfolio ] → p:mock_ux_ab12 [ 🔄 Refresh ] → r:mock_ux_ab12
Row 3: [ 💧 Co-Host ] → c:mock_ux_ab12
```
- **Notes:**
  - Header gains ` 🔥` after the status badge; nothing else changes.

### B6 — LOCKED card (betting closed) `[exported renderer]`

- **Trigger & surface:** Pyth/social expiry reached, awaiting resolver; group chat (HTML card).
- **Source:** `src/bots/cardRenderer.ts:376-377`, `src/bots/cardRenderer.ts:920-982`
- **Parse mode:** `HTML`
- **Exact copy:**
```text
🎟️ <code>mock_ux_ab12</code> · 🔒 LOCKED

├ Creator: <b>@alice</b>
└ Co-hosts: <b>0</b>

<blockquote><b>Will SOL/USD be above $200 by 2026-12-15 15:00 UTC?</b>

🟩 YES 62% : 38% NO 🟥
███████░░░░░</blockquote>

├ Pool: <b>$420.00</b>
├ VOL: <b>$80.00</b>
├ Mirrors: <b>2</b>
└ Traders: <b>9</b>

Wager with <a href="https://x.com/dili369_">wagenn</a>
```
- **Button grid:**
```text
Row 1: [ 📊 Portfolio ] → p:mock_ux_ab12 [ 🔄 Refresh ] → r:mock_ux_ab12
```
- **Notes:**
  - Terminal: YES/NO row and Co-Host row are suppressed; no `Ends:` line; no 🔥.

### B7 — RESOLVED YES card `[exported renderer]`

- **Trigger & surface:** Resolver settled YES; group chat (HTML card).
- **Source:** `src/bots/cardRenderer.ts:378-379`, `src/bots/cardRenderer.ts:487-511`
- **Parse mode:** `HTML`
- **Exact copy:**
```text
🎟️ <code>mock_ux_ab12</code> · ✅ RESOLVED

├ Creator: <b>@alice</b>
└ Co-hosts: <b>0</b>

<blockquote><b>Will SOL/USD be above $200 by 2026-12-15 15:00 UTC?</b>

🏆 Winner: <b>YES</b>
🟩 YES 100% : 0% NO 🟥
████████████</blockquote>

├ Pool: <b>$420.00</b>
├ VOL: <b>$80.00</b>
├ Mirrors: <b>2</b>
└ Traders: <b>9</b>

Proof: <a href="https://solscan.io/tx/5MASi45ub7Qe4ZE36UT5G6cU4ud8Fhhe4deS4F3cw9KTAb8dLcukC7edhDQ7cn5d4gEYkbUrMWeWQLGsCmrG6dLa">Solscan</a>
Wager with <a href="https://x.com/dili369_">wagenn</a>
```
- **Button grid:**
```text
Row 1: [ 📊 Portfolio ] → p:mock_ux_ab12 [ 🔄 Refresh ] → r:mock_ux_ab12
```
- **Notes:**
  - Adds `🏆 Winner: <b>YES</b>` and a Solscan `Proof:` link. Odds % is data-driven, not forced to 100/0.

### B8 — RESOLVED NO card `[exported renderer]`

- **Trigger & surface:** Resolver settled NO; group chat (HTML card).
- **Source:** `src/bots/cardRenderer.ts:378-379`, `src/bots/cardRenderer.ts:487-511`
- **Parse mode:** `HTML`
- **Exact copy:**
```text
🎟️ <code>mock_ux_ab12</code> · ✅ RESOLVED

├ Creator: <b>@alice</b>
└ Co-hosts: <b>0</b>

<blockquote><b>Will SOL/USD be above $200 by 2026-12-15 15:00 UTC?</b>

🏆 Winner: <b>NO</b>
🟩 YES 0% : 100% NO 🟥
░░░░░░░░░░░░</blockquote>

├ Pool: <b>$420.00</b>
├ VOL: <b>$80.00</b>
├ Mirrors: <b>2</b>
└ Traders: <b>9</b>

Proof: <a href="https://solscan.io/tx/5MASi45ub7Qe4ZE36UT5G6cU4ud8Fhhe4deS4F3cw9KTAb8dLcukC7edhDQ7cn5d4gEYkbUrMWeWQLGsCmrG6dLa">Solscan</a>
Wager with <a href="https://x.com/dili369_">wagenn</a>
```
- **Button grid:**
```text
Row 1: [ 📊 Portfolio ] → p:mock_ux_ab12 [ 🔄 Refresh ] → r:mock_ux_ab12
```

### B9 — REFUNDED card (renderer-only) `[unreachable]`

- **Trigger & surface:** Status REFUNDED — renderer supports it, no producer writes it; group chat (HTML card, hypothetical).
- **Source:** `src/bots/cardRenderer.ts:380-381`, `src/bots/cardRenderer.ts:389-391`
- **Parse mode:** `HTML`
- **Exact copy:**
```text
🎟️ <code>mock_ux_ab12</code> · ↩️ REFUNDED

├ Creator: <b>@alice</b>
└ Co-hosts: <b>0</b>

<blockquote><b>Will SOL/USD be above $200 by 2026-12-15 15:00 UTC?</b>

🟩 YES 62% : 38% NO 🟥
███████░░░░░</blockquote>

├ Pool: <b>$420.00</b>
├ VOL: <b>$80.00</b>
├ Mirrors: <b>2</b>
└ Traders: <b>9</b>

Wager with <a href="https://x.com/dili369_">wagenn</a>
```
- **Button grid:**
```text
Row 1: [ 📊 Portfolio ] → p:mock_ux_ab12 [ 🔄 Refresh ] → r:mock_ux_ab12
```
- **Notes:**
  - No code writes `markets.status = "REFUNDED"`; there is no void/cancel/refund command. Rendered for fidelity only; never live-sent by this script.

### B10 — Creator fallback variant `[exported renderer]`

- **Trigger & surface:** creatorName absent/blank or base58/canary username; group chat (HTML card).
- **Source:** `src/bots/cardRenderer.ts:473`, `src/bots/cardRenderer.ts:64-75`
- **Parse mode:** `HTML`
- **Exact copy:**
```text
🎟️ <code>mock_ux_ab12</code> · LIVE

├ Creator: <b>Wagenn</b>
└ Co-hosts: <b>0</b>

<blockquote><b>Will SOL/USD be above $200 by 2026-12-15 15:00 UTC?</b>

🟩 YES 62% : 38% NO 🟥
███████░░░░░</blockquote>

├ Pool: <b>$420.00</b>
├ VOL: <b>$80.00</b>
├ Mirrors: <b>2</b>
└ Traders: <b>9</b>

Ends: 6d 11h 42m
Wager with <a href="https://x.com/dili369_">wagenn</a>
```
- **Button grid:**
```text
Row 1: [ 🟢 YES ] → o:mock_ux_ab12:y [ 🔴 NO ] → o:mock_ux_ab12:n
Row 2: [ 📊 Portfolio ] → p:mock_ux_ab12 [ 🔄 Refresh ] → r:mock_ux_ab12
Row 3: [ 💧 Co-Host ] → c:mock_ux_ab12
```
- **Notes:**
  - `├ Creator: <b>Wagenn</b>` fallback.

### B11 — Co-host count variant `[exported renderer]`

- **Trigger & surface:** Active LP contributors N>0; group chat (HTML card).
- **Source:** `src/bots/cardRenderer.ts:474`, `src/bots/cardRenderer.ts:498`
- **Parse mode:** `HTML`
- **Exact copy:**
```text
🎟️ <code>mock_ux_ab12</code> · LIVE

├ Creator: <b>@alice</b>
└ Co-hosts: <b>3</b>

<blockquote><b>Will SOL/USD be above $200 by 2026-12-15 15:00 UTC?</b>

🟩 YES 62% : 38% NO 🟥
███████░░░░░</blockquote>

├ Pool: <b>$420.00</b>
├ VOL: <b>$80.00</b>
├ Mirrors: <b>2</b>
└ Traders: <b>9</b>

Ends: 6d 11h 42m
Wager with <a href="https://x.com/dili369_">wagenn</a>
```
- **Button grid:**
```text
Row 1: [ 🟢 YES ] → o:mock_ux_ab12:y [ 🔴 NO ] → o:mock_ux_ab12:n
Row 2: [ 📊 Portfolio ] → p:mock_ux_ab12 [ 🔄 Refresh ] → r:mock_ux_ab12
Row 3: [ 💧 Co-Host ] → c:mock_ux_ab12
```
- **Notes:**
  - `└ Co-hosts: <b>N</b>` is always present; names are never rendered.

### B12 — Refresh interaction on a card `[inline-mirror]`

- **Trigger & surface:** Tap 🔄 Refresh → r:<CODE> → handleRefreshCallback; callback toast (+ broadcaster edit).
- **Source:** `src/bots/telegram.ts:2774-2833`
- **Parse mode:** none (plain text)
- **Exact copy:**
```text
Refreshing…
```
- **Button grid:**
```text
(no inline keyboard)
```
- **Notes:**
  - Cooldown (<3s): `Refresh is cooling down — try again in a moment.`
  - Normal: `Refreshing…`
  - Market missing: `Market not found.`
  - Edit failure (non-`message is not modified`): `Refresh failed. Please try again.`
  - The refreshed card is the shared renderer (B1–B9).

### B13 — t:<CODE> fallback → refresh `[dead]`

- **Trigger & surface:** decodeCallbackData toggle whose shortCode is not an active nonce; callback (defensive route).
- **Source:** `src/bots/telegram.ts:3828-3835`
- **Parse mode:** none (plain text)
- **Copy:** _metadata-only — no standalone message render_ (see notes).
- **Button grid:**
```text
(no inline keyboard)
```
- **Notes:**
  - No card emits `t:<CODE>`; the `t:` callback carries a quote nonce (C10). Defensive fallback only.

---

## Category C — Betting, Quotes & Confirmations

_Coverage: 14 states (10 previewable, 4 metadata-only)._

The stake ladder lives in the ephemeral **ticket**, not on the card. A ticket shows at most two presets (`.slice(0, 2)`). Cards expose only `🟢 YES` / `🔴 NO` `o:<CODE>:y|n` triggers.

### C1 — Stake ticket ephemeral (USDC) `[inline-mirror]`

- **Trigger & surface:** Tap 🟢 YES / 🔴 NO → o:<CODE>:y|n → handleTicketCallback; group ephemeral (HTML) — previewed as a normal message.
- **Source:** `src/bots/telegram.ts:4801-4897`, `src/bots/telegram.ts:4900-4926`
- **Parse mode:** `HTML`
- **Exact copy:**
```text
🎟 <b>Stake ticket</b>
Will SOL/USD be above $200 by 2026-12-15 15:00 UTC?
Side: <b>YES</b> · Asset: USDC
Balance: 12.34 USDC · 0.5 SOL
Pick an amount:
```
- **Button grid:**
```text
Row 1: [ $10 ] → b:mock_ux_ab12:yu5yc1s [ $25 ] → b:mock_ux_ab12:yuevu4g
Row 2: [ ⇄ Switch to SOL ] → x:tktasset:mock_ux_ab12:y
Row 3: [ ✏️ Custom ] → x:tkt:mock_ux_ab12:y [ ❌ Cancel ] → x:tktcancel:mock_ux_ab12:y
```
- **Notes:**
  - Header emoji is `🎟` (U+1F39F, no VS16), unlike the card header `🎟️` (with VS16).
  - `Balance:` line appears only when a wallet + loadWalletBalances exist; `formatMinorUnits` drops trailing zeros (`0.5 SOL`).
  - At most two presets are shown (`.slice(0, 2)`); production ladder $10/$25 filtered by ≤25% pool.

### C2 — Stake ticket ephemeral (SOL) `[inline-mirror]`

- **Trigger & surface:** ⇄ Switch to SOL (C4), or a SOL-default user; group ephemeral (HTML) — previewed as a normal message.
- **Source:** `src/bots/telegram.ts:4822-4896`
- **Parse mode:** `HTML`
- **Exact copy:**
```text
🎟 <b>Stake ticket</b>
Will SOL/USD be above $200 by 2026-12-15 15:00 UTC?
Side: <b>YES</b> · Asset: SOL
Balance: 12.34 USDC · 0.5 SOL
Pick an amount:
```
- **Button grid:**
```text
Row 1: [ 0.05 SOL ] → b:mock_ux_ab12:ystro8w [ 0.13 SOL ] → b:mock_ux_ab12:ys22f6m8
Row 2: [ ⇄ Switch to USDC ] → x:tktasset:mock_ux_ab12:y
Row 3: [ ✏️ Custom ] → x:tkt:mock_ux_ab12:y [ ❌ Cancel ] → x:tktcancel:mock_ux_ab12:y
```
- **Notes:**
  - SOL presets are USD-equivalents at the live SOL rate; bet callbacks use the `s<base36>` compact form.

### C3 — Custom wager screen `[inline-mirror]`

- **Trigger & surface:** ✏️ Custom → x:tkt:<CODE>:y|n; group ephemeral (HTML, edited in place) — previewed as a normal message.
- **Source:** `src/bots/telegram.ts:4929-4976`
- **Parse mode:** `HTML`
- **Exact copy:**
```text
✏️ <b>Custom wager</b>
Tap to copy, then edit the amount and send:
<code>/wager mock_ux_ab12 yes 10</code>
```
- **Button grid:**
```text
Row 1: [ 📋 Copy command ] → copy_text: /wager mock_ux_ab12 yes 10
Row 2: [ ← Back ] → x:tktback:mock_ux_ab12:y [ ❌ Cancel ] → x:tktcancel:mock_ux_ab12:y
```
- **Notes:**
  - Example amount is `1` under dev caps, `10` in production.

### C4 — Ticket asset toggle (in place) `[inline-mirror]`

- **Trigger & surface:** ⇄ Switch to … → x:tktasset:<CODE>:y|n; callback alert + edited ticket.
- **Source:** `src/bots/telegram.ts:5027-5077`
- **Parse mode:** none (plain text)
- **Exact copy:**
```text
This ticket expired. Tap the card again.
```
- **Button grid:**
```text
(no inline keyboard)
```
- **Notes:**
  - Foreign: `This ticket belongs to another user.`
  - Market closed: `This market is no longer accepting wagers.`
  - On success it edits C1↔C2 in place, preserving the entry.

### C5 — Ticket Back `[inline-mirror]`

- **Trigger & surface:** ← Back → x:tktback:<CODE>:y|n; callback alert + re-rendered ticket.
- **Source:** `src/bots/telegram.ts:4979-5024`
- **Parse mode:** none (plain text)
- **Exact copy:**
```text
This market is no longer accepting wagers.
```
- **Button grid:**
```text
(no inline keyboard)
```
- **Notes:**
  - On success it re-renders C1/C2 preserving the active asset.

### C6 — Ticket Cancel `[inline-mirror]`

- **Trigger & surface:** ❌ Cancel → x:tktcancel[:<CODE>:y|n]; callback toast (ephemeral deleted).
- **Source:** `src/bots/telegram.ts:5083-5136`
- **Parse mode:** none (plain text)
- **Exact copy:**
```text
Cancelled
```
- **Button grid:**
```text
(no inline keyboard)
```
- **Notes:**
  - Foreign tap: `This ticket belongs to another user.` (no period difference: it has one).

### C7 — Confirm-wager quote (tap path) `[inline-mirror]`

- **Trigger & surface:** Preset tap inside the ticket → b: → handleBetCallback / issueConfirmQuote; group ephemeral (HTML) — previewed as a normal message.
- **Source:** `src/bots/telegram.ts:2064-2086`, `src/bots/telegram.ts:2088-2146`, `src/bots/telegram.ts:925-998`
- **Parse mode:** `HTML`
- **Exact copy:**
```text
Confirm wager?
YES 10.00 USDC on mock_ux_ab12
```
- **Button grid:**
```text
Row 1: [ ✅ Confirm ] → q:mock_ux_nonce [ ❌ Cancel ] → k:mock_ux_nonce
Row 2: [ 🔁 Switch to SOL ] → t:mock_ux_nonce
```
- **Notes:**
  - Text = `Confirm wager?` + `\n<side> <amount> <ASSET> on <CODE>`.
  - Optional lines: stale `\n⚠️ Live price is stale; it will refresh before execution.`; fill `\nEst. fill <X.XX>¢ · impact <N> bps`; ATA rent `\nNew market setup: +$<rent> USDC (<n> ATA(s)) · Total: $<total> USDC`.
  - The in-place edit path escapes the preview with `escapeTelegramHtml`; the fresh path does not (no `<` occurs today).

### C8 — Confirm-wager quote (/wager) `[inline-mirror]`

- **Trigger & surface:** /wager <code> <yes|no> <amount> [usdc|sol]; DM normal message / group ephemeral (HTML).
- **Source:** `src/bots/telegram.ts:4679-4722`, `src/bots/telegram.ts:4725-4798`
- **Parse mode:** `HTML`
- **Exact copy:**
```text
Confirm wager?
YES 10.00 USDC on mock_ux_ab12
```
- **Button grid:**
```text
Row 1: [ ✅ Confirm ] → q:mock_ux_nonce [ ❌ Cancel ] → k:mock_ux_nonce
Row 2: [ 🔁 Switch to SOL ] → t:mock_ux_nonce
```
- **Notes:**
  - If the group ephemeral send fails it falls back to a plain DM with HTML tags stripped.

### C9 — Confirm-wager quote after preset tap (in-place) `[inline-mirror]`

- **Trigger & surface:** Same as C7 second paragraph (editEphemeralInPlace path); group ephemeral edit.
- **Source:** `src/bots/telegram.ts:2127-2141`
- **Parse mode:** `HTML`
- **Copy:** _metadata-only — no standalone message render_ (see notes).
- **Button grid:**
```text
Row 1: [ ✅ Confirm ] → q:mock_ux_nonce [ ❌ Cancel ] → k:mock_ux_nonce
Row 2: [ 🔁 Switch to SOL ] → t:mock_ux_nonce
```
- **Notes:**
  - Identical copy to C7 and reuses C7's confirm keyboard (Confirm/Cancel + Switch to SOL).

### C10 — Quote asset toggle `[inline-mirror]`

- **Trigger & surface:** Tap 🔁 Switch to … → t:<nonce> with an active nonce; callback alert + reissued C7.
- **Source:** `src/bots/telegram.ts:2148-2196`
- **Parse mode:** none (plain text)
- **Copy:** _metadata-only — no standalone message render_ (see notes).
- **Button grid:**
```text
(no inline keyboard)
```
- **Notes:**
  - Expired/foreign: `This quote expired. Tap the card again.` On success it deletes the old ephemeral and reissues C7 with a converted amount.

### C11 — Confirm tap → execution receipt (DM) `[inline-mirror]`

- **Trigger & surface:** Tap ✅ Confirm → q:<nonce>; DM (plain text receipt).
- **Source:** `src/bots/telegram.ts:2566-2696`, `src/index.ts:282-451`
- **Parse mode:** none (plain text)
- **Exact copy:**
```text
Wager submitted: 5MASi45u…
```
- **Exact sub-state literals (source-authoritative):**
```text
Insufficient USDC — need $<req> ($<wager> wager + $<rent> <N>-ATA setup), balance is $<bal>.
```
  _Source:_ `src/index.ts:389-393`
```text
Insufficient USDC — need $<req>, balance is $<bal>.
```
  _Source:_ `src/index.ts:392`
```text
Insufficient SOL — need <req> SOL, balance is <bal> SOL.
```
  _Source:_ `src/index.ts:403-408`
- **Button grid:**
```text
(no inline keyboard)
```
- **Notes:**
  - Toast before execution: `Submitting wager...`
  - Executor literals: `Live trading is disabled.`, `Market is unavailable.`, `Wallet lookup failed.`, `Open /wallet in DM first.`, `Market not found.`, `Relayer is unavailable.`
  - Success: `Wager submitted: <8-char-sig>…` or `Wager simulated.`
  - Other failure: `Swap output landed just below the $1.00 USDC minimum floor — your USDC is safe in your wallet. Try a slightly larger SOL amount.`, `Wager failed. Please try again.`
  - Defaults only if no message: `Wager submitted.` / `Wager not submitted.`

### C12 — Post-bet card update `[exported renderer]`

- **Trigger & surface:** Broadcaster re-renders the group card after trades; group card edit (HTML).
- **Source:** `src/workers/cardBroadcaster.ts:687-704`, `src/index.ts:169-204`
- **Parse mode:** `HTML`
- **Exact copy:**
```text
🎟️ <code>mock_ux_ab12</code> · LIVE

├ Creator: <b>@alice</b>
└ Co-hosts: <b>0</b>

<blockquote><b>Will SOL/USD be above $200 by 2026-12-15 15:00 UTC?</b>

🟩 YES 64% : 36% NO 🟥
████████░░░░</blockquote>

├ Pool: <b>$450.00</b>
├ VOL: <b>$80.00</b>
├ Mirrors: <b>2</b>
└ Traders: <b>9</b>

Ends: 6d 11h 42m
Wager with <a href="https://x.com/dili369_">wagenn</a>
```
- **Button grid:**
```text
Row 1: [ 🟢 YES ] → o:mock_ux_ab12:y [ 🔴 NO ] → o:mock_ux_ab12:n
Row 2: [ 📊 Portfolio ] → p:mock_ux_ab12 [ 🔄 Refresh ] → r:mock_ux_ab12
Row 3: [ 💧 Co-Host ] → c:mock_ux_ab12
```
- **Notes:**
  - No immediate per-user 'bet executed' card in the group; receipt is the C11 DM.

### C13 — Cancel tap on quote `[inline-mirror]`

- **Trigger & surface:** Tap ❌ Cancel → k[:<nonce>]; callback toast.
- **Source:** `src/bots/telegram.ts:2698-2711`
- **Parse mode:** none (plain text)
- **Copy:** _metadata-only — no standalone message render_ (see notes).
- **Button grid:**
```text
(no inline keyboard)
```
- **Notes:**
  - Releases the nonce, deletes the ephemeral, toast `Cancelled.` (with period).

### C14 — Asset-preference callback a:<CODE>:<USDC|SOL> `[dead]`

- **Trigger & surface:** Direct callback only (no UI producer); callback toast.
- **Source:** `src/bots/telegram.ts:2713-2729`
- **Parse mode:** none (plain text)
- **Copy:** _metadata-only — no standalone message render_ (see notes).
- **Button grid:**
```text
(no inline keyboard)
```
- **Notes:**
  - No card/ticket emits `a:` callbacks. Handler would toast `Asset set to <USDC|SOL>.` Defensive route only.

---

## Category D — Guardrails, Errors & Group→DM Handoffs

_Coverage: 11 states (8 previewable, 3 metadata-only)._

Guardrail copy is emitted from many guard branches. All of it is plain text or callback alerts unless explicitly noted.

### D1 — No wallet / unregistered tap → onboarding `[inline-mirror]`

- **Trigger & surface:** Confirm or /wager without a registered wallet; callback alert / plain reply.
- **Source:** `src/bots/telegram.ts:2631`, `src/bots/telegram.ts:4747`, `src/bots/telegram.ts:1443-1461`, `src/bots/telegram.ts:4305-4317`
- **Parse mode:** none (plain text)
- **Exact copy:**
```text
Open /wallet in DM to create a wallet first.
```
- **Exact sub-state literals (source-authoritative):**
```text
Welcome to wagenn, home for social prediction markets.

To continue, create a wallet, or import an existing wallet.

<blockquote>Wagenn is in beta. Micro stakes ($10 - $100) are recommended</blockquote>
```
  _Source:_ `src/bots/telegram.ts:1455-1460 (HTML)`
```text
Reply keyboard row: [ ⚡ Generate New ] [ 🔑 Import Key ]
```
  _Source:_ `src/bots/telegram.ts:1449-1454`
```text
Open a private chat with me to manage your wallet.
```
  _Source:_ `src/bots/telegram.ts:4308, 4321`
- **Button grid:**
```text
(no inline keyboard)
```
- **Notes:**
  - Wallet gate (confirm/wager/portfolio): `Open /wallet in DM to create a wallet first.`
  - Onboarding tray is DM-only, HTML parse mode, with a persistent reply keyboard.
  - Group wallet commands: `Open a private chat with me to manage your wallet.`

### D2 — Market closed/locked/expired rejection `[inline-mirror]`

- **Trigger & surface:** Ticket/back/toggle/confirm on a terminal market; callback alert.
- **Source:** `src/bots/telegram.ts:4908`, `src/bots/telegram.ts:4996`, `src/bots/telegram.ts:5047`, `src/bots/telegram.ts:2643`
- **Parse mode:** none (plain text)
- **Exact copy:**
```text
This market is no longer accepting wagers.
```
- **Button grid:**
```text
(no inline keyboard)
```
- **Notes:**
  - Co-Host on terminal: `This market is closed; Co-Host is unavailable.`

### D3 — /cap per-transaction cap exceeded `[inline-mirror]`

- **Trigger & surface:** Amount > user maxTxUsdcE6; callback alert / plain reply.
- **Source:** `src/bots/telegram.ts:2660`, `src/bots/telegram.ts:4783-4785`, `src/bots/telegram.ts:2449-2451`
- **Parse mode:** none (plain text)
- **Exact copy:**
```text
Wager exceeds your per-transaction cap.
```
- **Button grid:**
```text
(no inline keyboard)
```
- **Notes:**
  - `/wager` and Co-Host include the cap: `That exceeds your per-transaction cap ($X.XX).`

### D4 — Insufficient USDC / SOL `[inline-mirror]`

- **Trigger & surface:** Balance below amount; callback alert / plain reply.
- **Source:** `src/bots/telegram.ts:2456-2458`, `src/index.ts:389-407`
- **Parse mode:** none (plain text)
- **Exact copy:**
```text
Insufficient USDC: you have $5, need $10.
```
- **Button grid:**
```text
(no inline keyboard)
```
- **Notes:**
  - Betting variants come from the executor (C11); seed variant from authorityOps (A7).

### D5 — Below minimum / invalid amount `[inline-mirror]`

- **Trigger & surface:** Amount below floor or unparsable; callback alert / plain reply.
- **Source:** `src/bots/telegram.ts:2653`, `src/bots/assetConvert.ts:143-171`, `src/bots/telegram.ts:4762-4766`, `src/bots/telegram.ts:4736`
- **Parse mode:** none (plain text)
- **Exact copy:**
```text
Wager amount is below the minimum.
```
- **Button grid:**
```text
(no inline keyboard)
```
- **Notes:**
  - `/wager` floor copy: `USDC wagers must be at least $10.` / `USDC wagers are capped at $2.00 in dev mode.` / `SOL wagers must be at least 0.01 SOL.` / `SOL wagers are capped at 0.03 SOL in dev mode.` / `SOL wagers must be worth at least $10.`
  - Invalid amount: `Enter a positive USDC amount (max 6 decimals).` / `Enter a positive SOL amount (max 9 decimals).`
  - Usage: `Usage: /wager <code> <yes|no> <amount> [usdc|sol]`
  - Co-Host bounds: `Co-Host amount must be at least $2.` / `Co-Host amount must be at most $10.` / `That Co-Host amount is invalid. Tap the card again.` / `Enter a USDC amount between $2 and $10 (for example 5).`

### D6 — Expired / used / foreign callbacks `[inline-mirror]`

- **Trigger & surface:** Stale or foreign nonce/ticket/portfolio; callback alert.
- **Source:** `src/bots/telegram.ts:2580`, `src/bots/telegram.ts:2603`, `src/bots/telegram.ts:5037`, `src/bots/telegram.ts:5041`, `src/bots/telegram.ts:3804`, `src/bots/telegram.ts:1720-1729`
- **Parse mode:** none (plain text)
- **Exact copy:**
```text
This confirmation expired. Tap the card again.
```
- **Button grid:**
```text
(no inline keyboard)
```
- **Notes:**
  - `This quote expired. Tap the card again.` / `This confirmation was already used.`
  - `This ticket expired. Tap the card again.` / `This ticket belongs to another user.`
  - `This action is no longer available.` (generic decode failure)
  - `This portfolio message expired.` / `This portfolio message belongs to another user.`

### D7 — Slippage / min-liquidity / RPC failure `[absent]`

- **Trigger & surface:** No dedicated user-facing copy exists; absent.
- **Source:** `src/bots/telegram.ts:441-445`, `src/bots/telegram.ts:986-988`
- **Parse mode:** none (plain text)
- **Copy:** _metadata-only — no standalone message render_ (see notes).
- **Button grid:**
```text
(no inline keyboard)
```
- **Notes:**
  - No dedicated slippage/min-liquidity/RPC message on Telegram. The only slippage copy is the executor floor message (C11); quote-preview failures silently omit the `Est. fill` line; other failures collapse to `Wager failed. Please try again.` / `Market unavailable right now.` / `Market not found.`

### D8 — Live-trading disabled `[inline-mirror]`

- **Trigger & surface:** LIVE_TRADING_ENABLED=false; callback alert / plain reply.
- **Source:** `src/bots/telegram.ts:2590-2610`, `src/bots/telegram.ts:2411`, `src/core/autoClaim.ts:121-122`
- **Parse mode:** none (plain text)
- **Exact copy:**
```text
Live trading is disabled.
```
- **Button grid:**
```text
(no inline keyboard)
```
- **Notes:**
  - Build-without-executor variant: `Trading is not enabled in this build.`
  - Claims: `Claims are disabled while live trading is off.`
  - LP: `LP withdrawal is disabled while live trading is off.`
  - `/resolve`: `Resolution was simulated only (live trading disabled); nothing was broadcast or written.`

### D9 — Create/ops unavailable `[inline-mirror]`

- **Trigger & surface:** Missing ops wiring / disabled operator; plain reply.
- **Source:** `src/bots/telegram.ts:5578`, `src/bots/telegram.ts:5595-5597`, `src/bots/authorityOps.ts:333-338`
- **Parse mode:** none (plain text)
- **Exact copy:**
```text
Market resolution is disabled (AUTHORITY_OPS_ENABLED=false).
```
- **Button grid:**
```text
(no inline keyboard)
```
- **Notes:**
  - `Resolution is unavailable right now.` / `Resolution requires a live connection.`
  - Co-Host: `Co-Host deposits are unavailable in this build.` / `Co-Host deposit was not executed (<reason>).` / `Deposit confirmed on-chain; ledger reconciliation pending — contact support.`

### D10 — Refresh failures `[inline-mirror]`

- **Trigger & surface:** Refresh cooldown / missing market / edit failure; callback toast.
- **Source:** `src/bots/telegram.ts:2785`, `src/bots/telegram.ts:2793`, `src/bots/telegram.ts:2825`, `src/bots/telegram.ts:2798`
- **Parse mode:** none (plain text)
- **Copy:** _metadata-only — no standalone message render_ (see notes).
- **Button grid:**
```text
(no inline keyboard)
```
- **Notes:**
  - Identical toasts to B12; catalogued together.

### D11 — Group→DM zero-leak ladder `[inline-mirror]`

- **Trigger & surface:** Ephemeral unsupported / foreign context; delivery mechanic.
- **Source:** `src/bots/telegram.ts:559-623`, `src/bots/telegram.ts:3568-3574`
- **Parse mode:** none (plain text)
- **Copy:** _metadata-only — no standalone message render_ (see notes).
- **Button grid:**
```text
(no inline keyboard)
```
- **Notes:**
  - Never posts private content to the public chat; falls back to a show_alert + private DM. `✕ Dismiss` (`x:ped`) is the shared dismiss button.

---

## Category E — Lifecycle, Lock & Pyth Resolution

_Coverage: 14 states (11 previewable, 3 metadata-only)._

`LOCKED`/`RESOLVED` cards are the shared card renderer (see B). Pyth resolution flips the DB row and the broadcaster re-renders; Social resolution is an operator `/resolve <code> YES|NO`. There is no dedicated settlement message.

### E1 — LOCKED (awaiting settlement) `[exported renderer]`

- **Trigger & surface:** Expiry reached; awaiting Pyth Hermes or operator /resolve; card-only (= B6).
- **Source:** `src/bots/cardRenderer.ts:376-377`, `src/workers/pythResolver.ts:358-372`
- **Parse mode:** `HTML`
- **Copy:** _metadata-only — no standalone message render_ (see notes).
- **Button grid:**
```text
(no inline keyboard)
```
- **Notes:**
  - No separate 'awaiting settlement' message. PythResolver flips the DB row; the broadcaster re-renders.

### E2 — RESOLVED YES card `[exported renderer]`

- **Trigger & surface:** Pyth auto-resolve or social /resolve YES; group chat (HTML card).
- **Source:** `src/bots/cardRenderer.ts:487-511`, `src/bots/authorityOps.ts:408`
- **Parse mode:** `HTML`
- **Exact copy:**
```text
🎟️ <code>mock_ux_ab12</code> · ✅ RESOLVED

├ Creator: <b>@alice</b>
└ Co-hosts: <b>0</b>

<blockquote><b>Will SOL/USD be above $200 by 2026-12-15 15:00 UTC?</b>

🏆 Winner: <b>YES</b>
🟩 YES 100% : 0% NO 🟥
████████████</blockquote>

├ Pool: <b>$420.00</b>
├ VOL: <b>$80.00</b>
├ Mirrors: <b>2</b>
└ Traders: <b>9</b>

Proof: <a href="https://solscan.io/tx/5MASi45ub7Qe4ZE36UT5G6cU4ud8Fhhe4deS4F3cw9KTAb8dLcukC7edhDQ7cn5d4gEYkbUrMWeWQLGsCmrG6dLa">Solscan</a>
Wager with <a href="https://x.com/dili369_">wagenn</a>
```
- **Button grid:**
```text
Row 1: [ 📊 Portfolio ] → p:mock_ux_ab12 [ 🔄 Refresh ] → r:mock_ux_ab12
```
- **Notes:**
  - Pyth proof label is `Pyth Hermes`; social proof is `Solscan`.

### E3 — RESOLVED NO card `[exported renderer]`

- **Trigger & surface:** Pyth auto-resolve or social /resolve NO; group chat (HTML card).
- **Source:** `src/bots/cardRenderer.ts:487-511`
- **Parse mode:** `HTML`
- **Exact copy:**
```text
🎟️ <code>mock_ux_ab12</code> · ✅ RESOLVED

├ Creator: <b>@alice</b>
└ Co-hosts: <b>0</b>

<blockquote><b>Will SOL/USD be above $200 by 2026-12-15 15:00 UTC?</b>

🏆 Winner: <b>NO</b>
🟩 YES 0% : 100% NO 🟥
░░░░░░░░░░░░</blockquote>

├ Pool: <b>$420.00</b>
├ VOL: <b>$80.00</b>
├ Mirrors: <b>2</b>
└ Traders: <b>9</b>

Proof: <a href="https://solscan.io/tx/5MASi45ub7Qe4ZE36UT5G6cU4ud8Fhhe4deS4F3cw9KTAb8dLcukC7edhDQ7cn5d4gEYkbUrMWeWQLGsCmrG6dLa">Solscan</a>
Wager with <a href="https://x.com/dili369_">wagenn</a>
```
- **Button grid:**
```text
Row 1: [ 📊 Portfolio ] → p:mock_ux_ab12 [ 🔄 Refresh ] → r:mock_ux_ab12
```

### E4 — /resolve usage error `[inline-mirror]`

- **Trigger & surface:** Malformed /resolve arguments; any chat (plain reply).
- **Source:** `src/bots/telegram.ts:5559`
- **Parse mode:** none (plain text)
- **Exact copy:**
```text
Usage: /resolve <code> YES|NO
```
- **Button grid:**
```text
(no inline keyboard)
```

### E5 — /resolve unknown market `[inline-mirror]`

- **Trigger & surface:** No market with the given code; any chat (plain reply).
- **Source:** `src/bots/authorityOps.ts:282-287`, `src/bots/telegram.ts:5616`
- **Parse mode:** none (plain text)
- **Exact copy:**
```text
Unknown market mock_ux_ab12.
```
- **Button grid:**
```text
(no inline keyboard)
```

### E6 — /resolve on a PRICE_PYTH market `[inline-mirror]`

- **Trigger & surface:** Market type is PRICE_PYTH; any chat (plain reply).
- **Source:** `src/bots/authorityOps.ts:289-294`
- **Parse mode:** none (plain text)
- **Exact copy:**
```text
mock_ux_ab12 is a PRICE_PYTH market and resolves automatically via Pyth.
```
- **Button grid:**
```text
(no inline keyboard)
```

### E7 — /resolve already resolved `[inline-mirror]`

- **Trigger & surface:** winningSide set or status RESOLVED; any chat (plain reply).
- **Source:** `src/bots/authorityOps.ts:296-303`, `src/bots/authorityOps.ts:358-362`
- **Parse mode:** none (plain text)
- **Exact copy:**
```text
mock_ux_ab12 is already resolved (YES).
```
- **Button grid:**
```text
(no inline keyboard)
```
- **Notes:**
  - No-side variant: `<CODE> is already resolved.` On-chain variant: `<CODE> is already resolved on-chain (<SIDE>).`

### E8 — /resolve unauthorized `[inline-mirror]`

- **Trigger & surface:** Caller is not operator or resolver wallet; any chat (plain reply).
- **Source:** `src/bots/authorityOps.ts:325-330`
- **Parse mode:** none (plain text)
- **Exact copy:**
```text
You are not authorized to resolve this market.
```
- **Button grid:**
```text
(no inline keyboard)
```

### E9 — /resolve disabled `[inline-mirror]`

- **Trigger & surface:** AUTHORITY_OPS_ENABLED=false; any chat (plain reply).
- **Source:** `src/bots/telegram.ts:5595-5597`, `src/bots/authorityOps.ts:333-338`
- **Parse mode:** none (plain text)
- **Exact copy:**
```text
Market resolution is disabled (AUTHORITY_OPS_ENABLED=false).
```
- **Button grid:**
```text
(no inline keyboard)
```

### E10 — /resolve simulated `[inline-mirror]`

- **Trigger & surface:** No real on-chain resolve (sent !== true); any chat (plain reply).
- **Source:** `src/bots/authorityOps.ts:399-405`
- **Parse mode:** none (plain text)
- **Exact copy:**
```text
Resolution was simulated only (live trading disabled); nothing was broadcast or written.
```
- **Button grid:**
```text
(no inline keyboard)
```

### E11 — /resolve failure `[inline-mirror]`

- **Trigger & surface:** Unexpected resolve error; any chat (plain reply).
- **Source:** `src/bots/telegram.ts:5603`, `src/bots/authorityOps.ts:369-374`
- **Parse mode:** none (plain text)
- **Exact copy:**
```text
Resolution failed. Please try again.
```
- **Button grid:**
```text
(no inline keyboard)
```
- **Notes:**
  - Service failure message is sliced to 220 chars; no-live-connection: `Resolution requires a live connection.`

### E12 — /resolve success `[inline-mirror]`

- **Trigger & surface:** Resolve executed with a signature; any chat (plain reply).
- **Source:** `src/bots/telegram.ts:5607-5613`
- **Parse mode:** none (plain text)
- **Exact copy:**
```text
✅ Resolved mock_ux_ab12 as YES.
Tx: https://solscan.io/tx/5MASi45ub7Qe4ZE36UT5G6cU4ud8Fhhe4deS4F3cw9KTAb8dLcukC7edhDQ7cn5d4gEYkbUrMWeWQLGsCmrG6dLa
```
- **Button grid:**
```text
(no inline keyboard)
```
- **Notes:**
  - `Tx:` line only when a signature exists; triggers auto-claim (F).

### E13 — Voided / Cancelled / Refundable market `[unreachable]`

- **Trigger & surface:** No command or flow voids/refunds a market; unreachable renderer branch (= B9).
- **Source:** `src/bots/cardRenderer.ts:380-381`, `src/db/schema.ts:44`
- **Parse mode:** `HTML`
- **Copy:** _metadata-only — no standalone message render_ (see notes).
- **Button grid:**
```text
(no inline keyboard)
```
- **Notes:**
  - Only REFUNDED (B9) is renderable; there is no void/refund command and no refund-claim path.

### E14 — Disputed / manual resolution `[absent]`

- **Trigger & surface:** Not implemented; absent.
- **Source:** `src/bots/authorityOps.ts:273-438`
- **Parse mode:** none (plain text)
- **Copy:** _metadata-only — no standalone message render_ (see notes).
- **Button grid:**
```text
(no inline keyboard)
```
- **Notes:**
  - Resolution is binary operator /resolve <code> YES|NO (SOCIAL only); PRICE_PYTH auto-resolves. No dispute/evidence/arbitration UI exists.

---

## Category F — Claim & Payout

_Coverage: 12 states (10 previewable, 2 metadata-only)._

Claims are DM-only. The group card has no claim button; the winning claim affordance appears in the DM `/portfolio` keyboard. Receipt copy is fully exported via `claimResultMessage` / auto-claim notifications.

### F1 — DM /portfolio claim button (resolved) `[inline-mirror]`

- **Trigger & surface:** Resolved market with a winning side; DM (HTML) — summary + claim row.
- **Source:** `src/bots/telegram.ts:4089-4100`, `src/bots/telegram.ts:4200-4230`
- **Parse mode:** `HTML`
- **Exact copy:**
```text
Assets
SOL: 0.5SOL
USDC: 12.34USDC

Positions
Open: 2
• mock_ux_ab12 YES 25 · LIVE
• mock_ux_cd34 NO 10 · LOCKED
Closed: 1
• mock_ux_ef56 YES 5 · RESOLVED
Prediction: 0
```
- **Button grid:**
```text
Row 1: [ 🏆 Claim mock_ux_ab12 ] → c:mock_ux_ab12:USDC
```
- **Notes:**
  - Composite preview: the real DM message is the `loadPortfolioSummary` text plus an appended `[ 🏆 Claim <CODE> ]` row (`c:<CODE>:USDC`).
  - The summary text is shared by G14/F1/F10/G16.

### F2 — Claim success receipt `[exported renderer]`

- **Trigger & surface:** c:<CODE>:USDC → CLAIMED; DM plain text.
- **Source:** `src/core/autoClaim.ts:108-129`, `src/bots/telegram.ts:3890-3893`
- **Parse mode:** none (plain text)
- **Exact copy:**
```text
🏆 Claimed $25.00 USDC from mock_ux_ab12
https://solscan.io/tx/5MASi45ub7Qe4ZE36UT5G6cU4ud8Fhhe4deS4F3cw9KTAb8dLcukC7edhDQ7cn5d4gEYkbUrMWeWQLGsCmrG6dLa
```
- **Button grid:**
```text
(no inline keyboard)
```

### F3 — Nothing to claim `[exported renderer]`

- **Trigger & surface:** CLAIM status NOTHING_TO_CLAIM; DM plain text.
- **Source:** `src/core/autoClaim.ts:117-118`
- **Parse mode:** none (plain text)
- **Exact copy:**
```text
No winnings to claim for mock_ux_ab12 — either your payout was already auto-credited to your wallet or you hold no winning shares.
```
- **Button grid:**
```text
(no inline keyboard)
```

### F4 — Claim on unresolved market `[exported renderer]`

- **Trigger & surface:** CLAIM status NOT_RESOLVED; DM plain text.
- **Source:** `src/core/autoClaim.ts:119-120`
- **Parse mode:** none (plain text)
- **Exact copy:**
```text
mock_ux_ab12 is not resolved yet. Check back after it settles.
```
- **Button grid:**
```text
(no inline keyboard)
```

### F5 — Claim, live trading off `[exported renderer]`

- **Trigger & surface:** CLAIM status LIVE_TRADING_DISABLED; DM plain text.
- **Source:** `src/core/autoClaim.ts:121-122`
- **Parse mode:** none (plain text)
- **Exact copy:**
```text
Claims are disabled while live trading is off.
```
- **Button grid:**
```text
(no inline keyboard)
```

### F6 — Claim, no user `[exported renderer]`

- **Trigger & surface:** CLAIM status USER_NOT_FOUND; DM plain text.
- **Source:** `src/core/autoClaim.ts:123-124`
- **Parse mode:** none (plain text)
- **Exact copy:**
```text
Open /wallet in DM to create or import a wallet first.
```
- **Button grid:**
```text
(no inline keyboard)
```

### F7 — Claim RPC/network failure `[exported renderer]`

- **Trigger & surface:** CLAIM status RPC_ERROR; DM plain text.
- **Source:** `src/core/autoClaim.ts:125-127`
- **Parse mode:** none (plain text)
- **Exact copy:**
```text
Claim failed on the network. Please try again in a moment.
```
- **Button grid:**
```text
(no inline keyboard)
```

### F8 — Group claim tap rejected `[inline-mirror]`

- **Trigger & surface:** Group/forged claim callback; callback alert.
- **Source:** `src/bots/telegram.ts:3866-3872`, `src/bots/telegram.ts:3875-3877`
- **Parse mode:** none (plain text)
- **Exact copy:**
```text
Open /portfolio in a private chat to claim winnings.
```
- **Button grid:**
```text
(no inline keyboard)
```
- **Notes:**
  - No executor: `Claims are unavailable in this build.` No user: `Open /wallet in DM to create or import a wallet first.`

### F9 — Auto-paid DM notification `[inline-mirror]`

- **Trigger & surface:** Post-resolution auto-claim success; DM plain text.
- **Source:** `src/core/autoClaim.ts:1045-1050`
- **Parse mode:** none (plain text)
- **Exact copy:**
```text
🏆 Auto-paid $25.00 USDC from mock_ux_ab12 — already in your wallet
https://solscan.io/tx/5MASi45ub7Qe4ZE36UT5G6cU4ud8Fhhe4deS4F3cw9KTAb8dLcukC7edhDQ7cn5d4gEYkbUrMWeWQLGsCmrG6dLa
```
- **Button grid:**
```text
(no inline keyboard)
```

### F10 — Unresolved-position buttons `[inline-mirror]`

- **Trigger & surface:** Portfolio row for an unresolved market; DM (HTML) — summary + unresolved-position rows.
- **Source:** `src/bots/telegram.ts:4104-4129`, `src/bots/telegram.ts:3845-3847`, `src/bots/telegram.ts:4200-4230`
- **Parse mode:** `HTML`
- **Exact copy:**
```text
Assets
SOL: 0.5SOL
USDC: 12.34USDC

Positions
Open: 2
• mock_ux_ab12 YES 25 · LIVE
• mock_ux_cd34 NO 10 · LOCKED
Closed: 1
• mock_ux_ef56 YES 5 · RESOLVED
Prediction: 0
```
- **Button grid:**
```text
Row 1: [ 💸 Cash Out mock_ux_ab12 ] → p:mock_ux_ab12:CASHOUT [ 🏆 Claim USDC mock_ux_ab12 ] → c:mock_ux_ab12:USDC [ 🏆 Claim SOL mock_ux_ab12 ] → c:mock_ux_ab12:SOL
```
- **Notes:**
  - Composite preview: the real DM message is the `loadPortfolioSummary` text plus the unresolved-position row.
  - Rows: `[ 💸 Cash Out <CODE> ]` (`p:<CODE>:CASHOUT`), `[ 🏆 Claim USDC <CODE> ]` (`c:<CODE>:USDC`), `[ 🏆 Claim SOL <CODE> ]` (`c:<CODE>:SOL`).
  - Cash Out is a 'coming soon' toast: `Automated exits & claims are coming soon.` Claim USDC/SOL on an unresolved market returns the NOT_RESOLVED copy (F4).

### F11 — Refund claim (void market) `[absent]`

- **Trigger & surface:** No refund flow exists; absent.
- **Source:** `src/core/autoClaim.ts:117-118`
- **Parse mode:** none (plain text)
- **Copy:** _metadata-only — no standalone message render_ (see notes).
- **Button grid:**
```text
(no inline keyboard)
```
- **Notes:**
  - `NOTHING_TO_CLAIM` (F3) is the closest copy; there is no REFUNDED claim path.

### F12 — Group card on RESOLVED has no claim affordance `[exported renderer]`

- **Trigger & surface:** Terminal card keyboard; card-only (= B7/B8).
- **Source:** `src/bots/cardRenderer.ts:950-982`
- **Parse mode:** `HTML`
- **Copy:** _metadata-only — no standalone message render_ (see notes).
- **Button grid:**
```text
(no inline keyboard)
```
- **Notes:**
  - Terminal row is `[ 📊 Portfolio ][ 🔄 Refresh ]` only; claims are discovered via DM Portfolio (F1).

---

## Category G — Creator / LP Deposit & Withdrawal / Portfolio

_Coverage: 22 states (21 previewable, 1 metadata-only)._

Co-Host/LP and portfolio surfaces mix exported formatters (group portfolio, LP receipts) with inline-mirror ephemeral handlers (Co-Host panel, DM summary).

### G1 — Co-Host panel (ephemeral) `[inline-mirror]`

- **Trigger & surface:** Tap 💧 Co-Host → c:<CODE>; group ephemeral (HTML) — previewed as a normal message.
- **Source:** `src/bots/telegram.ts:2255-2338`
- **Parse mode:** `HTML`
- **Exact copy:**
```text
💧 Co-Host mock_ux_ab12
Pool: $420
Co-hosts: 0
Your balance: 12.34 USDC

Seed a private tranche ($2–$10):
```
- **Button grid:**
```text
Row 1: [ $2 ] → x:chp:mock_ux_ab12:16v7k [ $5 ] → x:chp:mock_ux_ab12:2z60w [ $10 ] → x:chp:mock_ux_ab12:5yc1s
Row 2: [ ✏️ Custom Amount ] → x:chc:mock_ux_ab12
Row 3: [ ✕ Dismiss ] → x:ped:mock_ux_dismiss
```
- **Notes:**
  - `formatUsdc` drops `.00`, so the pool/balance lines are `$420` / `$12.34`.
  - Presets are filtered by the $2–$10 seed range, user cap, and live USDC; zero-leak fallback DM: `Use /join <CODE> cohost <amount> to Co-Host this market.`

### G2 — Co-Host panel, unregistered variant `[inline-mirror]`

- **Trigger & surface:** 💧 Co-Host without a wallet; group ephemeral (HTML).
- **Source:** `src/bots/telegram.ts:2291-2320`
- **Parse mode:** `HTML`
- **Exact copy:**
```text
💧 Co-Host mock_ux_ab12
Pool: $420
Co-hosts: 0
Open /wallet in DM to create or import a wallet before Co-Hosting.

Then tap Co-Host again.
```
- **Button grid:**
```text
Row 1: [ ✕ Dismiss ] → x:ped:mock_ux_dismiss
```
- **Notes:**
  - Presets and the custom-amount row are omitted without a wallet.

### G3 — Co-Host terminal rejection `[inline-mirror]`

- **Trigger & surface:** Co-Host on a LOCKED/RESOLVED/REFUNDED market; callback alert / DM.
- **Source:** `src/bots/telegram.ts:2260-2266`, `src/bots/telegram.ts:2367-2370`, `src/bots/telegram.ts:2419-2421`
- **Parse mode:** none (plain text)
- **Exact copy:**
```text
This market is closed; Co-Host is unavailable.
```
- **Button grid:**
```text
(no inline keyboard)
```

### G4 — Co-Host custom amount DM prompt `[inline-mirror]`

- **Trigger & surface:** ✏️ Custom Amount → x:chc:<CODE>; DM (HTML).
- **Source:** `src/bots/telegram.ts:2363-2397`
- **Parse mode:** `HTML`
- **Exact copy:**
```text
✏️ Co-Host mock_ux_ab12
Reply with a USDC amount between $2 and $10 (for example <code>5</code>).
```
- **Button grid:**
```text
(no inline keyboard)
```
- **Notes:**
  - DM-open failure alert: `Couldn't open a DM. Use /join <CODE> cohost <amount>.`

### G5 — Co-Host custom amount invalid retry `[inline-mirror]`

- **Trigger & surface:** Non-numeric reply to the armed Co-Host prompt; DM plain text.
- **Source:** `src/bots/telegram.ts:2548-2551`
- **Parse mode:** none (plain text)
- **Exact copy:**
```text
Enter a USDC amount between $2 and $10 (for example 5).
```
- **Button grid:**
```text
(no inline keyboard)
```

### G6 — Co-Host deposit success receipt `[inline-mirror]`

- **Trigger & surface:** Co-Host deposit executed; DM plain text / reply.
- **Source:** `src/bots/telegram.ts:2236-2247`
- **Parse mode:** none (plain text)
- **Exact copy:**
```text
💧 Co-Hosted $5 into mock_ux_ab12
Pool now $425
https://solscan.io/tx/5MASi45ub7Qe4ZE36UT5G6cU4ud8Fhhe4deS4F3cw9KTAb8dLcukC7edhDQ7cn5d4gEYkbUrMWeWQLGsCmrG6dLa
```
- **Button grid:**
```text
(no inline keyboard)
```

### G7 — Co-Host deposit rejections `[inline-mirror]`

- **Trigger & surface:** Pre-flight rejection in executeCohostDeposit; DM plain text / reply.
- **Source:** `src/bots/telegram.ts:2403-2527`
- **Parse mode:** none (plain text)
- **Exact copy:**
```text
Insufficient USDC: you have $5, need $10.
```
- **Button grid:**
```text
(no inline keyboard)
```
- **Notes:**
  - Full set: `Live trading is disabled.` / `Unknown market code.` / `This market is closed; Co-Host is unavailable.` / `Open /wallet in DM to create or import a wallet before Co-Hosting.` / `Co-Host amount must be at least $2.` / `Co-Host amount must be at most $10.` / `That exceeds your per-transaction cap ($X.XX).` / `Co-Host deposits are unavailable in this build.` / `Co-Host deposit was not executed (<reason>).` / `Deposit confirmed on-chain; ledger reconciliation pending — contact support.`

### G8 — /join usage error `[inline-mirror]`

- **Trigger & surface:** Missing /join code; any chat (plain reply).
- **Source:** `src/bots/telegram.ts:5392`
- **Parse mode:** none (plain text)
- **Exact copy:**
```text
Usage: /join WGN-XXXX [cohost] [amountUsd]
```
- **Button grid:**
```text
(no inline keyboard)
```

### G9 — /join unknown market `[inline-mirror]`

- **Trigger & surface:** Unknown /join code; any chat (plain reply).
- **Source:** `src/bots/telegram.ts:5401`
- **Parse mode:** none (plain text)
- **Exact copy:**
```text
Unknown market code.
```
- **Button grid:**
```text
(no inline keyboard)
```

### G10 — /join cohost validation `[inline-mirror]`

- **Trigger & surface:** Invalid /join cohost amount; any chat (plain reply).
- **Source:** `src/bots/telegram.ts:5424-5460`
- **Parse mode:** none (plain text)
- **Exact copy:**
```text
Co-Host liquidity must be at least $1.00 USDC.
```
- **Button grid:**
```text
(no inline keyboard)
```
- **Notes:**
  - Also: `Co-Host amount must be a positive USDC value with at most 6 decimals.` / `Co-Host liquidity exceeds the $10 dev cap.` / `Open /wallet in DM to create or import a wallet before Co-Hosting.` / `Co-Host amount exceeds your per-transaction cap ($X.XX).`

### G11 — /join cohost deposit not executed → mirror `[inline-mirror]`

- **Trigger & surface:** Co-Host deposit fails during /join; any chat (plain reply).
- **Source:** `src/bots/telegram.ts:5486-5492`
- **Parse mode:** none (plain text)
- **Exact copy:**
```text
Co-Host liquidity deposit was not executed (deposit failed). Joined as a mirror instead; use /join mock_ux_ab12 for a mirror card.
```
- **Button grid:**
```text
(no inline keyboard)
```

### G12 — /join cohost success `[inline-mirror]`

- **Trigger & surface:** Co-Host deposit executed during /join; any chat (plain reply).
- **Source:** `src/bots/telegram.ts:5540-5542`
- **Parse mode:** none (plain text)
- **Exact copy:**
```text
Joined mock_ux_ab12 as a Co-Host.
```
- **Button grid:**
```text
(no inline keyboard)
```

### G13 — /join posts the group card `[exported renderer]`

- **Trigger & surface:** Any successful /join; group card (= B).
- **Source:** `src/bots/telegram.ts:5524-5535`
- **Parse mode:** `HTML`
- **Copy:** _metadata-only — no standalone message render_ (see notes).
- **Button grid:**
```text
(no inline keyboard)
```
- **Notes:**
  - No separate mirror chatter; the card is the shared renderer (B1–B11).

### G14 — DM /portfolio summary `[inline-mirror]`

- **Trigger & surface:** /portfolio in a private chat; DM (HTML).
- **Source:** `src/bots/telegram.ts:4200-4230`, `src/bots/telegram.ts:5619-5638`
- **Parse mode:** `HTML`
- **Exact copy:**
```text
Assets
SOL: 0.5SOL
USDC: 12.34USDC

Positions
Open: 2
• mock_ux_ab12 YES 25 · LIVE
• mock_ux_cd34 NO 10 · LOCKED
Closed: 1
• mock_ux_ef56 YES 5 · RESOLVED
Prediction: 0
```
- **Button grid:**
```text
(no inline keyboard)
```
- **Notes:**
  - `formatMinorUnits` has NO space before the unit (`0.5SOL`). Zero balances: `SOL: unavailable` / `USDC: unavailable`.
  - The live DM message appends one or more of the F1/F10/G16 button rows; those states preview the full composite (summary + row).
  - An optional prediction block may be appended (HTML) when prediction lines exist.

### G15 — Group ephemeral 📊 Portfolio `[exported renderer]`

- **Trigger & surface:** Tap 📊 Portfolio → p:<CODE>; group ephemeral (HTML) — previewed as a normal message.
- **Source:** `src/bots/telegram.ts:2731-2768`, `src/bots/cardRenderer.ts:292-355`
- **Parse mode:** `HTML`
- **Exact copy:**
```text
💼 Assets: $12.34 USDC · 0.5 SOL (~$87.34 total)
<b>Open (2):</b>
• mock_ux_ab12 YES 25 · LIVE
• mock_ux_cd34 NO 10 · LOCKED
<b>Closed (1):</b>
• mock_ux_ef56 YES 5 · RESOLVED
```
- **Button grid:**
```text
Row 1: [ ❌ Cancel ] → x:ed:mock_ux_portfolio
```
- **Notes:**
  - Uses the exported `formatPortfolioText` verbatim; `solUsdE6>0` appends ` (~$X total)`.
  - Empty group: `<b>Open (0):</b> None` / `<b>Closed (0):</b> None`; no balances: `💼 Assets: Balance unavailable`.

### G16 — DM /portfolio LP withdraw button `[inline-mirror]`

- **Trigger & surface:** Resolved market with a non-withdrawn LP row; DM (HTML) — summary + LP-withdraw row.
- **Source:** `src/bots/telegram.ts:4178-4187`, `src/bots/telegram.ts:4200-4230`
- **Parse mode:** `HTML`
- **Exact copy:**
```text
Assets
SOL: 0.5SOL
USDC: 12.34USDC

Positions
Open: 2
• mock_ux_ab12 YES 25 · LIVE
• mock_ux_cd34 NO 10 · LOCKED
Closed: 1
• mock_ux_ef56 YES 5 · RESOLVED
Prediction: 0
```
- **Button grid:**
```text
Row 1: [ 💧 Withdraw LP mock_ux_ab12 ] → c:mock_ux_ab12:LP
```
- **Notes:**
  - Composite preview: the real DM message is the `loadPortfolioSummary` text plus an appended `[ 💧 Withdraw LP <CODE> ]` row (`c:<CODE>:LP`).
  - The summary text is shared by G14/F1/F10/G16.

### G17 — LP withdraw success `[exported renderer]`

- **Trigger & surface:** c:<CODE>:LP → WITHDRAWN; DM plain text.
- **Source:** `src/core/autoClaim.ts:135-158`, `src/bots/telegram.ts:3935-3938`
- **Parse mode:** none (plain text)
- **Exact copy:**
```text
💧 Withdrew LP from mock_ux_ab12 — $8.40 USDC returned
https://solscan.io/tx/5MASi45ub7Qe4ZE36UT5G6cU4ud8Fhhe4deS4F3cw9KTAb8dLcukC7edhDQ7cn5d4gEYkbUrMWeWQLGsCmrG6dLa
```
- **Button grid:**
```text
(no inline keyboard)
```

### G18 — LP withdraw non-success `[exported renderer]`

- **Trigger & surface:** LP withdraw NOTHING_TO_WITHDRAW / NOT_RESOLVED / disabled / error; DM plain text.
- **Source:** `src/core/autoClaim.ts:146-156`
- **Parse mode:** none (plain text)
- **Exact copy:**
```text
No LP liquidity to withdraw for mock_ux_ab12 — it was already withdrawn or never deposited.
```
- **Button grid:**
```text
(no inline keyboard)
```
- **Notes:**
  - Also NOT_RESOLVED, LIVE_TRADING_DISABLED, USER_NOT_FOUND, RPC_ERROR.

### G19 — LP withdraw group/forged rejection `[inline-mirror]`

- **Trigger & surface:** Group or forged LP withdraw callback; callback alert.
- **Source:** `src/bots/telegram.ts:3908-3922`
- **Parse mode:** none (plain text)
- **Exact copy:**
```text
Open /portfolio in a private chat to withdraw LP.
```
- **Button grid:**
```text
(no inline keyboard)
```
- **Notes:**
  - No executor: `LP withdrawal is unavailable in this build.` No user: `Open /wallet in DM to create or import a wallet first.`

### G20 — Auto-withdraw DM notification `[inline-mirror]`

- **Trigger & surface:** Post-resolution auto LP settlement success; DM plain text.
- **Source:** `src/core/autoClaim.ts:1085-1101`
- **Parse mode:** none (plain text)
- **Exact copy:**
```text
💧 Auto-withdrew $8.40 LP USDC from mock_ux_ab12 — already in your wallet
https://solscan.io/tx/5MASi45ub7Qe4ZE36UT5G6cU4ud8Fhhe4deS4F3cw9KTAb8dLcukC7edhDQ7cn5d4gEYkbUrMWeWQLGsCmrG6dLa
```
- **Button grid:**
```text
(no inline keyboard)
```

### G21 — Portfolio empty states `[exported renderer]`

- **Trigger & surface:** No positions; group ephemeral (HTML).
- **Source:** `src/bots/cardRenderer.ts:321-355`, `src/bots/telegram.ts:4221-4228`
- **Parse mode:** `HTML`
- **Exact copy:**
```text
💼 Assets: $12.34 USDC · 0.5 SOL
<b>Open (0):</b> None
<b>Closed (0):</b> None
```
- **Button grid:**
```text
(no inline keyboard)
```
- **Notes:**
  - DM formatter uses `Open: 0` / `Closed: 0`; group uses `<b>Open (0):</b> None`.

### G22 — Portfolio dismiss `[inline-mirror]`

- **Trigger & surface:** Tap ❌ Cancel → x:ed:<nonce>; callback alert (ephemeral deleted).
- **Source:** `src/bots/telegram.ts:1716-1742`
- **Parse mode:** none (plain text)
- **Exact copy:**
```text
This portfolio message expired.
```
- **Button grid:**
```text
(no inline keyboard)
```
- **Notes:**
  - Foreign: `This portfolio message belongs to another user.`

---

## 9. Non-existent / unreachable states (explicit)

The following are **absent from the codebase** or renderer-only, and must not
be implied by any marketing copy:

1. **No interactive creation wizard.** Creation is a single operator `/create <spec>` command. There is no asset-selection menu, target-price prompt, direction toggle, expiry picker, or liquidity prompt message (A1–A16, `src/bots/telegram.ts:4526-4571`).
2. **No stake ladder on the group card.** The card exposes only `🟢 YES` / `🔴 NO` ticket triggers; the ladder lives in the ephemeral ticket and shows at most **two** presets (`.slice(0, 2)`, `src/bots/telegram.ts:4835-4843`).
3. **No resolver identity line rendered.** `formatResolverIdentity` exists (`src/bots/cardRenderer.ts:357-362`) but `renderMarketBody` never calls it; Social vs Pyth is visible only via the question text.
4. **REFUNDED has renderer support but no producer.** `↩️ REFUNDED` renders (B9), but no code writes `markets.status = "REFUNDED"` outside the schema enum and read-side guards; there is no void/cancel/refund command.
5. **No void/refund command.** There is no operator command, callback, or background path that voids or refunds a market, and no refund-claim flow (E13, F11).
6. **No dispute/manual-resolution flow.** Resolution is binary operator `/resolve <code> YES|NO` for SOCIAL; PRICE_PYTH auto-resolves via Pyth. No evidence/arbitration UI exists (E14).
7. **Cash Out is a 'coming soon' toast.** `p:<CODE>:CASHOUT` only answers `Automated exits & claims are coming soon.` (`src/bots/telegram.ts:3845-3847`).
8. **No dedicated slippage/min-liquidity/RPC copy.** Quote-preview failures silently omit the `Est. fill` line; other failures collapse to generic executor copy (`Wager failed. Please try again.`, `Market unavailable right now.`, `Market not found.`) — see D7/C11.
9. **`a:` asset-preference callback is dead.** No card/ticket emits it (C14). `t:<CODE>` refresh fallback is also dead for cards, since `t:` carries a quote nonce (B13).

---

## 10. How to run the live preview

Dry-run (zero network; safe for anyone):

```bash
bun run scripts/preview-social-pyth-cards.ts --dry-run
```

Live preview (user-only; never run by agents):

```bash
PREVIEW_CHAT_ID=<chat_id> bun run scripts/preview-social-pyth-cards.ts
```

Subset selection (comma-separated categories and/or state IDs):

```bash
bun run scripts/preview-social-pyth-cards.ts <chat_id> --only=B,E,F
bun run scripts/preview-social-pyth-cards.ts --dry-run --only=B1,C7
```

**Token env:** the repository uses `TG_BOT_TOKEN`. The script accepts
`TELEGRAM_BOT_TOKEN` first (task spec) with a `TG_BOT_TOKEN` fallback. Bun loads
`.env` automatically. The token is required only for live sends and is **never**
printed. Live sends use a 450 ms delay, a plain section header per category, a
separate `[ID — Name]` label per state, then the production text/keyboard; card
sends set `link_preview_options: { is_disabled: true }`. B9 (`unreachable`) is
never live-sent.

---

## 11. Source-evidence appendix

| State | Source |
|---|---|
| A1 | `src/bots/telegram.ts:4532-4536` |
| A2 | `src/bots/telegram.ts:4538-4541`<br>`src/bots/telegram.ts:4562-4565` |
| A3 | `src/bots/telegram.ts:4561-4570` |
| A4 | `src/core/pythCreateSpec.ts:88-96`<br>`src/bots/authorityOps.ts:1087-1088`<br>`src/bots/telegram.ts:4555-4558` |
| A5 | `src/core/pythCreateSpec.ts:99-100`<br>`src/bots/authorityOps.ts:1081-1086` |
| A6 | `src/core/pythCreateSpec.ts:103-105`<br>`src/core/pythCreateSpec.ts:121-171`<br>`src/core/pythCreateSpec.ts:254-409`<br>`src/core/pythCreateSpec.ts:453-458`<br>`src/core/pythCreateSpec.ts:590-631`<br>`src/core/pythFeeds.ts:92-106`<br>`src/bots/authorityOps.ts:795-799` |
| A7 | `src/bots/authorityOps.ts:617-689`<br>`src/bots/authorityOps.ts:875-887`<br>`src/bots/authorityOps.ts:1130-1144` |
| A8 | `src/bots/authorityOps.ts:918-923`<br>`src/bots/authorityOps.ts:1178-1184` |
| A9 | `src/bots/authorityOps.ts:978-983`<br>`src/bots/authorityOps.ts:1216-1235` |
| A10 | `src/bots/telegram.ts:4424-4428`<br>`src/bots/telegram.ts:4494-4496` |
| A11 | `src/bots/telegram.ts:4429-4443`<br>`src/bots/telegram.ts:4497-4507` |
| A12 | `src/bots/telegram.ts:4444-4446`<br>`src/bots/telegram.ts:4508-4510` |
| A13 | `src/bots/telegram.ts:4371-4405` |
| A14 | `src/bots/telegram.ts:4601-4670`<br>`src/bots/telegram.ts:898-923` |
| A15 | `src/bots/telegram.ts:4573-4593` |
| A16 | `src/bots/telegram.ts:4328-4340` |
| B1 | `src/bots/cardRenderer.ts:471-526`<br>`src/bots/cardRenderer.ts:920-982`<br>`src/bots/telegram.ts:898-923`<br>`src/workers/cardBroadcaster.ts:687-704` |
| B2 | `src/bots/cardRenderer.ts:471-517`<br>`src/bots/cardRenderer.ts:357-362` |
| B3 | `src/bots/authorityOps.ts:944`<br>`src/bots/authorityOps.ts:1206` |
| B4 | `src/bots/cardRenderer.ts:368-383` |
| B5 | `src/bots/cardRenderer.ts:481-482`<br>`src/bots/cardRenderer.ts:194-208` |
| B6 | `src/bots/cardRenderer.ts:376-377`<br>`src/bots/cardRenderer.ts:920-982` |
| B7 | `src/bots/cardRenderer.ts:378-379`<br>`src/bots/cardRenderer.ts:487-511` |
| B8 | `src/bots/cardRenderer.ts:378-379`<br>`src/bots/cardRenderer.ts:487-511` |
| B9 | `src/bots/cardRenderer.ts:380-381`<br>`src/bots/cardRenderer.ts:389-391` |
| B10 | `src/bots/cardRenderer.ts:473`<br>`src/bots/cardRenderer.ts:64-75` |
| B11 | `src/bots/cardRenderer.ts:474`<br>`src/bots/cardRenderer.ts:498` |
| B12 | `src/bots/telegram.ts:2774-2833` |
| B13 | `src/bots/telegram.ts:3828-3835` |
| C1 | `src/bots/telegram.ts:4801-4897`<br>`src/bots/telegram.ts:4900-4926` |
| C2 | `src/bots/telegram.ts:4822-4896` |
| C3 | `src/bots/telegram.ts:4929-4976` |
| C4 | `src/bots/telegram.ts:5027-5077` |
| C5 | `src/bots/telegram.ts:4979-5024` |
| C6 | `src/bots/telegram.ts:5083-5136` |
| C7 | `src/bots/telegram.ts:2064-2086`<br>`src/bots/telegram.ts:2088-2146`<br>`src/bots/telegram.ts:925-998` |
| C8 | `src/bots/telegram.ts:4679-4722`<br>`src/bots/telegram.ts:4725-4798` |
| C9 | `src/bots/telegram.ts:2127-2141` |
| C10 | `src/bots/telegram.ts:2148-2196` |
| C11 | `src/bots/telegram.ts:2566-2696`<br>`src/index.ts:282-451` |
| C12 | `src/workers/cardBroadcaster.ts:687-704`<br>`src/index.ts:169-204` |
| C13 | `src/bots/telegram.ts:2698-2711` |
| C14 | `src/bots/telegram.ts:2713-2729` |
| D1 | `src/bots/telegram.ts:2631`<br>`src/bots/telegram.ts:4747`<br>`src/bots/telegram.ts:1443-1461`<br>`src/bots/telegram.ts:4305-4317` |
| D2 | `src/bots/telegram.ts:4908`<br>`src/bots/telegram.ts:4996`<br>`src/bots/telegram.ts:5047`<br>`src/bots/telegram.ts:2643` |
| D3 | `src/bots/telegram.ts:2660`<br>`src/bots/telegram.ts:4783-4785`<br>`src/bots/telegram.ts:2449-2451` |
| D4 | `src/bots/telegram.ts:2456-2458`<br>`src/index.ts:389-407` |
| D5 | `src/bots/telegram.ts:2653`<br>`src/bots/assetConvert.ts:143-171`<br>`src/bots/telegram.ts:4762-4766`<br>`src/bots/telegram.ts:4736` |
| D6 | `src/bots/telegram.ts:2580`<br>`src/bots/telegram.ts:2603`<br>`src/bots/telegram.ts:5037`<br>`src/bots/telegram.ts:5041`<br>`src/bots/telegram.ts:3804`<br>`src/bots/telegram.ts:1720-1729` |
| D7 | `src/bots/telegram.ts:441-445`<br>`src/bots/telegram.ts:986-988` |
| D8 | `src/bots/telegram.ts:2590-2610`<br>`src/bots/telegram.ts:2411`<br>`src/core/autoClaim.ts:121-122` |
| D9 | `src/bots/telegram.ts:5578`<br>`src/bots/telegram.ts:5595-5597`<br>`src/bots/authorityOps.ts:333-338` |
| D10 | `src/bots/telegram.ts:2785`<br>`src/bots/telegram.ts:2793`<br>`src/bots/telegram.ts:2825`<br>`src/bots/telegram.ts:2798` |
| D11 | `src/bots/telegram.ts:559-623`<br>`src/bots/telegram.ts:3568-3574` |
| E1 | `src/bots/cardRenderer.ts:376-377`<br>`src/workers/pythResolver.ts:358-372` |
| E2 | `src/bots/cardRenderer.ts:487-511`<br>`src/bots/authorityOps.ts:408` |
| E3 | `src/bots/cardRenderer.ts:487-511` |
| E4 | `src/bots/telegram.ts:5559` |
| E5 | `src/bots/authorityOps.ts:282-287`<br>`src/bots/telegram.ts:5616` |
| E6 | `src/bots/authorityOps.ts:289-294` |
| E7 | `src/bots/authorityOps.ts:296-303`<br>`src/bots/authorityOps.ts:358-362` |
| E8 | `src/bots/authorityOps.ts:325-330` |
| E9 | `src/bots/telegram.ts:5595-5597`<br>`src/bots/authorityOps.ts:333-338` |
| E10 | `src/bots/authorityOps.ts:399-405` |
| E11 | `src/bots/telegram.ts:5603`<br>`src/bots/authorityOps.ts:369-374` |
| E12 | `src/bots/telegram.ts:5607-5613` |
| E13 | `src/bots/cardRenderer.ts:380-381`<br>`src/db/schema.ts:44` |
| E14 | `src/bots/authorityOps.ts:273-438` |
| F1 | `src/bots/telegram.ts:4089-4100`<br>`src/bots/telegram.ts:4200-4230` |
| F2 | `src/core/autoClaim.ts:108-129`<br>`src/bots/telegram.ts:3890-3893` |
| F3 | `src/core/autoClaim.ts:117-118` |
| F4 | `src/core/autoClaim.ts:119-120` |
| F5 | `src/core/autoClaim.ts:121-122` |
| F6 | `src/core/autoClaim.ts:123-124` |
| F7 | `src/core/autoClaim.ts:125-127` |
| F8 | `src/bots/telegram.ts:3866-3872`<br>`src/bots/telegram.ts:3875-3877` |
| F9 | `src/core/autoClaim.ts:1045-1050` |
| F10 | `src/bots/telegram.ts:4104-4129`<br>`src/bots/telegram.ts:3845-3847`<br>`src/bots/telegram.ts:4200-4230` |
| F11 | `src/core/autoClaim.ts:117-118` |
| F12 | `src/bots/cardRenderer.ts:950-982` |
| G1 | `src/bots/telegram.ts:2255-2338` |
| G2 | `src/bots/telegram.ts:2291-2320` |
| G3 | `src/bots/telegram.ts:2260-2266`<br>`src/bots/telegram.ts:2367-2370`<br>`src/bots/telegram.ts:2419-2421` |
| G4 | `src/bots/telegram.ts:2363-2397` |
| G5 | `src/bots/telegram.ts:2548-2551` |
| G6 | `src/bots/telegram.ts:2236-2247` |
| G7 | `src/bots/telegram.ts:2403-2527` |
| G8 | `src/bots/telegram.ts:5392` |
| G9 | `src/bots/telegram.ts:5401` |
| G10 | `src/bots/telegram.ts:5424-5460` |
| G11 | `src/bots/telegram.ts:5486-5492` |
| G12 | `src/bots/telegram.ts:5540-5542` |
| G13 | `src/bots/telegram.ts:5524-5535` |
| G14 | `src/bots/telegram.ts:4200-4230`<br>`src/bots/telegram.ts:5619-5638` |
| G15 | `src/bots/telegram.ts:2731-2768`<br>`src/bots/cardRenderer.ts:292-355` |
| G16 | `src/bots/telegram.ts:4178-4187`<br>`src/bots/telegram.ts:4200-4230` |
| G17 | `src/core/autoClaim.ts:135-158`<br>`src/bots/telegram.ts:3935-3938` |
| G18 | `src/core/autoClaim.ts:146-156` |
| G19 | `src/bots/telegram.ts:3908-3922` |
| G20 | `src/core/autoClaim.ts:1085-1101` |
| G21 | `src/bots/cardRenderer.ts:321-355`<br>`src/bots/telegram.ts:4221-4228` |
| G22 | `src/bots/telegram.ts:1716-1742` |

**Baseline:** `HEAD d10f3004e153f106cdfb5b1de12d86162bae36a615e08128d755cf025364eb5d`.

---

## 12. Findings / discrepancies vs the prior inventory

1. **HOT threshold vs B1 mock.** The inventory's B1 sample used VOL $1.2K, 12 traders, 3 mirrors yet showed no `🔥`; `isHotMarket` (VOL≥$100, traders≥10, mirrors≥3, `src/bots/cardRenderer.ts:194-208`) makes that a hot card. This catalog keeps B1 non-hot and demonstrates `🔥` in B5.
2. **`formatUsdc` vs two-decimal copy.** The Co-Host panel/receipt/min-max copy uses `formatUsdc`, which drops `.00` (`$2`, `$10`, `$420`, `$5`). The inventory's `$X.XX` examples for these Co-Host surfaces were not source-accurate; seed-preflight copy uses `formatPoolUsdc` and *does* show `$2.00`/`$10.00` (A7).
3. **Ticket balance line.** `formatMinorUnits` drops trailing zeros, so the SOL balance renders `0.5 SOL`, not `0.50 SOL` (C1).
4. **SOL preset labels.** Under production caps with the mock $200/SOL rate, presets render `0.05 SOL` / `0.13 SOL`; dev caps would render `0.01 SOL` / `0.02 SOL` / `0.03 SOL` (slice 0..2).
5. **`/portfolio` in a group** replies `Open /portfolio in a private chat with me.` (not the `Open /portfolio in a private chat to claim winnings.` claim-rejection copy); both exist on different paths.

_Generated against 102 catalog IDs; registry has 102 states._
