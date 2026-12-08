# UX Batch 2 — Telegram Social & Pyth UX Cleanup — Completion Report

**Project:** `/home/xion/wagenn`
**Date:** 2026-12-08
**Spec:** `docs/TASK_UX.md` (Batch 2, §4.1–§4.10)
**Catalog:** `docs/reports/ux-catalog-social-pyth.md`
**Baseline:** `HEAD d10f300`; `bun run typecheck` exit 0; full suite **1,066 pass / 0 fail / 6,016 expect / 45 files**
**Final tree:** `src/bots/telegram.ts` (+168/−38), `src/index.ts` (+2/−1), `tests/phase2.telegram.test.ts` (+807/−4)
**Overall status:** **`PASS`** — bounded to offline/static/unit/component/fake-seam evidence. Live Telegram Bot API rendering/tap-through was **not** exercised (no live authorization).

---

## 1. Scope & Gate Status

| Gate | Requirement | Result |
|---|---|---|
| Deliverables §4.1–§4.10 | Exact copy/controls for `A11`, `A16`, `C1`, `C2`, `C3`, `C11`, `D4`, `F10`, `G11`, `G15`, `G21` | **PASS** |
| Zero button functionality loss | Every existing `copy_text` / callback / handler preserved; F10 Claim keeps both USDC and SOL rails | **PASS** |
| Protected-files double gate | 9 SHA-256 pins + clean `git diff HEAD`; `UNCOMMITTED_AUTHORIZED` empty | **PASS** |
| Telegram-only scope | Discord handlers/cards/embeds and shared portfolio formatter untouched | **PASS** (zero diff; Discord/card suites green) |
| Batch 1 DM UX | DM `Positions` + `Prediction:` layout preserved | **PASS** |
| Full suite | 0 failures, ≥1,066 passing | **PASS** — **1,091 pass / 0 fail / 6,135 expect / 45 files** |
| Typecheck | `bun run typecheck` exit 0 | **PASS** |
| Safety boundaries | `$0` mainnet spend; no DB/schema/relayer/pm-AMM/Pyth/Jupiter `/predict` execution changes; no commit/push/deploy | **PASS** |
| Live Telegram rendering | Real Bot API render/tap-through | **NOT VERIFIED** (no live authorization; fake grammY API only) |

---

## 2. Delivered State Changes

| State | Delivered behavior |
|---|---|
| **A11** | Both Telegram SOCIAL-create paths now render `✅ SOCIAL market created` / `<blockquote>{code} — "{question}"</blockquote>` / blank line / `Resolves {YYYY-MM-DD HH:MM} UTC` / `Admin @{handle}` with `parse_mode: "HTML"`. `question`, `code`, `handle`, and the optional seed hint are HTML-escaped. A10/A12 text remains unchanged. |
| **A16** | `/start setup_<code>` now renders `Market {code}` / `Place a wager with /wager {code} yes <amount>,` / `or /join {code} to post the card.` in plain text. |
| **C1/C2** | Stake ticket now renders `🎟 Stake ticket` / `<blockquote>{question}</blockquote>` / blank / `Side:` / `Asset:` / `Balance: {usdc} USDC  ||  {sol} SOL` / blank / `Pick an amount:` under HTML. C4 in-place toggle and C5 Back use the same builder. |
| **C3** | `📋 Copy command` → `Copy command`; exact `/wager ...` `copy_text` payload and `← Back` / `❌ Cancel` callbacks preserved. |
| **C11** | Telegram DM receipt is now `Wager submitted: {full untruncated signature}` when the executor returns a signature; fallback behavior otherwise. Discord's shared `message` string is unchanged. |
| **D4** | Co-Host USDC guard is now `Insufficient USDC` / `You have $5, for this action you need $10.` (plain). Executor/Discord insufficiency strings untouched. |
| **F10** | Unresolved portfolio rows now render exactly `[ Cash Out ]` `[ Claim ]`. Cash Out keeps the existing `p:<CODE>:CASHOUT` callback/toast. Claim (`p:<CODE>:CLAIM`) opens a separate DM picker `Choose claim asset for <CODE>` with `[ USDC ]` → `c:<CODE>:USDC`, `[ SOL ]` → `c:<CODE>:SOL`, `[ ← Cancel ]` → `x:claimcancel:<CODE>`. The picker deletes itself on cancel and never rewrites the portfolio keyboard. |
| **G11** | `/join` Co-Host deposit-not-executed reply is now `<blockquote>Co-Host liquidity deposit was not executed ({reason}).</blockquote>` / blank / `Joined as a mirror instead.` / `Use /join {code} for a mirror card.` under HTML, with `reason`/`code` escaped. |
| **G15** | Telegram group ephemeral portfolio now renders `Assets` / `SOL:` / `USDC:` / blank / `Positions` / `Open: N` / bullet rows / `Closed: M` / bullet rows. `❌ Cancel` + `x:ed:<nonce>` preserved. Discord/shared `formatPortfolioText` untouched. |
| **G21** | Telegram group ephemeral empty state now renders `Assets` / `SOL:` / `USDC:` / blank / `Open: 0` / `Closed: 0` (no `Positions` header, no legacy `💼 Assets:`). Batch 1 DM empty view (`Positions` + `Prediction:`) preserved. |

---

## 3. Button / Callback Preservation Inventory

| Surface | Control | Callback / payload | Status |
|---|---|---|---|
| C1/C2 | `$1`, `$2` (USDC) / `0.01 SOL`, `0.02 SOL` | `b:<CODE>:<y\|n><u\|s><base36>` | Unchanged |
| C1/C2 | `⇄ Switch to SOL/USDC` | `x:tktasset:<CODE>:<y\|n>` | Unchanged |
| C1/C2 | `✏️ Custom` | `x:tkt:<CODE>:<y\|n>` | Unchanged |
| C1/C2 | `❌ Cancel` | `x:tktcancel:<CODE>:<y\|n>` | Unchanged |
| C3 | `Copy command` | `copy_text: { text: "/wager WGN-AB12 yes 1" }` | Label only; payload unchanged |
| C3 | `← Back` / `❌ Cancel` | `x:tktback:…` / `x:tktcancel:…` | Unchanged |
| F10 | `Cash Out` | `p:<CODE>:CASHOUT` → existing "coming soon" toast | Unchanged action |
| F10 | `Claim` | `p:<CODE>:CLAIM` → picker | New intermediate only |
| F10 picker | `USDC` / `SOL` | `c:<CODE>:USDC` / `c:<CODE>:SOL` → existing claim handler | **Both rails preserved** |
| F10 picker | `← Cancel` | `x:claimcancel:<CODE>` → deletes picker | New, no claim |
| F1 (resolved) | `🏆 Claim <CODE>` | `c:<CODE>:USDC` | Unchanged |
| G16 (LP) | `💧 Withdraw LP <CODE>` | `c:<CODE>:LP` | Unchanged |
| G15 | `❌ Cancel` | `x:ed:<nonce>` | Unchanged |

`handleClaimCallback` is byte-identical to `HEAD`; its DM-only, server-derived-user USDC/SOL/LP dispatch is intact. All new callback data is **≤64 UTF-8 bytes** (`p:<CODE>:CASHOUT` 18, `p:<CODE>:CLAIM` 16, `c:<CODE>:USDC` 15, `c:<CODE>:SOL` 14, `x:claimcancel:<CODE>` 22 for `WGN-AB12`; worst-case short code remains below 64).

---

## 4. Exact Files Changed

| File | Change |
|---|---|
| `src/bots/telegram.ts` | **Only primary source file** (+168/−38): all 11 states, F10 picker/cancel handlers, Telegram-only group formatter, C11 receipt. |
| `src/index.ts` | **+2/−1**: C11 Discord-safe `signature?: string \| null` return field; existing `message` string unchanged. |
| `tests/phase2.telegram.test.ts` | **+807/−4**: 25 new regressions mapped to all 11 states; 4 legacy assertions updated to the approved exact copy/layout (one strengthened to full-string). |
| `docs/TASK.md` | §13 Batch 2 record. |
| `docs/wagenn_build_memory.md` | Appended cumulative memory entry. |
| `docs/reports/ux-batch-2-social-pyth.md` | This report. |
| `docs/reports/phase_21_report.md` | Canonical phase gate report. |

**Untouched by design:** all 9 protected files; `src/bots/discord.ts`; `src/bots/cardRenderer.ts`; `src/bots/predictUi.ts`; Discord test files; `package.json`; `bun.lock`; `tsconfig.json`; `drizzle/**`; `.env`. Pre-existing user changes (`docs/TASK_UX.md`, earlier memory entry, untracked Phase 20 artifacts) were not modified.

---

## 5. Exact Validation & Actual Outcomes

| Command | Observed output |
|---|---|
| `bun run typecheck` | `$ tsc --noEmit`; **exit 0** |
| `bun test` (orchestrator final rerun) | **1,091 pass / 0 fail / 6,135 expect / 45 files** (baseline +25 tests / +119 expects) |
| `bun test tests/phase2.telegram.test.ts` | **121 pass / 0 fail / 589 expect** |
| `bun test -t "UX Batch 2"` | **25 pass / 0 fail / 119 expect** |
| `bun test tests/jupPredict.bots.test.ts -t "prohibited files"` | **2 pass / 0 fail / 4 expect**; 9 SHA-256 pins match, clean diff-vs-HEAD, `UNCOMMITTED_AUTHORIZED` empty |
| `sha256sum` on 9 protected files | All match the pinned hashes |
| `git diff --name-only HEAD -- <9 protected files>` | Empty |
| `git diff --name-only HEAD -- src/bots/discord.ts src/bots/cardRenderer.ts src/bots/predictUi.ts tests/phase3.discord.test.ts tests/phase2.card.test.ts` | Empty |
| `bun test tests/phase3.discord.test.ts tests/phase2.card.test.ts` | **103 pass / 0 fail** |
| Stale audit (`src/bots/telegram.ts`) | `✅ SOCIAL market created:` 0; `📋 Copy command` 0; `Insufficient USDC: you have` 0; `💼 Assets:` 0; `place a wager with /wager` 0; `🎟 <b>Stake ticket</b>` 0; `Side: <b>` 0; `Claim USDC` 0; `Claim SOL` 0; `slice(0, 8)` 0 |
| `git diff --check -- src tests` | **exit 0** |
| Skip/todo audit | None introduced |
| `git status --short` | Only authorized source/test/doc changes + pre-existing untracked artifacts; no commit/push |

**Caveat:** repo-wide `git diff --check` reports trailing whitespace in the user-owned `docs/TASK_UX.md` spec lines 4–5. Those spaces are part of the pre-existing Batch-2 spec worktree change (Markdown hard breaks), not this batch's source/tests. The spec was not rewritten to silence the check. Source/test diff check is clean.

---

## 6. Grounded Findings / Decisions / Closed Defects

| ID | Finding | Disposition |
|---|---|---|
| **F-UX2-1** | First build pass dropped `UTC` from A11 `Resolves` | **CLOSED** — caught in orchestrator diff review; both A11 branches restored to `Resolves … UTC`; existing timestamp assertion remains valid |
| **F-UX2-2** | Legacy A11 assertion expected lowercase `admin @alice` | **CLOSED** — updated to spec's `Admin @alice` |
| **F-UX2-3** | Group-portfolio tests keyed on legacy `💼 Assets:` | **CLOSED** — updated to exact new layouts; empty-state assertion strengthened to full-string |
| **F-UX2-4** | In-place keyboard rewrite would destroy sibling F1/G16 rows for multi-position portfolios | **CLOSED** — separate picker message; two-unresolved-market regression added |
| **F-UX2-5** | C11 shared executor could silently change Discord's receipt | **CLOSED** — additive `signature` field; shared `message` unchanged; Discord/card suites green |
| **F-UX2-6** | Repo-wide `git diff --check` non-zero from user-owned `docs/TASK_UX.md` trailing spaces | **DEFERRED (user-owned baseline)** — source/test diff check clean; spec not rewritten |
| **F-UX2-7** | Cash Out has a pre-existing `answerQuiet` → `showAlert` double-answer ordering | **CLOSED as no-regression** — exact HEAD behavior preserved; not widened by this batch |
| **F-UX2-8** | Live Telegram rendering/tap-through | **BLOCKED / UNVERIFIED** — no live authorization |

No unresolved Critical/High/Medium in-scope source defect remains.

---

## 7. Operational Status & Next Action

- **Commit/push executed after explicit user authorization.** Commit `92948d1` was rebased over remote README-only commit `2854224` and pushed to `origin/main`; post-rebase typecheck, full suite, and protected gate were re-verified. The push triggers Railway auto-deploy; deployment status is **NOT OBSERVED**.
- **Live Telegram evidence is absent.** The fake grammY harness proves handler/copy/callback behavior but not real Bot API rendering, ephemeral delivery, or tap-through.
- **Smallest next action:** after the Railway deploy completes, run an authorized private-DM live tap-through if desired; no in-scope code work remains.
- **Durable memory:** `docs/wagenn_build_memory.md` updated; **Phase 21 / Batch 2 status: `PASS` (bounded)**.
