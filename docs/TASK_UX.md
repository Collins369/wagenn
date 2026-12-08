# Task Spec: Wagenn Telegram Social & Pyth UX Cleanup (Batch 2)

**Target Orchestrator:** Flash-Orchestrator (`deepseek/deepseek-flash`)  
**Reference Catalog:** `docs/reports/ux-catalog-social-pyth.md` (use exact `file:line` mappings from this catalog)  
**Baseline:** Clean `HEAD` post-Batch 1 (`1,066` passing / `0` failed across `45` test files)  
**Status:** Ready for Execution  

---

## 1. Governance & Orchestrator Operating Mode

- Follow `AGENTS.md` and the **Rabbit Hole Protocol**.
- **Orchestrator boundary:** Coordinate, partition file ownership, and enforce exit gates ONLY. Do **not** edit source or test files directly.
- **Strict subagent delegation (non-overlapping ownership):**
  1. **`arch-worker`** — Using `docs/reports/ux-catalog-social-pyth.md`, locate every handler, shared formatter, inline keyboard builder, callback handler, and `parse_mode` setting for the 11 cataloged states below (`A11`, `A16`, `C1`, `C2`, `C3`, `C11`, `D4`, `F10`, `G11`, `G15`, `G21`). Confirm zero overlap with the 9 protected files, verify Discord / Batch 1 DM Portfolio formatting remains untouched, and design the exact wiring for `F10` so **zero button functionality is lost**. Output a concise file-level edit plan.
  2. **`build-worker`** — Sole owner of source edits in Telegram bot/UI files (`src/bots/...`) strictly following the approved edit plan.
  3. **`test-worker`** — Independent verification: update affected Telegram UI tests, add exact-copy and button-functionality regression coverage for all 11 states, run typecheck + full `bun test` suite, verify protected-file gates, and run a stale-string audit.
- Maintain honest subagent/skill telemetry.
- Persist execution artifacts: update `docs/TASK.md`, append a durable task record to `docs/wagenn_build_memory.md`, and write a completion report to `docs/reports/ux-batch-2-social-pyth.md`.

---

## 2. Hard Guardrails & Scope Boundaries

- **Protected-files double-gate (CRITICAL):** Do **NOT** modify any of the 9 files protected by SHA-256 + clean `git diff HEAD` checks in `tests/jupPredict.bots.test.ts`. `UNCOMMITTED_AUTHORIZED` **must remain empty**.
- **ZERO BUTTON FUNCTIONALITY LOSS (CRITICAL):**
  - Never delete, strip, or break any button's underlying action (`copy_text`, `callback_data`, or callback handler) when relabeling or tidying buttons.
  - Every existing interactive control (`C1`/`C2` stake presets, asset toggle, `Custom`, `Cancel`; `C3` `Copy command` `copy_text`, `← Back`, `Cancel`; `G15` `Cancel`; `F10` Cash Out + both USDC and SOL Claim execution capabilities) MUST remain 100% reachable and functional.
  - Orchestrator diff review must explicitly verify that no button or callback handler was accidentally dropped during relabeling.
- **Safety boundaries:** `$0` mainnet spend, zero DB/Drizzle schema changes, zero changes to relayer, pm-AMM, Pyth oracle resolution logic, or Jupiter `/predict` execution paths.
- **Telegram-only scope:** Do **NOT** alter Discord handlers, Discord embeds/cards, `src/bots/discord.ts`, or shared Discord portfolio strings. If `G15` / `G21` currently call a shared formatter used by Discord, route Telegram through a Telegram-only formatter (mirroring the Batch 1 pattern) so Discord output remains byte-identical.
- **Preserve Batch 1 DM UX:** Do **NOT** regress any Batch 1 Telegram DM flows (including the DM `Portfolio` view with `Positions` + `Prediction:` count).
- **No auto-deploy:** Do **NOT** run `git commit` or `git push` to `main`. Stop after full verification and report the diff for user sign-off.

---

## 3. Shared-Builder & Formatting Rules

1. **Single source of truth:** Every Telegram entry point and callback route invoking any of the 11 states below must render the updated copy/buttons consistently.
2. **Telegram `parse_mode` safety:**
   - Ensure every message containing `<blockquote>...</blockquote>` is sent with `parse_mode: "HTML"`.
   - HTML-escape all dynamic interpolations (`question`, `code`, `admin`, `reason`, `amount`, etc.) and literal angle brackets (e.g. `<amount>` → `&lt;amount&gt;`).

---

## 4. Deliverables (Exact Catalog State Updates)

### 4.1 `A11` — `SUCCESS: SOCIAL market created`
Replace `✅ SOCIAL market created: {code} — "{question}" · resolves {resolvesAt} · admin {admin}.` with:

```text
✅ SOCIAL market created
<blockquote>{code} — "{question}"</blockquote>

Resolves {resolvesAt}
Admin {admin}
```

- Remove the colon after `created`, the `·` separators, and the trailing period.
- Send with `parse_mode: "HTML"` and properly escape dynamic fields.

---

### 4.2 `A16` — `/start setup_<code>` Deep-Link Helper
Replace `Market {code}: place a wager with /wager {code} yes <amount>, or /join {code} to post the card.` with:

```text
Market {code}
Place a wager with /wager {code} yes <amount>,
or /join {code} to post the card.
```

- Drop the colon after `{code}`, capitalize `Place`, and break onto a new line after the comma.
- Escape `<amount>` properly if rendered under `parse_mode: "HTML"`.

---

### 4.3 `C1` & `C2` — Stake Ticket Ephemeral (`USDC` & `SOL`)
Replace the compact single-line `Side: ... · Asset: ...` and `Balance: ... · ...` layout on both USDC (`C1`) and SOL (`C2`) stake tickets (including in-place asset toggles) with:

```text
🎟 Stake ticket
<blockquote>{question}</blockquote>

Side: {side}
Asset: {asset}
Balance: {usdcBalance} USDC  ||  {solBalance} SOL

Pick an amount:
```

- Note the double-space pipe separator: `{usdcBalance} USDC  ||  {solBalance} SOL`.
- Send with `parse_mode: "HTML"` and HTML-escape `{question}`.
- Keep ALL existing inline buttons and their callbacks (`$10` / `$25` / SOL presets, `⇄ Switch to SOL` / `⇄ Switch to USDC`, `✏️ Custom`, `❌ Cancel`) completely intact.

---

### 4.4 `C3` — Custom Wager Screen
- Keep the message body and `← Back` / `❌ Cancel` buttons and callbacks unchanged.
- Update the inline `copy_text` button label from `📋 Copy command` to **`Copy command`** (remove the clipboard emoji so only Telegram's native copy SVG renders).
- **Preserve functionality:** Keep the exact `copy_text` payload (`/wager ...`) attached to the button.

---

### 4.5 `C11` — Confirm Tap → Execution Receipt (DM)
Replace the truncated signature (`Wager submitted: 5MASi45u...`) with the **full untruncated transaction signature**:

```text
Wager submitted: {FULL_TX_SIGNATURE}
```

---

### 4.6 `D4` — Insufficient USDC / SOL
Replace `Insufficient USDC: you have $5, need $10.` (and mirror the exact same structure for the SOL variant if generated by the same helper) with:

```text
Insufficient USDC
You have {haveAmount}, for this action you need {needAmount}.
```

Example rendered output:
```text
Insufficient USDC
You have $5, for this action you need $10.
```

*(For SOL insufficiency, follow the exact same 2-line format: `Insufficient SOL
You have {haveAmount}, for this action you need {needAmount}.`)*

---

### 4.7 `F10` — Unresolved-Position / Portfolio Action Buttons (Preserve 100% Functionality)
Currently the portfolio action row renders 3 cramped, truncated buttons (`💸 Cash Out ...`, `🏆 Claim USDC ...`, `🏆 Claim SOL ...`).

Update the portfolio card row so there are **only two clean buttons** — **`Cash Out`** and **`Claim`** (no duplicate Claim buttons on the portfolio row):
- Row buttons on the portfolio card: `[ Cash Out ]` `[ Claim ]`
- **STRICT FUNCTIONALITY PRESERVATION RULE:**
  1. **`Cash Out`** MUST stay wired to the exact existing cash-out callback for that position/market (do NOT remove or weaken its handler).
  2. **`Claim`** MUST preserve **both USDC and SOL claim functionality** — do NOT delete SOL claim support or disable either claim callback:
     - When the user taps **`Claim`**, open a clean follow-up asset-picker step (e.g., `Choose claim asset` with `[ USDC ]` and `[ SOL ]` buttons wired directly to the existing USDC and SOL claim callbacks, plus `[ ← Cancel ]` / `[ ← Back ]`).
     - Keep both existing USDC and SOL claim callback handlers registered and 100% intact.
     - Ensure any new intermediate callback data stays strictly `<= 64` bytes and follows existing callback auth/ownership validation.
  3. Verify no protected test file asserts on the removed second Claim button on the initial row; if any conflict with a protected file is discovered, stop and escalate before editing.

---

### 4.8 `G11` — `/join cohost deposit not executed → mirror`
Replace `Co-Host liquidity deposit was not executed ({reason}). Joined as a mirror instead; use /join {code} for a mirror card.` with:

```text
<blockquote>Co-Host liquidity deposit was not executed ({reason}).</blockquote>

Joined as a mirror instead.
Use /join {code} for a mirror card.
```

- Send with `parse_mode: "HTML"` and HTML-escape `{reason}` and `{code}`.

---

### 4.9 `G15` — Group Ephemeral `📊 Portfolio` (With Positions)
Replace the legacy `💼 Assets: $12.34 USDC · 0.5 SOL (~$87.34 total)` + `Open (2):` / `Closed (1):` layout with:

```text
Assets
SOL: {solBalance}SOL
USDC: {usdcBalance}USDC

Positions
Open: {openCount}
• {openRow1}
• {openRow2}
Closed: {closedCount}
• {closedRow1}
```

Example rendered output:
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
```

- Keep the existing `❌ Cancel` inline button and its dismiss callback intact.
- Keep Discord / shared non-Telegram portfolio output byte-identical.

---

### 4.10 `G21` — Group / Telegram Portfolio Empty State (0 Open, 0 Closed)
Replace the legacy `💼 Assets: $12.34 USDC · 0.5 SOL
Open (0): None
Closed (0): None` empty state with:

```text
Assets
SOL: {solBalance}SOL
USDC: {usdcBalance}USDC

Open: 0
Closed: 0
```

- **Important distinction:** Preserve Batch 1's DM `Portfolio` layout (which includes `Positions` and `Prediction: {count}`) untouched; apply `G21` specifically to the group ephemeral / empty-state Telegram portfolio path cataloged as `G21` in `docs/reports/ux-catalog-social-pyth.md`.
- Keep Discord / shared non-Telegram portfolio output byte-identical.

---

## 5. Verification & Exit Gate

1. **Stale-string audit:** Grep Telegram bot source files to confirm none of the retired strings remain:
   - `✅ SOCIAL market created:`
   - `📋 Copy command`
   - `Insufficient USDC: you have`
   - Legacy `💼 Assets:` on Telegram group ephemeral portfolio (`G15`/`G21`)
2. **Button functionality audit (`test-worker` + orchestrator diff review):**
   - Verify `C3` still attaches the exact `copy_text` `/wager ...` command payload on `Copy command` (and keeps `← Back` + `❌ Cancel`).
   - Verify `C1`/`C2` retain all preset, asset-toggle, `Custom`, and `Cancel` buttons + callbacks.
   - Verify `F10` shows only `[ Cash Out ]` and `[ Claim ]` on the portfolio card, AND verify end-to-end callback tests confirming:
     - Tapping `Cash Out` triggers the existing cash-out flow.
     - Tapping `Claim` opens the USDC / SOL payout picker, and selecting either option executes the existing USDC or SOL claim callback without losing either rail.
   - Verify `G15` retains the `❌ Cancel` button + callback.
3. **Test suite updates (`test-worker`):**
   - Update affected Telegram UI test assertions.
   - Add exact-copy and button-functionality regression tests covering all 11 states (`A11`, `A16`, `C1`, `C2`, `C3`, `C11`, `D4`, `F10`, `G11`, `G15`, `G21`).
4. **Full suite & gates:**
   - Typecheck exits `0`.
   - `bun test` passes with **0 failures** (`>= 1,066` passing).
   - `tests/jupPredict.bots.test.ts` protected-file SHA-256 + clean `git diff HEAD` checks pass with `UNCOMMITTED_AUTHORIZED` empty.
   - Zero diff on `src/bots/discord.ts` and Discord test files.
5. **Persisted artifacts:**
   - Update `docs/TASK.md`
   - Append record to `docs/wagenn_build_memory.md`
   - Write report to `docs/reports/ux-batch-2-social-pyth.md`
6. **Final report to user:** Return modified file list, `git diff --stat`, button-functionality verification summary, test counts, protected-file gate status, and wait for explicit commit/push authorization.
