# Phase 20 Report — TASK_UX Social & Pyth Telegram UX Audit & Preview Kit

**Date:** 2026-12-08
**Task spec:** `docs/TASK_UX.md` (Batch-2 preparation audit)
**Baseline:** `HEAD d10f3004e153f106cdfb5b1de12d86162bae36a615e08128d755cf025364eb5d`
**Gate label:** Phase 20 = next sequential audit gate after Phase 19; no production code phase was opened.

---

## 1. Scope & Gate Status

- **Authorized scope:** Read-only audit of every Telegram user-facing Social pm-AMM / Pyth oracle prediction-market state; produce (1) an offline Markdown UX catalog and (2) a standalone Bun Telegram preview/validator script. `$0` mainnet spend; zero edits to `src/`, `tests/`, or the 9 protected files; no live Telegram sends by agents; no commit/push.
- **Gate status: `PASS` (bounded to offline / static / unit / dry-run evidence).**
- **Live Telegram mobile rendering is NOT VERIFIED** — explicitly outside the authorized evidence tier. The user executes the live preview manually.
- **Artifacts:** `docs/reports/ux-catalog-social-pyth.md` (2,446 lines) and `scripts/preview-social-pyth-cards.ts` (2,247 lines), both new/untracked.
- **State coverage:** **102** catalog states — A=16, B=13, C=14, D=11, E=14, F=12, G=22; **87 previewable / 15 metadata-only** (metadata = absent, dead, unreachable, card-only aliases, or delivery mechanics).

---

## 2. Task Breakdown & Exact Files Changed

| Owner | Work | Result |
|---|---|---|
| `arch-worker` | Read-only deep scan; inventory every message/keyboard/callback with `file:line`; classify exported vs inline-mirror; map every Telegram send/edit site | 102-state inventory at `/tmp/opencode/ux-social-pyth-inventory.md` (994 lines); no repo writes |
| `build-worker` | Build the two deliverables from the inventory, verifying every mirrored literal against source | Both artifacts created; initial validation PASS |
| `test-worker` | Independent verification: hygiene/protected hashes, typecheck, full suite, dry-run, coverage reconciliation, independent HTML/callback validation, source-fidelity reproduction, safety review | Initial PASS on mechanical gates + 2 Medium / 2 Low completeness findings |
| `build-worker` | Bounded repair pass: A6/A7/C11/D1 exact literals; F1/F10/G16 full-message composites; C9 keyboard | All findings repaired; dry-run now 102/87/15 |
| `build-worker` | Two one-line wording corrections (A6 "listed above"; script note alignment) | Catalog/script wording consistent |
| `test-worker` | Final re-verification against exact final bytes | **PASS**; all prior findings CLOSED |
| Orchestrator | Baseline, delegation, independent diff/gate reconciliation, persisted report, durable memory | This report + memory entry |

**Files created/changed (final):**
- `docs/reports/ux-catalog-social-pyth.md` — **new, untracked** deliverable.
- `scripts/preview-social-pyth-cards.ts` — **new, untracked** deliverable (no `git add`).
- `docs/reports/phase_20_report.md` — this persisted report (orchestrator).
- `docs/wagenn_build_memory.md` — appended chronological memory entry (orchestrator).
- **Zero changes** to `src/**`, `tests/**`, `package.json`, `bun.lock`, `tsconfig.json`, `drizzle/**`, `.env`, or any of the 9 protected files.
- Pre-existing user change `docs/TASK_UX.md` was not modified by this task.

---

## 3. Grounded Findings / Decisions / Closed Defects

### 3.1 Material spec-vs-code divergences (documented, not invented)
The audit established and the catalog explicitly states:
1. **No interactive creation wizard** — creation is operator-only `/create <spec>`; no asset menu/target prompt/direction toggle/expiry picker/liquidity prompt.
2. **No stake ladder on the group card** — the card exposes only `🟢 YES` / `🔴 NO` ticket triggers; the ladder lives in the ephemeral ticket with at most **two** presets.
3. **No resolver identity line rendered** — `formatResolverIdentity` exists but is never called by `renderMarketBody`; Social vs Pyth is visible only through the question text/model.
4. **REFUNDED is renderer-only** — no producer writes `markets.status = "REFUNDED"`; no void/refund command or refund-claim flow exists.
5. **No dispute/manual-resolution flow** — only binary operator `/resolve YES|NO` for SOCIAL; PRICE_PYTH auto-resolves via Pyth.
6. **No dedicated slippage/min-liquidity/RPC copy** — these collapse to generic executor text; `Cash Out` is a "coming soon" toast; the `a:` asset callback and `t:<CODE>` card-refresh fallback are dead routes.

### 3.2 Findings and dispositions

| ID | Finding | Disposition |
|---|---|---|
| **F-UX-SP1** | Inventory B1 mock values triggered `🔥` (VOL≥$100, traders≥10, mirrors≥3) while omitting the marker | **CLOSED** — B1 made non-hot; `🔥` demonstrated in B5 |
| **F-UX-SP2** | Inventory used `$X.XX` for Co-Host copy, but `formatUsdc` drops `.00` (`$2`, `$10`, `$420`) | **CLOSED** — catalog corrected to source; `formatPoolUsdc` seed copy remains two-decimal |
| **F-UX-SP3** | Ticket balance `0.50 SOL` vs `formatMinorUnits` output `0.5 SOL` | **CLOSED** — catalog corrected |
| **F-UX-SP4** | A6 showed one representative literal and falsely claimed the body listed every literal | **CLOSED** — 23 exact creation-validation literals enumerated with source refs; false note removed |
| **F-UX-SP5** | A7/C11/D1 sub-state literals summarized rather than exact | **CLOSED** — A7=5, C11=3 (money variants), D1=3 (onboarding tray + reply keyboard + group copy) exact literals added |
| **F-UX-SP6** | F1/F10/G16 were button-only metadata states, so a live preview never showed those real DM portfolio keyboards | **CLOSED** — all three are previewable full-message composites (DM portfolio summary text + exact appended row) |
| **F-UX-SP7** | C9 showed `(no inline keyboard)` although it reuses C7's confirm keyboard | **CLOSED** — C9 now shows the real grid |
| **F-UX-SP8** | Live Telegram rendering/tap-through (ephemerals, emoji width, `link_preview_options`, 450 ms pacing) | **BLOCKED / UNVERIFIED** — not authorized; static/dry-run only |
| **F-UX-SP9** | Ephemeral surfaces are previewed as normal messages | **DEFERRED (accepted limitation)** — Telegram ephemerals cannot be sent to an arbitrary chat; documented |
| **F-UX-SP10** | F1/F10/G16 composites share the same mock DM-portfolio summary; each is a plausible state, not one single real portfolio | **DEFERRED (informational)** — documented in the catalog; the appended rows and text are source-faithful |
| **F-UX-SP11** | Skill telemetry drift on two one-line wording passes (build-worker did not invoke `rabbit_hole_protocol`) | **DISCLOSED (SKILL_DRIFT, process)** — no artifact impact; every substantive pass reported exact skill-tool loads |

---

## 4. Exact Verification Commands & Observed Outputs

Environment: Bun `1.4.5`, Linux, repo `/home/xion/wagenn`, final tree.

| Command | Observed outcome |
|---|---|
| `bun run typecheck` | `$ tsc --noEmit`; **exit 0** |
| `bun test` | **1,066 pass / 0 fail / 6,016 expect / 45 files**, exit 0. Baseline was 1,066 / 0 / 6,014 / 45; the **+2 expect** is the new untracked script being scanned by `tests/phase1.core.test.ts:1310` (`scripts/**` walk, 2 assertions/file). No regression. |
| `bun test tests/jupPredict.bots.test.ts` | **54 pass / 0 fail / 244 expect** |
| Protected sub-tests `-t "prohibited files"` | **2 pass / 0 fail / 4 expect**; `UNCOMMITTED_AUTHORIZED` empty |
| `sha256sum` on all 9 protected files | All 9 match the constants in `tests/jupPredict.bots.test.ts` |
| `git status --short` | ` M docs/TASK_UX.md`, `?? docs/reports/ux-catalog-social-pyth.md`, `?? scripts/preview-social-pyth-cards.ts` (plus this report/memory after closure) |
| `git diff --name-only HEAD -- src tests package.json bun.lock tsconfig.json drizzle .env` | **empty** |
| `bun run scripts/preview-social-pyth-cards.ts --dry-run` | **exit 0**; `catalog states: 102, previewable: 87, metadata-only: 15`; `COVERAGE: PASS (registry == catalog index, 102 ids)`; `validation failures: 0, coverage failures: 0`; `RESULT: PASS` |
| `--dry-run --only=B,E,F` | exit 0; 39 states; 0 failures |
| `--dry-run --only=F1,F10,G16` | exit 0; each shows text (168 chars / 177 bytes) + exact row; all `inline-mirror`, sendable, inert `mock_ux` callbacks |
| `--dry-run --only=Z9` | exit **2**, `error: unknown --only selector: Z9` (negative check) |
| Independent validator (test-worker scratch import of `STATES`) | 87 previewable; **27 button states / 91 buttons / 90 callbacks / 1 copy_text**; callbacks 14–26 bytes, all contain `mock_ux`; HTML balanced; **0 failures**; **all 87 previewable copy blocks == registry text byte-for-byte** |
| Independent renderer reproduction | B1/B6/B7 via real `renderCard`, G15 via `formatPortfolioText`, F1/F10/G16 via an independent `formatTelegramPortfolioText` replica — all byte-identical to catalog/registry |
| Coverage reconciliation | 102 State Index rows = 102 `###` headings = 102 registry = 102 index; origins equal on all 102; categories A16/B13/C14/D11/E14/F12/G22; F=10 previewable/2 metadata, G=21/1 |

**No live Telegram/DB/RPC/mainnet call was made. No commit, push, stage, or deploy was performed.**

---

## 5. Sub-Agent Skill Execution Audit Table

Mechanism legend: **SKILL** = successful OpenCode `skill` tool call with the exact skill ID; **DISK** = read from canonical disk path; **NONE** = no skill loaded (disclosed).

| Worker / pass | Skill | Mechanism | Result |
|---|---|---|---|
| `arch-worker` (inventory) | `rabbit_hole_protocol` | SKILL | Loaded |
| `arch-worker` (inventory) | `repository_investigator` | SKILL | Loaded |
| `build-worker` (initial build) | `rabbit_hole_protocol` | SKILL | Loaded |
| `build-worker` (initial build) | `vertical_slice_builder` | SKILL | Loaded |
| `build-worker` (initial build) | `api_contract_engineer` | SKILL | Loaded |
| `build-worker` (repair pass) | `rabbit_hole_protocol` | SKILL | Loaded |
| `build-worker` (two one-line wording fixes) | — | **NONE** | **SKILL_DRIFT (disclosed)** — text-only corrections; no artifact behavior change |
| `test-worker` (initial verification) | `rabbit_hole_protocol` | SKILL | Loaded |
| `test-worker` (initial verification) | `quality_gate_engineer` | SKILL | Loaded |
| `test-worker` (initial verification) | `outcome_verification_engineer` | SKILL | Loaded |
| `test-worker` (initial verification) | `reconciliation_engineer` | SKILL | Loaded |
| `test-worker` (initial verification) | `code_review_engineer` | SKILL | Loaded |
| `test-worker` (final re-verification) | all five skills above | SKILL (fresh reload this pass) | Loaded |
| Orchestrator | `rabbit_hole_protocol` | SKILL | Loaded |
| Orchestrator | `outcome_verification_engineer` | SKILL | Loaded |
| Orchestrator | `build_memory_keeper` | SKILL | Loaded (before memory update) |

No skill was claimed as loaded without a real tool call; no disk fallback was used.

---

## 6. Residual Notes / Next Gate Prerequisites

1. **User review + live preview (the only unverified tier).** Run:
   ```bash
   bun run scripts/preview-social-pyth-cards.ts --dry-run          # safe validator
   PREVIEW_CHAT_ID=<chat_id> bun run scripts/preview-social-pyth-cards.ts
   # or: bun run scripts/preview-social-pyth-cards.ts <chat_id> --only=B,E,F
   ```
   Token: `TELEGRAM_BOT_TOKEN` (fallback repo key `TG_BOT_TOKEN`); it is required only for live sends and is never printed. Live sends use inert `mock_ux_*` callbacks, 450 ms spacing, a separate category header and `[StateId — Name]` label per state, and never modify the card body.
2. **No commit/push.** The preview script must remain untracked; after the user finishes the visual audit it can be deleted with `rm scripts/preview-social-pyth-cards.ts`. The catalog can remain as the canonical UX reference.
3. **Do not treat this report as live-rendering proof.** Emoji width, ephemeral behavior, Telegram API acceptance, and real pacing remain `NOT VERIFIED` until the user runs the script.
4. **Future edits** to Social/Pyth Telegram copy should update the catalog and preview registry together; `CATALOG_STATE_INDEX` is the coverage contract and must match the script's `STATES`.
5. **Next gate prerequisite:** explicit user sign-off on the catalog/preview output; no production code path is changed by this task.

**Final status: `PASS` (bounded to offline/static/unit/dry-run evidence).**
