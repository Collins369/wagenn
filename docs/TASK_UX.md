# Task Spec: Wagenn Telegram DM UX Cleanup (Batch 1)

**Target Orchestrator:** Flash-Orchestrator (`deepseek/deepseek-flash`)  
**Baseline:** Git `HEAD b657e3f` (clean worktree) — `1,060` passing / `0` failed across `45` test files  
**Status:** Ready for Execution  

---

## 1. Governance & Orchestrator Operating Mode

- Follow `AGENTS.md` and the **Rabbit Hole Protocol**.
- **Orchestrator boundary:** Coordinate, partition file ownership, and enforce exit gates ONLY. Do **not** edit source or test files directly.
- **Strict subagent delegation (non-overlapping ownership):**
  1. **`arch-worker`** — Audit every Telegram DM handler, shared message builder, callback route, and `parse_mode` configuration touched by the deliverables below. Confirm zero overlap with the 9 protected files and output a concise file-level edit plan.
  2. **`build-worker`** — Sole owner of source edits in Telegram bot/UI files (`src/bots/...`) strictly following the approved edit plan.
  3. **`test-worker`** — Independent verification: update affected Telegram UI test assertions, add regression coverage for every deliverable, run the full `bun test` suite, verify protected-file gates, and grep for stale legacy copy.
- Maintain honest subagent/skill invocation telemetry.
- Persist execution artifacts: update `docs/TASK.md` and write a concise completion report to `docs/reports/ux-batch-1-tg-dm.md`.

---

## 2. Hard Guardrails & Scope Boundaries

- **Protected-files double-gate (CRITICAL):** Do **NOT** modify any of the 9 files protected by SHA-256 + clean `git diff HEAD` checks in `tests/jupPredict.bots.test.ts`. `UNCOMMITTED_AUTHORIZED` **must remain empty**.
- **Safety boundaries:** `$0` mainnet spend, zero DB/Drizzle schema changes, zero changes to relayer, pm-AMM, or Jupiter `/predict` execution logic.
- **Out of scope for Batch 1:**
  - Do **NOT** touch Discord handlers or Discord embeds/cards.
  - Do **NOT** touch group market cards.
  - Do **NOT** modify `/predict` gas preflight logic or the `0.005` vs `0.01 SOL` message drift in this pass.
- **No auto-deploy:** Do **NOT** run `git commit` or `git push` to `main` (which triggers Railway auto-deployment). Stop after full verification and report the diff for user sign-off.

---

## 3. Shared-Builder & Formatting Rules

1. **Single source of truth:** Every entry point and cross-link must call the exact same updated message builders so legacy copy cannot leak through any route:
   - Slash commands: `/start`, `/wallet`, `/portfolio`, `/cap`, `/export`, `/delete`
   - Persistent reply keyboard buttons: `Wallet`, `Portfolio`, `Cap`, `Export Key`, `Delete`
   - Inline cross-link callbacks: e.g., `Export First` on the Delete confirmation card must invoke the updated Export Key flow (Deliverable 4.6).
2. **Telegram `parse_mode` safety:**
   - Render all Telegram quote blocks using native Telegram quote formatting matching the active `parse_mode` (e.g., `<blockquote>...</blockquote>` for `HTML`).
   - Escape literal angle brackets such as `<USD>` (`&lt;USD&gt;` in `HTML`) so Telegram does not strip or reject the message.

---

## 4. Deliverables (Exact Telegram DM Copy & Controls)

### 4.1 New-User `/start` (No Wallet Yet)
Replace the existing `No wallet yet. Create a new wallet or import an existing key.` prompt and plain beta text with:

```text
Welcome to wagenn, home for social prediction markets.

To continue, create a wallet, or import an existing wallet.

<blockquote>Wagenn is in beta. Micro stakes ($10 - $100) are recommended</blockquote>
```

- Keep the existing Generate / Import keyboard buttons unchanged.

---

### 4.2 Wallet Ready Card (Post-Generate & Post-Import)
Replace the post-creation confirmation message and **remove the duplicate beta disclaimer**:

```text
✅ Your wallet is ready.
Export your keys anytime to manage your assets in your Solflare or crypto wallet
```

---

### 4.3 Wallet Address Card (Post-Create & `Wallet` Button / `/wallet`)
Replace `🏦 Wallet Card` and the truncated address (`DZYwZ6...x75d`) with the **full untruncated** Solana public key:

```text
Wallet address
<code>{FULL_WALLET_ADDRESS}</code>

<blockquote>Link your discord with /link for a cross-platform experience</blockquote>
```

- **Inline `copy_text` button:** Change label from `📋 Copy Address` to **`Copy Address`** (strip the clipboard emoji so only Telegram's native copy icon SVG renders).

---

### 4.4 `Portfolio` Button & `/portfolio`
Replace the single-line `💼 Assets: $0.00 USDC · 0 SOL (~$0.00 total)` layout with:

```text
Assets
SOL: {solBalance}SOL
USDC: {usdcBalance}USDC

Positions
Open: {openCount}
Closed: {closedCount}
Prediction: {predictionCount}
```

- Remove `$` currency prefixes and `(~$... total)` parentheticals from the `Assets` section.
- Use clean numeric formatting matching the existing balance helpers (e.g., `8.5SOL`, `125USDC`, `0SOL`, `0USDC`).
- If the existing formatter renders itemized position lines when counts are `> 0`, preserve those detail rows cleanly under their corresponding section without altering the compact layout when counts are `0`.

---

### 4.5 `Cap` Button & `/cap` (No Argument)
Replace `Send /cap <usd> (for example /cap 25).` with:

```text
Set your position limit with /cap

Send /cap <USD> to effect it
Example: /cap 25
```

- Escape `<USD>` cleanly for the active `parse_mode` (`&lt;USD&gt;` under `HTML`).

---

### 4.6 `Export Key` Button, `/export`, & Cross-Links (`Export First`)

**a) Warning card** — replace `⚠️ Export Warning...` with:

```text
⚠️ Caution
Anyone with your keys can control your assets.

<blockquote>The key is shown once and auto-deleted after 30 seconds. Export your keys in private.</blockquote>
```

**b) Follow-up spoiler key message:**
- Keep the spoiler private key and message body (`Auto-deletes in 30 seconds. Never share this key.`) **completely unchanged**.
- Update only the two inline buttons underneath:
  1. Copy button (`copy_text`): change `📋 Copy Private` → **`Copy Key`** (remove clipboard emoji; native Telegram copy icon SVG only).
  2. Delete/close button: change `🗑️ Delete Now` → **`Dismiss`** (remove trashbin emoji; keep existing delete-message callback).

---

### 4.7 `Delete` Button & `/delete`
Replace `🗑️ Delete Wallet` and **remove the `Live balance:` line**:

```text
Are you sure you want to delete?
Export your keys first before deleting.

<blockquote>If you delete your wallet without exporting your keys, your assets become inaccessible</blockquote>
```

- Keep the existing inline action buttons (`Export First`, `Confirm Delete`, `Cancel`).
- Verify `Export First` triggers the updated Export Key flow from **4.6**.

---

## 5. Verification & Exit Gate

1. **Stale-string audit:** Search Telegram bot source files to confirm none of the replaced strings remain:
   - `No wallet yet`
   - `🏦 Wallet Card`
   - `📋 Copy Address`
   - `📋 Copy Private`
   - `🗑️ Delete Now`
   - `⚠️ Export Warning`
   - `Live balance:`
2. **Test suite updates (`test-worker`):**
   - Update existing Telegram UI tests asserting on legacy strings.
   - Add or verify assertions covering:
     - Full untruncated wallet address on the Wallet Address card
     - Emoji-free `Copy Address`, `Copy Key`, and `Dismiss` button labels
     - Telegram `<blockquote>` formatting on `/start`, Wallet Address, Export Caution, and Delete confirmation cards
     - Properly escaped `<USD>` in the `/cap` prompt
     - Cross-link parity (`Export First` → updated Export Caution + `Copy Key` / `Dismiss` flow)
3. **Full test pass:** Run `bun test` and confirm **0 failures** (`>= 1,060` passing), including `tests/jupPredict.bots.test.ts` SHA-256 + clean `git diff HEAD` protected-file checks.
4. **Persisted artifacts:**
   - Update `docs/TASK.md`
   - Write completion report to `docs/reports/ux-batch-1-tg-dm.md`
5. **Final report to user:** Return exact modified file list, `git diff --stat`, final test counts, protected-file gate status, and wait for explicit commit/push approval.
