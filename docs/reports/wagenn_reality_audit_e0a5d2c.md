# Wagenn Reality Audit — `e0a5d2c`

**Date:** 2026-12-07
**Repository:** `/home/xion/wagenn`
**HEAD audited:** `e0a5d2ce7eb5bab72eefede93f9f2269ec5adfbce0a2eeb65dc5eb590e03bd5a` (`main`, clean tree)
**Mode:** Read-only inspection. No source edits, no tests, no builds, no bots, no git writes, no Railway/RPC/live actions.

---

## Headline

**There is no current-HEAD feature with end-to-end Railway + Solana mainnet proof in the repository.**

- The Phase 1–3 live proofs were **mainnet but at earlier commits**, and they were **local-engine** runs, not Railway end-to-end runs.
- The current HEAD (`e0a5d2c`) changed the bot/card/create/deposit paths substantially after those proofs.
- The only actual Railway evidence provided is the **failed Co-Host tap**.
- The 998-test suite is offline/fake-seam. It cannot prove Solana compute limits, PDA rent, Postgres locking, real ATA state, or live Jupiter execution. It did not catch the live Co-Host failure because it does not model those conditions.

**Practical verdict:** Loop 1 (create) is close but not current-HEAD live-proven. Loop 2 (gather liquidity) is **broken live**. Loop 3 (wager/settle) has a live-proven engine but wired/unverified current bot flows. Loop 4 (Jupiter trade) has a live-verified read-only API client, but mutating `/predict` is unverified and fails for fresh 0-SOL custodial wallets.

---

## 1. End-to-End Feature Inventory

Status key:

- `[VERIFIED LIVE]` — actual mainnet/Railway evidence at some cited point. Where the current implementation changed substantially after the proof, the caveat says so.
- `[WIRED BUT UNVERIFIED LIVE]` — code connects end-to-end, but current HEAD has no real RPC/Postgres/Solana proof.
- `[BROKEN / RISK TRAP]` — broken wiring, silent catch, missing prerequisite, or observed live failure.

Platform aliases are grouped; every distinct user-facing capability is listed.

| Feature | Status | Reality / evidence |
|---|---|---|
| `/start`, `/help` | `[WIRED]` | UI only; no live proof. Discord has no `/start` equivalent/deep link. |
| `/wallet` generate/import | `[VERIFIED LIVE]` (pre-HEAD) | Phase 2 Stage B-1 live onboarding; current UI/core changed since. |
| `/wallet` export/delete/link | `[WIRED]` | No current live proof. |
| `/withdraw` | `[BROKEN / RISK TRAP]` | No command registration; `executeWithdrawal` is wired but has **zero call sites**. Users cannot withdraw custodial USDC/SOL. |
| `/cap` | `[WIRED]` | DB update; no current live proof. |
| `/create` legacy PRICE_PYTH | `[WIRED]` | Underlying authority `initializeMarket` was live-proven pre-HEAD; the current bot command and Phase 10/13 dispatcher are not current-HEAD live-proven. |
| `/create` natural PRICE_PYTH / SOCIAL | `[WIRED]` | Phase 10 code; explicitly not live. |
| `/create` pool seed | `[BROKEN / RISK TRAP]` | Uses the broken deposit path. Seed failure is caught at `authorityOps.ts:705-707` and not logged. |
| Card Co-Host / `/join cohost` | `[BROKEN / RISK TRAP]` | **The reported live failure.** Deposit transaction is under-constructed; the bot replaces the real exception with `"deposit failed"` and logs nothing. |
| `/join` mirror | `[VERIFIED LIVE]` (pre-HEAD) | Phase 2 Stage B-1 live card post/buttons; current join/card code changed. |
| `Co-hosts: N` / LP ledger | `[WIRED]` | Phase 14 fake-DB tests only; real `FOR UPDATE`/ledger SQL not exercised. |
| Card YES/NO + `/wager` | `[VERIFIED LIVE]` engine / `[WIRED]` UI | Real mainnet USDC/SOL wagers proven Phase 2/3; current ticket/card changed and is not re-proven. |
| `/portfolio` | `[WIRED]` | Read-only; current claim/LP buttons not live-proven. |
| Manual Claim | `[WIRED]` | On-chain `claimWinnings` proven Phase 1; Phase 9 bot claim explicitly offline/static only. |
| Auto trader claim | `[WIRED]` | Phase 9 explicitly no live claim run. |
| `/resolve` | `[WIRED]` | On-chain `resolveMarket` proven pre-HEAD; the slash command is not live-proven; errors silently swallowed. |
| Auto Pyth resolution | `[VERIFIED LIVE]` (pre-HEAD) | Phase 3 Stage B live auto-resolved a market; current Railway not proven. |
| Auto LP settlement | `[WIRED]` | Phase 13/14 explicitly no live seed/claim/withdraw. |
| LP-withdraw fail-safe | `[WIRED]` | DM-only; no live proof. |
| `/predict` browse/quote | `[WIRED]` bot / `[VERIFIED LIVE]` API | Jupiter GET/discovery was live-verified Phase 8; the bot command/menu fix is not current-HEAD live-proven. |
| `/predict` buy/sell/claim | `[BROKEN / RISK TRAP]` for fresh users | No live mutation proof. User is sole fee payer/signer; fresh custodial wallets have 0 SOL and fail simulation. Kalshi buys are blocked by Jupiter. |
| `/link` | `[WIRED]` | No current live proof. |
| Health/metrics, Helius WS, card broadcaster | `[VERIFIED LIVE]` (pre-HEAD) | Phase 2/3 live local-engine; no current Railway evidence. |
| Relayer low-balance alert / pending SOL recovery | `[WIRED]` | Code only. |

**Discord parity gaps:** no `/start` deep link; no `/withdraw`; `/join` drops the real deposit reason; `/create` exposes a single raw string option; current `/predict` has the same 0-SOL prerequisite as Telegram.

---

## 2. Exact Co-Host `depositLiquidity` Failure

### 2.1 Where the message comes from and why there are zero Railway logs

The observed user-facing string is synthesized in the **Telegram card Co-Host deposit flow**:

- Panel opener: `telegram.ts:2229-2312`.
- Preset tap: `handleCohostPresetCallback` `telegram.ts:2315-2334` → `executeCohostDeposit`.
- Custom amount: `handleCohostCustomPrompt` `2337-2371` → `handleCohostAmountText` `2504-2535` → `executeCohostDeposit`.
- **Exact catch:** `telegram.ts:2447-2458`:
  ```ts
  try {
    result = await deposit({ ... });
  } catch {
    result = { executed: false, reason: "deposit failed" };
  }
  ```
- **Exact message:** `telegram.ts:2460-2464`:
  ```ts
  if (!result.executed || !result.signature) {
    await params.respond(
      `Co-Host deposit was not executed${result.reason ? ` (${result.reason})` : ""}.`,
    );
  }
  ```
  → `"Co-Host deposit was not executed (deposit failed)."`

Discord has the same behavior at `discord.ts:3554-3570`; `/join cohost` catches at `2539-2541`. Telegram `/join cohost` uses a slightly different prefix at `5347-5349`.

**Why zero Railway lines:** every layer between the handler and the throw is silent:

- `createLiquidityDepositor` (`index.ts:460-545`) has **no catch** around `withUserWalletKeypair`/`executeDepositLiquidity`; it only catches the initial user lookup (`495`) and relayer load (`508`).
- `executeDepositLiquidity` (`pmamm.ts:742-860`) has **no try/catch** around `client.fetchMarket` (`777`), `buildDepositLiquidityInstruction` (`782`), or `sendGuarded` (`789`).
- `sendGuardedTransaction` throws on simulation failure (`manager.ts:2619-2631`) but does not log.
- The bot catch does not call `logger`/`console` (`telegram.ts:2456`).
- The only structured log in the deposit path is the **post-broadcast ledger failure** at `pmamm.ts:830-846`; it never runs for a pre-broadcast failure.

So zero logs is **expected by construction**, regardless of the actual error.

### 2.2 The deposit transaction is under-constructed

The bot sends a bare PREDICT instruction. It omits all three things the SDK’s high-level path normally provides:

1. **Compute budget.** Solana’s default is ~200k CU. The SDK high-level deposit uses `CU.HEAVY = 1,400,000` (`manager.ts:2052-2067`, `@pm-amm/sdk/dist/index.js:6277-6287`). Follow-up deposits have measured around ~0.9M CU. The Phase 1 live canary explicitly used 1.4M CU. A normal non-empty market can fail with `ComputationalBudgetExceeded`.
2. **User SOL for LpPosition PDA rent.** The Anchor program source declares:
   ```rust
   #[account(
       init_if_needed,
       payer = signer,
       space = LpPosition::LEN,
       seeds = [LpPosition::SEED, market.key().as_ref(), signer.key().as_ref()],
       bump,
   )]
   pub lp_position: Box<Account<'info, LpPosition>>,
   ```
   There is no separate payer account. The program pulls **~1,386,840 lamports** from the user’s wallet. `sendGuardedTransaction`’s `feePayer: relayer` only pays the transaction fee; it does **not** fund the PDA. Fresh custodial wallets have 0 SOL → simulation failure.
3. **USDC ATA creation.** The program requires `user_collateral`. The low-level bot builder only derives the ATA (`pmamm.ts:782-786`); it does not create it. The SDK high-level `send.depositLiquidity` prepends the ATA create. A user with an existing USDC ATA is fine; a fresh wallet can fail `AccountNotInitialized`.

**No LP token ATA exists.** `LpPosition` is a program-owned PDA (145 B), not an SPL token account. There is no LP mint/ATA to create. The user pays rent for the PDA; there is no separate LP token account to close.

### 2.3 Why the Phase 1 live proof did not catch it

The Phase 1 canary used **W1 (the funded relayer) as the signer** and explicitly set 1.4M CU (`scripts/e2e-mainnet-canary.ts:1321,1668,1918-1933`). That proves the instruction works with a funded signer and enough CU. It does **not** cover a real custodial user with 0 SOL and the bot’s default 200k CU.

### 2.4 Failure ranking

| Rank | Hypothesis | Support | Confidence |
|---:|---|---|---|
| 1 | Missing compute budget | Bot sends bare instruction; default 200k; SDK uses 1.4M; follow-up deposits ~0.9M | **STRONGLY_SUPPORTED** |
| 2 | User wallet 0 SOL; cannot pay LpPosition PDA rent | Program `payer = signer`; no separate payer; relayer fee payer does not cover rent; ~1.386M lamports | **STRONGLY_SUPPORTED** |
| 3 | KEK/decrypt mismatch | `resolveCustodyKek`/AES-GCM failures swallowed | PLAUSIBLE |
| 4 | Missing USDC ATA | Bot omits ATA create; user may lack ATA | PLAUSIBLE (low) |
| 5 | RPC / market expired / DB stale | Errors swallowed; card status can lag on-chain | PLAUSIBLE (low) |

**Exact cause between CU and rent cannot be proven without a redacted simulation log.** The decisive check is an authorized `$0` `simulateTransaction` on a seeded market with a fresh 0-SOL user and 1.4M CU, logging `unitsConsumed` and the program error:
- `ComputationalBudgetExceeded` / high `unitsConsumed` → **CU**.
- `insufficient lamports`/`AccountNotEnoughLamports` on LpPosition init → **rent**.
- `CUSTODY_UNAVAILABLE`/AES failure → KEK.
- `AccountNotInitialized` on `user_collateral` → ATA.
- `MarketExpired` → stale market.

### 2.5 Does Phase 14 ledger code cause the live failure?

**No.** The ledger logic (`pmamm.ts:601-735`) runs **after** a confirmed on-chain signature. It cannot produce the pre-broadcast `"deposit failed"` message. It also does not swallow the real deposit exception; the exception happens earlier.

Phase 14 does add two diagnostic/risk gaps:
- The loud `LIQUIDITY_LEDGER_WRITE_FAILED` log (`pmamm.ts:830-846`) logs market/user/amount/signature but **omits the underlying DB error** (`ledger.error`).
- If `persistLiquidityContribution` unexpectedly threw after on-chain success, there is no outer catch; the bot would falsely say `"deposit failed"` after a real deposit. The helper is designed not to throw, but the outer path is unguarded.
- It adds a `FOR UPDATE` row lock with no statement timeout; low-probability lock stall.

---

## 3. Silent-Failure Audit — Critical Trading Path

| Location | Swallowed error | User sees | Railway sees | Severity |
|---|---|---|---|---|
| `telegram.ts:2456-2458` | Co-Host deposit exception (CU/rent/RPC/KEK) | “deposit failed” | **nothing** | **HIGH** |
| `telegram.ts:5347-5349` | `/join cohost` deposit exception | “deposit failed; joined mirror” | **nothing** | **HIGH** |
| `telegram.ts:5463-5471` | `/resolve` exception | “Resolution failed” | **nothing** | **HIGH** |
| `telegram.ts:4438-4444` | `/create` exception | “Market creation unavailable” | **nothing** | **HIGH** |
| `discord.ts:3563-3565` | Co-Host deposit exception | “deposit failed” | **nothing** | **HIGH** |
| `discord.ts:2539-2541` | `/join cohost` exception | “not executed; joined mirror” | **nothing** | **HIGH** |
| `discord.ts:2770-2779` | `/resolve` exception | “Resolution failed” | **nothing** | **HIGH** |
| `discord.ts:1997-2005` | `/create` exception | “Market creation unavailable” | **nothing** | **HIGH** |
| `index.ts:488-497` | DB user lookup error | “No wallet linked” (wrong cause) | **nothing** | MEDIUM |
| `index.ts:505-514` | Relayer key load/decrypt | “Relayer unavailable” | **nothing** | MEDIUM |
| `telegram.ts:2205-2207` | USDC balance read error | `null` → preflight allows deposit | **nothing** | MEDIUM |
| `pmamm.ts:777-797` | No catch; deposit fetch/build/simulate throws | generic “deposit failed” | **nothing** | **HIGH** |
| `pmamm.ts:817-819` | LP share read failure | deposit proceeds with `sharesRaw=0` | **nothing** | MEDIUM |
| `pmamm.ts:830-846` | Ledger failure log omits DB error | ledger warning | no DB cause | MEDIUM |
| `authorityOps.ts:705-707` | Pool seed exception | returned message | **nothing** | **HIGH** |
| `authorityOps.ts:578-581` | Syndication upsert failure | market may lose broadcaster target | **nothing** | MEDIUM |

Low-value UI catches (ephemeral delete, card refresh, prediction portfolio fetch) also swallow, but they are not why the core loops are broken.

---

## 4. Minimal Finish Line — ≤3 Surgical Fixes, No New Features

### Loop status before fixes

| Loop | Verdict |
|---|---|
| 1. Create markets | Legacy create is close; current command/dispatcher not live-proven. Seed inherits the broken deposit path. |
| 2. Gather liquidity | **BROKEN live.** Co-Host and seed fail on the deposit transaction. Fix 1 is mandatory. |
| 3. Wager & settle | Wager engine was live-proven; auto-claim/auto-LP are wired but not live-proven. No identified code defect beyond live canary. |
| 4. Jupiter `/predict` | Read-only API verified live; buy/sell/claim require user SOL and are not live-proven. Fresh 0-SOL wallets fail. |

### Fix 1 — Make the deposit transaction valid (mandatory; Loop 2)

**File/function:** `src/core/pmamm.ts`, `executeDepositLiquidity` (`742-860`), `buildDepositLiquidityInstruction` (`443-448`).

**Minimal change:**
- Add `ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 })` plus a capped priority-fee instruction. Wrap priority-fee RPC in a fallback so a Helius hiccup does not create a new failure.
- Add an idempotent USDC ATA create if `user_collateral` is missing (`manager.ts:1617-1631`).
- Fund the LpPosition PDA rent. Because the program has `payer = signer`, the relayer must transfer ~1,386,840 lamports + small buffer to the user **in the same transaction** (atomic; rolls back on failure), or the product must require the user to hold SOL. If gasless Co-Host is the goal, relayer funding is the required fix; cap/alert the relayer cost.
- Send `[budget, ataCreate?, rentTransfer?, depositInstruction]` with the existing relayer fee payer, signers `[relayer, user]`, and the existing ≤1,232-byte guard.

**Acceptance:**
- A `$0` `simulateTransaction` on a seeded market with a fresh 0-SOL user and 1.4M CU succeeds; `unitsConsumed` is recorded.
- A real `$2` Co-Host from a 0-SOL user confirms; `fetchLpPosition` is non-null; one `lp_positions` row; `Co-hosts: N` increments; `markets.pool_usdc_e6` increases; Solscan signature.
- The same path makes `/create` seed succeed.

**This matches the SDK’s own high-level `send.depositLiquidity` behavior and the Phase 1 canary’s 1.4M CU/funded-signer conditions.**

### Fix 2 — Stop swallowing the real error (mandatory for any live diagnosis)

**Files/functions:**
- `src/core/pmamm.ts:777-797` — wrap fetch/build/send in try/catch; log a redacted `reason` and return a typed/redacted reason.
- `src/bots/telegram.ts:2456-2458`, `5347-5349`, `5463-5471`, `4438-4444`.
- `src/bots/discord.ts:3563-3565`, `2539-2541`, `2770-2779`, `1997-2005`.
- `src/index.ts:488-497`, `505-514` — distinguish DB error from “no wallet”; log.
- `src/bots/authorityOps.ts:705-707` — log seed failures.

Use one shared secret-free `redactError(error)` (reuse `safeErrorMessage` from `autoClaim.ts:583-591`) and `logger.error`. Do not log keys, raw payloads, API-key URLs, or full base58 blobs.

**Acceptance:** a forced 0-SOL deposit produces exactly one Railway error line with `insufficient lamports` or `ComputationalBudgetExceeded`; `/create`/`/resolve` failures log the real program/RPC error; user sees a stable reason, not only “deposit failed.”

### Fix 3 — Resolve `/predict`’s 0-SOL prerequisite (product decision)

The fourth loop requires the user’s DM wallet to pay Solana fees (`jupPredict.ts:1065-1098`). Fresh custodial wallets have 0 SOL. Two options:

- **Surgical:** add a clear SOL preflight in `handlePredictBuy`/position actions (Telegram `3358-3454`, Discord `1653-1760`) and document the user-funded SOL prerequisite. This does not make 0-SOL users tradeable, but it stops opaque simulation failures.
- **Architecture change:** relayer-sponsored Jupiter transactions. This is not a surgical fix; it requires rebuilding/re-signing the Jupiter transaction with a different fee payer and a new anti-drain design.

If the product promise is “trade global markets from a fresh custodial wallet,” the code is not finish-line ready without the sponsorship redesign.

**Separate trust gap, not one of the four loops:** `/withdraw` is absent and `executeWithdrawal` is dead. Users cannot withdraw custodial USDC/SOL. Fix before calling the product financially complete.

### Recommended proof sequence

1. Authorized `$0` `simulateTransaction` on a seeded market with a fresh 0-SOL user and 1.4M CU; log `unitsConsumed`/error.
2. One authorized `$2` live Co-Host; verify `lp_positions`, `Co-hosts: 1`, pool depth, Solscan.
3. One authorized resolution + auto trader claim + auto LP settlement; verify all payouts/receipts.
4. One authorized `$5` Jupiter `/predict` buy/sell/claim with a SOL-funded wallet; document the prerequisite or plan sponsorship.

---

## Bottom line

- **Loop 1** is close but not current-HEAD live-proven.
- **Loop 2** is genuinely broken live; the Co-Host message is a generic wrapper around a swallowed simulation failure. The transaction omits compute budget, the USDC ATA create, and the user-paid LpPosition rent. Two deterministic failure modes are present.
- **Loop 3** has a live-proven engine but current auto/manual bot flows are unverified; no identified settlement code defect.
- **Loop 4** is read-only live-proven, but mutating `/predict` is not live and fails for fresh 0-SOL custodial wallets.

**The code is not ready to freeze or document as a working four-loop product until Fix 1 and Fix 2 are done and one clean live canary is run.**

---

*Read-only audit. No source edits, tests, builds, bots, git operations, Railway changes, or live transactions were performed while producing this report.*
