# Platform Admission → Completion Evidence Hostile Audit

- Evidence ID: MB-SEC-ADMISSION-COMPLETION-002
- Snapshot: 2026-12-07
- Repository: `mohammadrezayaghoobi123-dev/Chat-gpt`
- PR: #610
- Exact audited head: `3ca29a4fd70d7629361181d98d813ba23b7c8a4b`
- Status: **Hostile findings recorded; remediation not yet implemented**
- Safety: isolated Draft branch only; no Main update, merge, deployment, live migration, secrets, or Cloudflare mutation.

## 1. Scope and method

Reviewed the exact-head source for:
- `orchestrator-admission.js`: Scheduler Assertion + TenantDirectory Receipt verification and final Admission Grant construction.
- `orchestrator-ledger.js`: Admission Grant verification, `beginCompletionReview`, `submitCompletionReview`, receipt persistence, Task transition and Outbox read-back.
- `platform-admission-issuer.test.js`, `platform-admission-proof-fixture.js`, and `orchestrator-ledger-review-lease.test.js`.

This is a source-level hostile audit. No live artifact backend or production signer runtime was accessed.

## 2. Finding A — caller-controlled proof verification time

**Severity: High until the production call boundary is proven trusted.**

In `verifyPlatformAdmissionProofs(proofs, expected)`, verification time is selected from `proofs.nowMs ?? expected.nowMs`. The proof envelope therefore carries its own clock input. The function verifies Scheduler and Directory signatures and their validity windows against that value.

The tests exercise expired proofs by advancing `proofs.nowMs`, but do not establish that the production Platform Admission Signer obtains time from a trusted host clock and refuses caller overrides.

A signer that accepts an untrusted future `nowMs` could evaluate a not-yet-valid Scheduler/Directory proof as valid. The final Ledger does enforce the Admission Grant's own `iat`/`exp`, and the Grant expiry is bounded by both proof expiries; this reduces replay exposure but does not prove that the underlying proof was valid at the real issuance time.

**Required repair / proof:**
1. Remove caller authority over verification time from the production API.
2. Sample trusted signer host time internally (or accept an injected clock only through a non-production test seam).
3. Ensure `expected.issuedAt` and proof validity are checked against that trusted time.
4. Add a regression test where proofs are future-dated and the caller attempts to pass a future timestamp; issuance must fail.
5. Demonstrate the production signer call site and its trust boundary. The PR's changed-file set contains the verifier and test fixture, but does not itself demonstrate a deployable signer runtime or authenticated invocation boundary.

## 3. Finding B — Completion Evidence Digest is not independently verified

**Severity: Critical for any claim that COMPLETED means independently verified artifact evidence.**

At `beginCompletionReview`, the Ledger accepts `evidenceDigest` as an input, validates its hash syntax, and persists it in the Review Request and Outbox. The reviewed method does not retrieve artifact bytes, verify object identity/version, or independently recompute the digest.

At `submitCompletionReview`, the Ledger verifies that the Reviewer Assertion binds to the same `evidenceDigest`, and persists the digest in the immutable Completion Review Receipt. The persistence read-back confirms the stored digest equals the request digest. It does not confirm that the digest corresponds to bytes independently retrieved from an artifact store.

Thus, the current chain proves:
- Worker supplied a syntactically valid digest;
- Reviewer Assertion is scoped to that digest;
- Request, receipt, task transition and Outbox agree on that digest.

It does **not** prove:
- the artifact exists;
- the artifact was read back from an authoritative store;
- the bytes hash to the supplied digest;
- the artifact is immutable/version-pinned;
- the artifact is bound to the exact commit and tenant/project scope at retrieval time.

**Required repair / proof:**
1. Define an immutable evidence manifest containing tenant, project, task, commit SHA, artifact locator, immutable object version, byte length, media type, digest algorithm, digest, and manifest version.
2. Resolve and read back the artifact through an authoritative storage adapter; do not accept a worker-supplied digest as proof of content.
3. Recompute digest over the retrieved bytes and compare exact byte length and immutable object version.
4. Bind the verified manifest digest and read-back receipt into the Review Request, Reviewer Assertion, Completion Review Receipt, Task transition evidence and Outbox.
5. Fail closed if storage adapter, object version, byte read-back, digest comparison, or tenant scope cannot be verified.
6. Add adversarial tests for missing object, altered bytes, wrong object version, cross-tenant locator, oversized artifact, digest mismatch, and storage read failure.

## 4. Finding C — reviewer acceptance criteria are structurally checked, not policy-resolved

The submission path requires non-empty `acceptance.criteria` entries and checks that every supplied entry has `passed === true`. The inspected code does not establish that each criterion identifier belongs to an authoritative, versioned acceptance policy or that the criteria set is complete for the task's policy version.

A reviewer-signed report is not, by itself, evidence that the required policy criteria were all evaluated.

**Required repair / proof:** bind criteria to a canonical policy document/version and require exact required criterion IDs, no duplicates or unknown IDs, plus evidence references for each criterion. Unknown policy state must not authorize `COMPLETED`.

## 5. Safe outcome interpretation

Until Finding B and Finding C are closed:
- `COMPLETED` is a workflow state resulting from an authenticated Reviewer decision and a persisted digest binding.
- It must not be described as independently verified artifact completion.
- `PROVISIONALLY_SUPPORTED` must remain governed by the explicit provisional policy switch and must not silently upgrade evidence confidence.
- `UNKNOWN`, `DISPUTED`, and `REJECTED` remain distinct outcomes.

## 6. Required atomic work sequence

A1. Identify the authoritative artifact backend and its existing connector/adapter contract; do not invent a storage provider or locator scheme.

A2. Define the Evidence Manifest and trusted byte-read-back interface.

A3. Write RED-first tests for missing/altered/cross-tenant/version-mismatched artifacts and policy-criteria substitution.

A4. Implement a read-back verifier and immutable evidence receipt; bind it atomically to the review request and final receipt.

A5. Re-run Completion Review, Tenant isolation, Lease fencing, Membership revocation, Outbox atomicity, Admission and migration suites on one exact SHA.

A6. Re-run Full History Secret Scan and hostile review. Keep PR Draft; no Main, merge, deployment or live migration.

## 7. Explicit non-claims

No artifact backend was queried in this audit. No artifact byte-read-back is claimed. No production Platform Admission signer runtime was demonstrated by the PR's changed files. No live tenant identity propagation or Staging runtime parity is claimed.
