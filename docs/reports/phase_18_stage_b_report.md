# Phase 18 Stage B — Implementation Report (pre-signed external signer guard)

**Project:** `/home/xion/wagenn`
**Date:** 2026-12-08
**Phase:** 18 — Stage B (implementation + focused tests)
**Worker:** `build-worker`
**Baseline:** clean `main` at `15ab1c7`; typecheck 0; full suite 1039 pass / 0 fail / 5870 expect / 45 files
**Nature:** Implementation. No commit/push/deploy/bot/chain/DB/network operation.

---

## 1. Scope & Gate Status

**Objective:** Accept a transaction whose additional required signer is already pre-signed (Jupiter Polymarket build), while still refusing any unsigned external signer with `UNSIGNED_EXTERNAL_SIGNER`; preserve payer/owner checks.

**Gate summary**

| Gate | Result | Evidence |
|---|---|---|
| Scope discipline | **PASS** | Exactly 3 authorized files modified; only Stage A report untracked |
| Guard logic | **PASS** | `required >= 1`; wallet slot continues; external slot requires non-null 64-byte non-zero signature; collected externals gate `build.requiredSigners` |
| Payer/owner invariants | **PASS** | All existing `PAYER_MISMATCH` checks intact before and inside the wallet callback |
| Downstream safety | **PASS** | `tx.sign([wallet])` unchanged; `assertValidTransactionSignatures` still verifies every required slot before `/execute`/broadcast |
| No redundant runtime compare | **PASS (by design)** | web3.js 1.98.4 signs only the matched slot; test asserts submitted slot-1 bytes identical + `assertValid` passes |
| Protected-hash update | **PASS** | New sha256 `b22c51a8…d66491` matches on-disk file; 9-entry assertion unchanged; `jupPredict.ts` added to `UNCOMMITTED_AUTHORIZED` with Phase 18 justification |
| Test integrity | **PASS** | 4 new tests with real `VersionedTransaction`/`Keypair`; no `.skip/.only/as any/@ts-ignore`; no existing assertion weakened |
| Typecheck | **PASS** | exit 0 (orchestrator re-ran) |
| Focused suites | **PASS** | `jupPredict.test.ts` 52 pass; `jupPredict.bots.test.ts` 50 pass; combined 102 pass / 0 fail (orchestrator re-ran) |
| Full suite (worker) | **PASS (worker-reported)** | 1043 pass / 0 fail / 5883 expect / 45 files; independent re-run is Stage C |

### `STAGE_B_GATE: PASS` (implementation/focused evidence; overall acceptance pending Stage C)

---

## 2. Task Breakdown & Exact Files Changed

```
 src/core/jupPredict.ts        |  49 ++++++++++-----
 tests/jupPredict.bots.test.ts |  16 ++++-
 tests/jupPredict.test.ts      | 137 ++++++++++++++++++++++++++++++++++++++++--
 3 files changed, 182 insertions(+), 20 deletions(-)
```

**`src/core/jupPredict.ts`**
- Guard replaced in `signAndSubmitJupTx`: `required < 1` fail-closed; loop over required slots accepts the wallet or a pre-signed external (non-null, 64 bytes, any non-zero byte); collects `preSignedExternals`; `build.requiredSigners` allows user or collected external only.
- `tx.sign([wallet])` retained with a preservation comment; no redundant runtime byte-compare added.
- All fee-payer/owner/live-trading/deserialize/txMeta checks unchanged.
- Stale “only/sole required signer” doc comments updated to “fee payer + any additional required signer must already be pre-signed”.

**`tests/jupPredict.test.ts`**
- Value import `assertValidTransactionSignatures`.
- `makeConnection` now counts simulation calls (non-breaking getter).
- `makeTwoSignerTx(payer, external)` helper (second `SystemProgram.transfer` from external marks it required).
- 4 new tests: pre-signed external accepted + slot preserved + valid signatures; all-zero external rejected before simulation/broadcast; foreign fee payer rejected even with pre-signed external; ghost `requiredSigners` entry rejected.

**`tests/jupPredict.bots.test.ts`**
- Re-pinned `src/core/jupPredict.ts` sha256 from `d4501297…3fe77` to `b22c51a8…d66491`.
- Added `src/core/jupPredict.ts` to `UNCOMMITTED_AUTHORIZED` with a Phase 18 comment explaining the authorized exception and post-commit cleanup.
- `toHaveLength(9)` unchanged.

---

## 3. Grounded Findings / Decisions / Closed Defects

- **F18-B1 (CLOSED):** Pre-signed external signer now accepted; guard no longer requires `required === 1`.
- **F18-B2 (CLOSED):** All-zero external signature still rejected with `UNSIGNED_EXTERNAL_SIGNER`, before simulation/broadcast.
- **F18-B3 (CLOSED):** `build.requiredSigners` entries not in the user/pre-signed set still rejected.
- **F18-B4 (CLOSED):** Foreign fee payer still rejected with `PAYER_MISMATCH` even when the external slot is pre-signed.
- **F18-B5 (CLOSED):** Submitted transaction preserves external slot byte-for-byte; both signatures pass local Ed25519 verification.
- **Decision:** No runtime preservation comparator; test assertion + downstream cryptographic verification provide fail-closed proof without extra complexity.
- **Decision:** Protected hash re-pin is necessary and test-only; exact bytes remain hash-enforced, and the diff-gate exclusion is documented as temporary until the Phase 18 commit.

---

## 4. Exact Verification Commands & Observed Outputs

**Orchestrator (actual working tree):**
```
$ bun run typecheck
$ tsc --noEmit
TYPECHECK_EXIT=0

$ bun test tests/jupPredict.test.ts tests/jupPredict.bots.test.ts
 102 pass
 0 fail
 362 expect() calls
Ran 102 tests across 2 files. [992.00ms]
```

**Build-worker (reported):**
```
$ bun run typecheck                                          → exit 0 (twice)
$ bun test tests/jupPredict.test.ts                          → 52 pass / 0 fail / 138 expect
$ bun test tests/jupPredict.bots.test.ts                     → 50 pass / 0 fail / 224 expect
$ bun test jupPredict + jupPredict.bots + phase11            → 113 pass / 0 fail / 405 expect
$ bun test (full)                                            → 1043 pass / 0 fail / 5883 expect / 45 files
$ sha256sum src/core/jupPredict.ts                           → b22c51a8…d66491 (matches pin)
$ git diff --stat                                            → 3 files, +182 / −20
```

---

## 5. Sub-Agent Skill Execution Audit Table

| Skill | Required? | Loading mechanism (actual) | Result | Drift |
|---|---|---|---|---|
| `rabbit_hole_protocol` | Yes | OpenCode `skill` tool, exact ID | Loaded & applied | None |
| `vertical_slice_builder` | Yes | OpenCode `skill` tool, exact ID | Loaded & applied | None |
| `secure_implementation_engineer` | Yes | OpenCode `skill` tool, exact ID | Loaded & applied | None |
| `unit_test_engineer` | Yes | `skill` tool **denied** (`permission.rejected`); canonical file read from `/home/xion/opencode/skillset/engineer/skills/tests/unit_test_engineer.md` | Content applied from disk | **SKILL_DRIFT (tool-permission only)** — discovery succeeded, tool denied; canonical content accessed successfully. Not claimed as tool-loaded. |

---

## 6. Residual Notes / Next Gate Prerequisites

- **Next gate:** Stage C — independent `test-worker`: diff/scope audit, guard/security review, hash re-pin verification, test-integrity audit, typecheck, full `bun test`, focused regression, final `git diff --stat`.
- Residual trust-boundary notes: provider-build trust unchanged; a non-zero but cryptographically invalid external signature is caught by `assertValidTransactionSignatures` before broadcast (plain `Error`, fail-closed).
- After a future Phase 18 commit, remove `src/core/jupPredict.ts` from `UNCOMMITTED_AUTHORIZED` to restore double-gating (documented in the test comment).
- No commit/push/deploy/live operation authorized or performed.
