# Phase 18 Stage A — Read-Only Investigation Report (pre-signed external signer guard)

**Project:** `/home/xion/wagenn`
**Date:** 2026-12-08
**Phase:** 18 — Stage A (investigation / blueprint)
**Worker:** `arch-worker`
**Baseline:** clean `main` at `15ab1c7`; typecheck exit 0; **1039 pass / 0 fail / 5870 expect / 45 files**
**Nature:** Read-only. No files modified by the worker. No live bot/chain/DB/network operations.

---

## 1. Scope & Gate Status

**Objective:** Allow `signAndSubmitJupTx` to accept transactions with already pre-signed external signers (Jupiter Polymarket builds) while still rejecting any unsigned external signer with `UNSIGNED_EXTERNAL_SIGNER`; preserve payer/owner checks.

**Gate summary**

| Gate | Result | Evidence |
|---|---|---|
| Current guard/root cause proven | **PASS** | `required !== 1` + wallet-only loop rejects valid pre-signed 2-signer builds (`jupPredict.ts:1092–1115`) |
| Downstream compatibility | **PASS** | `assertValidTransactionSignatures` verifies every required slot cryptographically before broadcast (`manager.ts:2500–2556`) |
| web3.js preservation semantics | **PASS** | 1.98.4 source + offline probe: `tx.sign([wallet])` mutates only the wallet slot; external signature preserved byte-for-byte |
| Security/trust boundary | **PASS** | Fee payer still bound to user; external signature must be 64 non-zero bytes and is later Ed25519-verified; no relayer path |
| Test blast radius | **PASS** | Existing guard tests remain valid; new 2-signer accept/reject tests specified |
| Protected-hash constraint | **PASS** | `jupPredict.ts` is hash-pinned in `jupPredict.bots.test.ts`; authorized re-pin + temporary `UNCOMMITTED_AUTHORIZED` required |
| Scope fit | **PASS** | Only `jupPredict.ts` + two focused test files; no config/schema/package/live ops |
| Implementation authorized? | **YES** | Blueprint is bounded and dependency-ordered |

### `STAGE_A_GATE: PASS`

---

## 2. Task Breakdown & Exact Files Changed

**Files changed by Stage A: none.** This report is the orchestrator's artifact.

**Files inspected:**
- `src/core/jupPredict.ts` — `signAndSubmitJupTx` 1030–1206; guard 1092–1115; `signatureFromTransaction` 1014–1018; doc comments 13–16, 995, 1024; `build.requiredSigners` 558/652/984.
- `src/wallet/manager.ts` — `assertValidTransactionSignatures` 2500–2556; `broadcastAndConfirmIdempotent` 2374–2484.
- `src/config.ts` — `MAX_TX_BYTES = 1232`.
- `tests/jupPredict.test.ts` — helpers 660–750; guard tests 752–900; static audit 892–900.
- `tests/jupPredict.bots.test.ts` — protected hash/diff guard 1915–2005.
- `node_modules/@solana/web3.js` 1.98.4 — `deserialize`/`sign`/simulation semantics.

---

## 3. Grounded Findings / Decisions / Closed Defects

### F18-A1 — Root cause (PROVEN)
The existing guard requires `required === 1` and every required key to equal the wallet. It categorically rejects a valid 2-signer build where slot 1 is already signed by Jupiter. The intent (never sign for a key we do not hold) is correct; the predicate is over-strict.

### F18-A2 — Proposed logic verified (with refinements)
- Keep `feePayer` / `build.ownerPubkey` / inside-wallet payer and owner checks unchanged.
- Require `required >= 1` (defense-in-depth; `required < 1` is effectively unreachable after the fee-payer check).
- Iterate required slots: wallet slot continues; external slot must have a non-null, 64-byte, non-all-zero `tx.signatures[index]`, else throw `UNSIGNED_EXTERNAL_SIGNER`.
- Collect pre-signed external base58 keys; `build.requiredSigners` may contain only the user or a collected external, else throw.
- `tx.sign([wallet])` preserves other slots; no dedicated runtime preservation check is needed because:
  1. web3.js 1.98.4 `sign()` writes only the matched signer index (source + probe).
  2. `assertValidTransactionSignatures` later cryptographically verifies every required slot over the final message before `/execute`/broadcast.
  3. The new happy-path test asserts `submitted.signatures[1]` is byte-identical.

### F18-A3 — Downstream path (PROVEN)
No hidden one-signer assumptions in `signatureFromTransaction` (slot 0), `MAX_TX_BYTES`, simulation (`sigVerify:false`, non-mutating), `/execute`, or RPC broadcast. A minimal 2-signer tx is ~330 bytes vs 1232 cap. Invalid/tampered external signatures fail closed at `assertValidTransactionSignatures` before any broadcast.

### F18-A4 — Security assessment (STRONGLY_SUPPORTED + proven controls)
- The user remains the fee payer and signs the entire message; accepting a pre-signed external means someone already authorized the same message, not that the user signs for them.
- External signatures are non-zero pre-filtered and cryptographically verified before send.
- `build.requiredSigners` is advisory; the message-level iteration is authoritative and rejects unsigned externals even if omitted from the list.
- Residual risks: provider-build trust unchanged (pre-existing); nonzero-but-invalid external is caught before broadcast; false rejection is fail-closed; no relayer/authority key.

### F18-A5 — Protected-hash constraint (PROVEN)
`tests/jupPredict.bots.test.ts` pins `src/core/jupPredict.ts` sha256 (`d4501297…`) among 9 entries and double-gates it via the diff-vs-HEAD set. The authorized change requires:
1. Re-pin the hash to the post-edit sha256.
2. Add `src/core/jupPredict.ts` to `UNCOMMITTED_AUTHORIZED` while the edit is uncommitted.
3. Keep the 9-entry length assertion.
4. Document the Phase 18 authorized re-pin; after commit, removing it from `UNCOMMITTED_AUTHORIZED` restores diff-gating.

### F18-A6 — Doc drift (in-scope file)
Header/JSDoc claims that the user is the “only/sole” required signer become inaccurate; update those comments in `jupPredict.ts` as part of the change. `src/core/predictSolPreflight.ts` stale prose is out of scope.

---

## 4. Exact Verification Commands & Observed Outputs

**Orchestrator baseline:**
```
$ git status --short --branch        → ## main...origin/main (clean)
$ bun run typecheck                  → exit 0
$ bun test                           → 1039 pass / 0 fail / 5870 expect / 45 files
```

**Arch-worker:**
```
$ git rev-parse HEAD                → 15ab1c7…
$ sha256sum src/core/jupPredict.ts  → d4501297…9b3fe77 (matches pinned)
$ bun test tests/jupPredict.test.ts → 48 pass / 0 fail / 125 expect
```
Offline web3.js probe (in-memory, `/tmp/opencode` only): 2-signer V0 message, external pre-signed, deserialized, user-signed — external signature byte-identical; both signatures verify; unsigned/tampered slots rejected; serialized size 330 B.

---

## 5. Sub-Agent Skill Execution Audit Table

| Skill | Required? | Loading mechanism (actual) | Result | Drift |
|---|---|---|---|---|
| `rabbit_hole_protocol` | Yes | OpenCode `skill` tool, exact ID | Loaded & applied | None |
| `repository_investigator` | Yes | OpenCode `skill` tool, exact ID | Loaded & applied | None |
| `root_cause_analyst` | Yes | OpenCode `skill` tool, exact ID | Loaded & applied | None |
| `unit_test_engineer` | Yes | `skill` tool **denied** (`permission.rejected`); canonical file read from `/home/xion/opencode/skillset/engineer/skills/tests/unit_test_engineer.md` | Applied from disk | **SKILL_DRIFT (tool-permission only)** — discovery succeeded, tool denied; canonical content accessed successfully. Not claimed as tool-loaded. |
| `security_architect` | Yes | OpenCode `skill` tool, exact ID | Loaded & applied | None |

---

## 6. Residual Notes / Next Gate Prerequisites

- **Next gate:** Stage B — apply the guard + doc-comment changes in `src/core/jupPredict.ts`; add 2-signer helper and three/four focused tests in `tests/jupPredict.test.ts`; re-pin the protected hash and add `jupPredict.ts` to `UNCOMMITTED_AUTHORIZED` in `tests/jupPredict.bots.test.ts`.
- Must run `bun run typecheck`, `bun test tests/jupPredict.test.ts`, `bun test tests/jupPredict.bots.test.ts`, and full `bun test`; report counts and `git diff --stat`.
- No commit/push/deploy/live operation authorized.
- Do not weaken any existing guard test or the protected-hash length assertion.
