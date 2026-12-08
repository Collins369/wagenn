# Phase 18 — Consolidated Report: Pre-Signed External Signer Guard

**Project:** `/home/xion/wagenn`
**Date:** 2026-12-08
**Baseline:** clean `main` at `15ab1c7`; typecheck 0; full suite 1039 pass / 0 fail / 45 files
**Scope:** Tiny guard fix only. No new commands, UX changes, schema/package/config changes, live bots/transactions/pushes.
**Stages:** A (arch, read-only) → B (build) → C (independent test).

---

## 1. Verdict and Scope

### Overall status: `PASS` (bounded to offline/static/unit evidence)

`signAndSubmitJupTx` now accepts Jupiter Polymarket-style 2-signer builds where the user wallet is the fee payer (slot 0) and an external required signer (slot 1) is already pre-signed, while still refusing any unsigned external signer with `UNSIGNED_EXTERNAL_SIGNER`.

All payer/owner checks remain intact. The user's wallet still signs the full message. Every required signature is cryptographically verified by `assertValidTransactionSignatures` before `/execute` or RPC broadcast.

Live provider/chain behavior remains **NOT VERIFIED** (no live authorization).

---

## 2. Acceptance Matrix

| Acceptance criterion | Evidence | Status |
|---|---|---|
| Pre-signed 2-signer tx accepted; `tx.sign([wallet])`; slot 1 preserved byte-for-byte; submits cleanly | new happy-path test; submitted tx deserialized; `signatures[1]` equals pre-signed bytes; `signatures[0]` non-zero; `assertValidTransactionSignatures` passes; `sent.length===1` | **PASS** |
| Unsigned external slot still rejected with `UNSIGNED_EXTERNAL_SIGNER`, never signed/broadcast | new all-zero test; rejection before `tx.sign`; `sent.length===0`; `simCalls===0` | **PASS** |
| Foreign fee payer rejected with `PAYER_MISMATCH` even if external pre-signed | new test; `PAYER_MISMATCH`; zero send | **PASS** |
| Unlisted/unsigned `build.requiredSigners` entry rejected | new ghost-entry test; `UNSIGNED_EXTERNAL_SIGNER`; zero send/simulation; existing test remains | **PASS** |
| Existing payer/owner/deserialize/txMeta/live-trading checks intact | full source diff review; unchanged order and messages | **PASS** |
| `required >= 1` fail-closed | guard code + typecheck | **PASS** |
| Pre-broadcast signature verification | `assertValidTransactionSignatures` before `/execute`/broadcast; happy-path test invokes it | **PASS** |
| No relayer/authority path introduced | static audit passes; no forbidden identifiers | **PASS** |
| Protected hash re-pinned; 9-entry assertion intact | sha256 matches `b22c51a8…d66491`; guard test green | **PASS** |
| Typecheck | exit 0 | **PASS** |
| Full suite | 1043 pass / 0 fail / 5883 expect / 45 files | **PASS** |
| No prohibited changes | exactly 3 files; no package/schema/lock/config | **PASS** |
| Real provider/live-chain behavior | no live authorization | **NOT VERIFIED** |

---

## 3. Investigation

**Root cause (PROVEN):** The previous guard required `numRequiredSignatures === 1` and every required key to equal the user wallet. Jupiter Polymarket builds legitimately require a second external signer that the provider has already signed; the over-strict predicate rejected them even though the guard's actual responsibility (never sign for a key we do not hold) was satisfied.

**Key verification:** web3.js 1.98.4 `VersionedTransaction.sign([wallet])` mutates only the matched signer slot; an external pre-signature survives deserialization and user signing byte-for-byte. `assertValidTransactionSignatures` then verifies every required slot over `message.serialize()` before broadcast, making a corrupted/zeroed external slot fail closed.

**Security boundary:** User remains fee payer and signs the whole message; pre-signed external acceptance does not grant control over user funds beyond what the user's signature already authorizes. Provider-build trust is unchanged (pre-existing). Invalid non-zero external signatures are caught before broadcast.

---

## 4. Changes

```
 src/core/jupPredict.ts        |  49 ++++++++++-----
 tests/jupPredict.bots.test.ts |  16 ++++-
 tests/jupPredict.test.ts      | 137 ++++++++++++++++++++++++++++++++++++++++--
 3 files changed, 182 insertions(+), 20 deletions(-)
```

- **`src/core/jupPredict.ts`**: guard replaced (`required < 1` fail-closed; wallet-or-pre-signed external per slot; collected externals gate `build.requiredSigners`); `tx.sign([wallet])` retained; doc comments corrected. No runtime byte-compare added; test + downstream cryptographic verification cover preservation.
- **`tests/jupPredict.test.ts`**: `assertValidTransactionSignatures` import; simulation counter; `makeTwoSignerTx`; 4 new tests (accept/preserve, unsigned reject, foreign payer, ghost required signer).
- **`tests/jupPredict.bots.test.ts`**: authorized sha256 re-pin for `src/core/jupPredict.ts`, temporary `UNCOMMITTED_AUTHORIZED` membership with Phase 18 comment; 9-entry assertion unchanged.

---

## 5. Validation

| Command | Actual outcome | Exit |
|---|---|---|
| `bun run typecheck` (orchestrator + Stage C) | clean, no diagnostics | 0 |
| `bun test tests/jupPredict.test.ts tests/jupPredict.bots.test.ts` (orchestrator) | 102 pass / 0 fail / 362 expect | 0 |
| Focused 3-file regression (Stage C) | 113 pass / 0 fail / 405 expect | 0 |
| Full `bun test` (Stage C) | **1043 pass / 0 fail / 5883 expect / 45 files** | 0 |
| Build-worker focused runs | `jupPredict` 52 pass; `jupPredict.bots` 50 pass; combined 113 pass | 0 |
| `sha256sum src/core/jupPredict.ts` | `b22c51a8…d66491` = pinned value | — |
| `git diff --stat` | 3 files, +182 / −20 | — |

Baseline 1039; delta exactly +4 tests.

---

## 6. Outcome Proof

- **Evidence tier:** unit/component with real `@solana/web3.js` `VersionedTransaction`/`Keypair` and mock `Connection`; no live broadcast.
- **Proven behavior:** pre-signed external accepted and preserved; both signatures locally valid; unsigned external rejected before signing/simulation/broadcast; foreign payer and ghost required-signer rejected; exactly one submitted raw tx in the happy path.
- **Not proven:** real Jupiter Polymarket provider payloads and live-chain confirmation. No live operations authorized.

---

## 7. Independent Checks

Stage C `test-worker` independently:
- Verified the exact 3-file scope and absence of prohibited changes.
- Reviewed every guard and surrounding check; confirmed order and unchanged payer/owner invariants.
- Confirmed `tx.sign` semantics (web3.js source) and that `assertValidTransactionSignatures` runs before `/execute`/broadcast.
- Validated the security boundary and no relayer path.
- Verified the protected hash matches, 9 entries remain, and the temporary diff-gate exclusion is documented/reversible.
- Audited test integrity and discriminator quality.
- Ran typecheck + focused + full suites green; recommended **PASS**.

---

## 8. Findings and Dispositions

| ID | Finding | Severity | Disposition |
|---|---|---|---|
| F18-A1..B5 | Valid pre-signed 2-signer builds rejected; unsigned externals must remain rejected | High (reported bug) | **CLOSED** by guard + 4 tests |
| F18-C7 | No test injects a non-zero-but-invalid external signature inside `signAndSubmitJupTx` | Low (coverage) | **DEFERRED** — verifier separately tested; pre-broadcast fail-closed |
| F18-C8 | `jupPredict.ts` temporarily in `UNCOMMITTED_AUTHORIZED` | Low (guard hygiene) | **DEFERRED** — remove after Phase 18 commit; documented |
| F18-C9 | Real provider/live-chain behavior | — | **BLOCKED/UNVERIFIED** (no live authorization) |
| — | Provider-build trust unchanged | Informational | Recorded; pre-existing boundary |

No unresolved Critical/High/Medium in-scope defect remains under the offline criteria.

---

## 9. Safety / Operations

- No commit, push, deploy, bot start, Railway change, transaction, or production data change performed.
- No secrets read/logged/written.
- Only `/home/xion/wagenn` was touched; exactly 3 code/test files plus mandated Phase 18 reports and memory record.

---

## 10. Memory and Continuation

- **Stage reports:** `docs/reports/phase_18_stage_a_report.md`, `_stage_b_report.md`, `_stage_c_report.md`; this consolidated report.
- **Durable memory:** `docs/wagenn_build_memory.md` Phase 18 entry.
- **Smallest next action:** after an authorized Phase 18 commit, remove `src/core/jupPredict.ts` from `UNCOMMITTED_AUTHORIZED` to restore double-gating; optionally add the invalid-nonzero-signature test. No in-scope code work remains.
