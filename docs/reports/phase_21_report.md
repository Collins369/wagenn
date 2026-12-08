# Phase 21 Report — UX Batch 2: Telegram Social & Pyth UX Cleanup

**Date:** 2026-12-08
**Task spec:** `docs/TASK_UX.md` (Batch 2, §4.1–§4.10)
**Reference catalog:** `docs/reports/ux-catalog-social-pyth.md`
**Baseline:** `HEAD d10f3004e153f106cdfb5b1de12d86162bae36a615e08128d755cf025364eb5d`
**Gate label:** Phase 21 = next sequential gate after Phase 20 (the Batch-2 UX audit); no new product phase was opened.
**Overall verdict:** **`PASS`** — bounded to offline / static / unit / component / fake-seam evidence. Live Telegram Bot API rendering and tap-through are **NOT VERIFIED** (no live authorization).

---

## 1. Scope & Gate Status

- **Authorized scope:** Update the 11 cataloged Telegram states `A11`, `A16`, `C1`, `C2`, `C3`, `C11`, `D4`, `F10`, `G11`, `G15`, `G21` with the exact copy/controls in `docs/TASK_UX.md`; Telegram-only; preserve all button/callback functionality; `$0` mainnet spend.
- **Explicit exclusions honored:** no DB/Drizzle schema change; no relayer, pm-AMM, Pyth resolver, or Jupiter `/predict` execution change; no Discord handler/embed/card changes; no commit/push/deploy; no live network/bot/transaction action.
- **Protected-files double gate:** the 9 SHA-256-pinned files are byte-identical to their baseline; `UNCOMMITTED_AUTHORIZED` remains empty; zero `git diff HEAD` on them.
- **Gate status:** `PASS` for all executable offline gates. `NOT VERIFIED` for real Telegram rendering/tap-through.
- **Task artifacts:** `docs/reports/ux-batch-2-social-pyth.md` (completion report), `docs/TASK.md` §13, and the cumulative memory entry in `docs/wagenn_build_memory.md`.

---

## 2. Task Breakdown & Exact Files Changed

| Owner | Work | Result |
|---|---|---|
| `arch-worker` | Read-only trace of every handler, formatter, inline keyboard, callback route, and `parse_mode` site for the 11 states; protected-file overlap; Discord/shared isolation; exact F10 wiring design | File-level plan delivered; no files modified |
| `build-worker` | Sole source implementer; followed the approved plan; one orchestrator-requested correction (restore `UTC` in A11 `Resolves`) | Implemented; typecheck green |
| `test-worker` | Updated 4 legacy assertions; added 25 exact-copy/functionality regressions covering all 11 states; ran typecheck, full suite, protected gate, stale audit, Discord/shared isolation | Independent verification PASS |
| Orchestrator | Baseline, delegation, plan decisions, diff review, independent reruns, reconciliation, persisted reports/memory | This report + task report + memory |

**Tracked source/test changes (this batch):**

| File | Change |
|---|---|
| `src/bots/telegram.ts` | **+168 / −38** — all 11 Telegram states; Telegram-only group portfolio formatter; F10 picker handlers; C11 receipt; protected/shared files untouched |
| `src/index.ts` | **+2 / −1** — C11 Discord-safe `signature?: string \| null` return field only; existing `message` string unchanged |
| `tests/phase2.telegram.test.ts` | **+807 / −4** — 25 new Batch-2 regressions; 4 legacy assertions updated to the approved exact copy/layout (no weakening) |

**Docs/records (orchestrator-owned):** `docs/TASK.md` §13, `docs/wagenn_build_memory.md` appended entry, this report, and `docs/reports/ux-batch-2-social-pyth.md`.

**Pre-existing user changes untouched:** `docs/TASK_UX.md`, the earlier `docs/wagenn_build_memory.md` +46-line Phase 20 entry, and untracked `docs/reports/phase_20_report.md`, `docs/reports/ux-catalog-social-pyth.md`, `scripts/preview-social-pyth-cards.ts`.

**Zero-diff boundaries verified:** all 9 protected files; `src/bots/discord.ts`; `src/bots/cardRenderer.ts`; `src/bots/predictUi.ts`; Discord test files.

---

## 3. Acceptance Matrix

| # | Criterion | Evidence source / tier | Result |
|---|---|---|---|
| 4.1 `A11` | Exact 5-line SOCIAL block; `<blockquote>`; HTML parse mode; escaped `code/question/handle`; plain/DM and group-card-confirmation paths consistent; A10/A12 unchanged | Static diff + 4 unit/component tests using real Telegram bot harness (fake Bot API) | **PASS** |
| 4.2 `A16` | Exact 3-line `/start setup_<code>` helper; plain mode | Unit test with real `bot_command` entity | **PASS** |
| 4.3 `C1`/`C2` | Exact ticket layout (header, blockquote question, Side/Asset/Balance lines, double-space `||`, blank line, `Pick an amount:`); USDC + SOL + toggle + Back; all buttons/callbacks preserved | Unit/component tests (send + in-place edit) | **PASS** |
| 4.4 `C3` | `Copy command` label (no clipboard emoji); exact `copy_text` `/wager ...`; `← Back` + `❌ Cancel` preserved | Unit test | **PASS** |
| 4.5 `C11` | Telegram DM receipt `Wager submitted: {full signature}` (no truncation); fallback when no signature; Discord receipt unchanged | Unit tests + `src/index.ts` message string deliberately unchanged | **PASS** |
| 4.6 `D4` | Exact 2-line Telegram Co-Host USDC insufficiency; retired one-line form absent; executor/Discord strings untouched | Unit test | **PASS** |
| 4.7 `F10` | Unresolved portfolio row exactly `[ Cash Out ]` `[ Claim ]`; Cash Out keeps `p:<CODE>:CASHOUT` + existing toast; Claim opens separate DM picker with `USDC`/`SOL` wired to exact `c:<CODE>:USDC` / `c:<CODE>:SOL`; cancel deletes picker; multi-position safe; ≤64-byte callbacks; no `editMessageText` | 9 unit/component tests incl. both claim rails, cancel, multi-row, static guard | **PASS** |
| 4.8 `G11` | Exact HTML block; `reason`/`code` escaped; group reply HTML | 2 unit tests incl. escaping | **PASS** |
| 4.9 `G15` | Telegram-only populated group layout; bullets/counts; `❌ Cancel` + `x:ed:<nonce>` intact; Discord/shared output unchanged | Unit test + Discord/card suite green + zero diff | **PASS** |
| 4.10 `G21` | Telegram-only empty group layout; no `Positions` header; Batch 1 DM `Positions` + `Prediction:` preserved | Unit test + DM exact-copy assertion | **PASS** |
| §5.1 | Stale-string audit all zero in `src/bots/telegram.ts` | `grep -F -c` counts | **PASS** |
| §5.2 | Button functionality audit | Exact callback inventory + F10 end-to-end callback tests | **PASS** |
| §5.3 | Typecheck / full suite ≥1,066 passing / 0 failures | `bun run typecheck`; `bun test` **1,091 pass / 0 fail / 6,135 expect / 45 files** | **PASS** |
| §5.4 | Protected SHA-256 + clean diff; `UNCOMMITTED_AUTHORIZED` empty; Discord zero diff | Protected gate 2/2 pass; hash comparison; `git diff --name-only` empty | **PASS** |
| Live render | Real Telegram Bot API ephemeral rendering/tap-through | No live authorization | **NOT VERIFIED / BLOCKED** |

---

## 4. Grounded Findings / Decisions / Closed Defects

### Key decisions
1. **C11 Discord-safe signature field.** The truncated receipt is built in the shared `createTelegramWagerExecutor` used by both bots. Rather than changing the shared `message` (which would alter Discord), the executor now also returns `signature`; Telegram uses the full signature, Discord keeps the existing `message` byte-for-byte.
2. **A11 both paths.** `createSuccessMessage` (plain/DM) and `createCardConfirmation` (group card path) both use the same approved block; `Admin @handle` capital A; `Resolves {YYYY-MM-DD HH:MM} UTC` (the spec's `{resolvesAt}` retains its timezone).
3. **F10 separate picker message.** A new DM message is sent for the asset picker; the shared portfolio keyboard is never rewritten. This is multi-position safe and avoids the repository's static `editMessageText` prohibition.
4. **G15/G21 Telegram-only formatter.** The group ephemeral route uses a new inline formatter; `cardRenderer.formatPortfolioText` and Discord remain untouched and byte-identical.
5. **D4 scope.** Only the Telegram Co-Host USDC guard changed; executor insufficiency strings (different format, shared with Discord) were intentionally not rewritten.

### Findings ledger
| ID | Finding | Disposition |
|---|---|---|
| **F-UX2-1** | First build pass dropped the `UTC` suffix from A11 `Resolves` | **CLOSED** — orchestrator diff review caught it; both branches restored to `Resolves … UTC`; timestamp assertion retained |
| **F-UX2-2** | Legacy A11 test asserted lowercase `admin @alice` | **CLOSED** — updated to the spec's `Admin @alice`; exact-copy assertion strengthened, not weakened |
| **F-UX2-3** | Three legacy group-portfolio assertions used `💼 Assets:` | **CLOSED** — replaced with the exact new group layout; one assertion was strengthened to full-string equality |
| **F-UX2-4** | Naive in-place keyboard rewrite could destroy sibling F1/G16 rows | **CLOSED** — separate picker message; multi-position test added |
| **F-UX2-5** | C11 shared executor could change Discord's receipt | **CLOSED** — additive `signature` field; shared `message` unchanged; Discord tests green |
| **F-UX2-6** | Telemetry/test-worker claim: repo-wide `git diff --check` exits 2 due to `docs/TASK_UX.md` trailing whitespace | **DEFERRED (user-owned pre-existing baseline change)** — the two trailing-space lines are in the user's Batch-2 spec edit, not in this batch's source/tests; `git diff --check -- src tests` exits 0. The spec was not rewritten |
| **F-UX2-7** | Cash Out callback has a pre-existing double-answer ordering (`answerQuiet` then `showAlert`) | **CLOSED as no-regression** — behavior preserved exactly from HEAD; not introduced or widened by this batch; flagged for future cleanup |
| **F-UX2-8** | Live Telegram rendering/tap-through | **BLOCKED / UNVERIFIED** — no live authorization; fake grammY API only |

No unresolved Critical/High/Medium in-scope source defect remains.

---

## 5. Exact Verification Commands & Observed Outputs

Environment: Bun `1.4.5`, Linux, repo `/home/xion/wagenn`, final tree.

| Command | Observed outcome |
|---|---|
| `bun run typecheck` | `$ tsc --noEmit`; **exit 0** |
| `bun test` (orchestrator final rerun) | **1,091 pass / 0 fail / 6,135 expect / 45 files**, exit 0 (baseline 1,066 / 0 / 6,016 / 45; +25 tests / +119 expects) |
| `bun test tests/phase2.telegram.test.ts` (test-worker) | **121 pass / 0 fail / 589 expect** |
| `bun test -t "UX Batch 2"` (test-worker) | **25 pass / 0 fail / 119 expect** |
| `bun test tests/jupPredict.bots.test.ts` (test-worker) | **54 pass / 0 fail** |
| `bun test tests/jupPredict.bots.test.ts -t "prohibited files"` | **2 pass / 0 fail / 4 expect**; 9 SHA-256 pins match; clean diff-vs-HEAD; `UNCOMMITTED_AUTHORIZED` empty |
| `sha256sum` on the 9 protected files | All 9 match the pins in `tests/jupPredict.bots.test.ts` |
| `git diff --name-only HEAD -- <9 protected files>` | Empty |
| `git diff --name-only HEAD -- src/bots/discord.ts src/bots/cardRenderer.ts src/bots/predictUi.ts tests/phase3.discord.test.ts tests/phase2.card.test.ts` | Empty |
| `bun test tests/phase3.discord.test.ts tests/phase2.card.test.ts` (test-worker) | **103 pass / 0 fail** (`💼 Assets:` unchanged for Discord) |
| Stale audit in `src/bots/telegram.ts` | `✅ SOCIAL market created:` 0 · `📋 Copy command` 0 · `Insufficient USDC: you have` 0 · `💼 Assets:` 0 · `place a wager with /wager` 0 · `🎟 <b>Stake ticket</b>` 0 · `Side: <b>` 0 · `Claim USDC` 0 · `Claim SOL` 0 · `slice(0, 8)` 0 |
| `git diff --check -- src tests` | **exit 0** |
| `grep` for `.skip(` / `.todo(` in the test file | None introduced |
| `git status --short` | Only authorized source/tests/docs changes + pre-existing untracked artifacts; no commit/push |

**Scope caveat:** repo-wide `git diff --check` reports trailing whitespace on `docs/TASK_UX.md:4-5`. Those lines are part of the user's pre-existing Batch-2 spec worktree change (Markdown hard breaks), not this batch's source/test diff. The spec was not modified to silence the check. See F-UX2-6.

---

## 6. Sub-Agent Skill Execution Audit Table

| Worker / session | Skill ID | Loaded via `skill` tool | Canonical disk read | Missing / skipped | Application |
|---|---|---|---|---|---|
| `arch-worker` | `rabbit_hole_protocol` | **Yes** | n/a | None | Scope/evidence/read-only governance |
| `arch-worker` | `repository_investigator` | **Yes** | n/a | None | State-by-state caller/renderer/test tracing |
| `arch-worker` | `implementation_blueprinter` | **Yes** | n/a | None | Dependency-ordered file-level plan + F10 design |
| `build-worker` | `rabbit_hole_protocol` | **Yes** | n/a | None | Scope, authorization, incremental validation |
| `build-worker` | `vertical_slice_builder` | **Yes** | n/a | None | Coherent 11-state implementation |
| `build-worker` | `secure_implementation_engineer` | **Yes** | n/a | None | HTML escaping, callback grammar/size, DM-only guards |
| `test-worker` | `rabbit_hole_protocol` | **Yes** | n/a | None | Independent-verification governance |
| `test-worker` | `unit_test_engineer` | **Yes** | n/a | None | Exact-copy/side-effect tests on the real harness |
| `test-worker` | `adversarial_test_engineer` | **Yes** | n/a | None | Escaping probes, cancel/no-claim, ≤64-byte callbacks |
| `test-worker` | `quality_gate_engineer` | **Yes** | n/a | None | Gate matrix execution/reporting |
| Orchestrator | `rabbit_hole_protocol` | **Yes** (task start) | n/a | None | Governing protocol |
| Orchestrator | `build_memory_keeper` | **Yes** | n/a | None | Durable memory entry |
| Orchestrator | `outcome_verification_engineer` | **Yes** | n/a | None | Acceptance matrix / evidence grading |
| Orchestrator | `reconciliation_engineer` | **Yes** | n/a | None | Report-vs-artifact/test-count reconciliation |

No `SKILL_DRIFT` was reported. No worker claimed a skill without reporting a successful `skill`-tool load. The follow-up build correction reused the same session's already-loaded protocol/builder skills (confirmed in the worker handoff).

---

## 7. Residual Notes / Next Gate Prerequisites

1. **Commit/push executed after explicit user authorization.** Commit `92948d1` was rebased over remote README-only commit `2854224` and pushed to `origin/main`; post-rebase typecheck, full suite (1,091 pass / 0 fail), and protected gate were re-verified. The push triggers Railway auto-deploy; deployment status is **NOT OBSERVED**. No live spend/tx.
2. **Live Telegram evidence is absent.** Real Bot API ephemeral rendering, emoji/`<blockquote>` rendering, and tap-through require user authorization and a real chat. The unit harness uses a fake grammY API and cannot prove live rendering.
3. **Pre-existing docs whitespace caveat (F-UX2-6).** Repo-wide `git diff --check` remains non-zero only because of the user-owned `docs/TASK_UX.md` spec lines; source/test diff check is clean. Stripping those spaces would rewrite the user's spec, so it was deferred.
4. **Pre-existing Cash Out double-answer (F-UX2-7).** Preserved as-is for no-regression; a future cleanup can move the toast to the router-owned answer.
5. **No new dependencies, schema changes, secrets, or live spend.** `$0` mainnet spend and zero deployment activity.
6. **Smallest next action:** review the six-file diff (`src/bots/telegram.ts`, `src/index.ts`, `tests/phase2.telegram.test.ts`, and the three doc records), then explicitly authorize commit/push if satisfactory; optionally run an authorized private-DM tap-through after deploy.

---

## 8. Final Verdict

**`PASS` (bounded).** All 11 required states are implemented and covered by exact-copy and button-functionality regression tests; typecheck and the full suite are green; protected files and Discord/shared surfaces are untouched; stale strings are absent. The claim is explicitly limited to offline/static/unit/fake-seam evidence. Live Telegram rendering/tap-through is **NOT VERIFIED**.
