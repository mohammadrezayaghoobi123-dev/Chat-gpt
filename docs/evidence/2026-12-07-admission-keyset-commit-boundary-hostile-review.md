# Admission Keyset Commit-Boundary Hostile Review

- Evidence ID: MB-SEC-ADMISSION-TOCTOU-001
- Snapshot date: 2026-12-07
- Repository: `mohammadrezayaghoobi123-dev/Chat-gpt`
- Integration PR: #610
- Parent PR: #605
- Status: **Verified on isolated Draft head; not a release or deployment approval**

## 1. Immutable snapshot

| Role | Exact ref |
|---|---|
| PR #605 current parent head | `8cf79c819fac274dbcc10c9c0c3302b89032dd8f` |
| PR #608 candidate head | `a41ff5ddc838ec29b89312198a7066c3091adc9e` |
| PR #610 verified integration head | `3ca29a4fd70d7629361181d98d813ba23b7c8a4b` |
| PR #610 base | `8cf79c819fac274dbcc10c9c0c3302b89032dd8f` |

PR #610 remains Open/Draft and GitHub reports it mergeable. It is 33 commits ahead and zero commits behind its exact PR #605 base. PR #605 and PR #608 remain Open/Draft and were not modified by this work.

## 2. Hostile finding

**Finding MB-SEC-ADMISSION-TOCTOU-001 — verify-only Grace was checked at Preflight but not rechecked at transaction Commit.**

Before the repair, `verifyTaskAdmissionGrant` evaluated whether the signing key was active or within its `verify_only` grace window using the Preflight timestamp. After asynchronous signature verification, `createTask` entered a synchronous Durable Object transaction and rechecked the Grant's `exp` and `iat`, but did not re-evaluate the signing key's status against the effective Commit time.

A Grant could therefore pass the key-status check just before `verifyOnlyUntil`, then be committed after that deadline.

## 3. Falsification evidence

A deterministic regression test was added to force the sequence:

1. The Grant's signing key is `verify_only` and the Preflight timestamp is before its explicit grace deadline.
2. The targeted Admission Grant signature verification is deliberately delayed.
3. The Commit timestamp is consequently after the grace deadline.
4. The test requires rejection before any assertion consumption, Task, Receipt, Outbox, Claim Candidate or keyset-state write.

The first version of the test used a global `Date.now()` mock. CI showed cross-file timing interference in an unrelated Admission Signer test. That harness design was discarded. The final regression test delays only the exact Admission Grant signature by matching its signature bytes; it does not replace the global clock and does not delay unrelated cryptographic operations.

## 4. Atomic repair

The integrated implementation adds:

- `isTaskAdmissionKeyUsableAt(publicKeySet, statusSet, keyId, nowMs)` in `orchestrator-admission.js`. It reuses the strict key-ring/status parser and the same active/verify-only/revoked policy. Invalid or malformed key status fails closed.
- A synchronous call from `OrchestratorLedger.createTask` inside `transactionSync`, using `effectiveNowMs`, after Grant time checks and before keyset-state reconciliation or one-time assertion consumption.
- A rejected key returns `TASK_ADMISSION_INVALID`. No Task, Admission Receipt, Outbox event, Claim Candidate, consumed assertion or keyset-state row is written.

Cryptographic verification remains in the asynchronous Preflight phase. The Commit phase performs only the synchronous time-dependent key-policy check; no asynchronous cryptography was introduced inside the Durable Object transaction.

## 5. Exact-head verification

All listed evidence belongs to the same exact PR #610 head:

`3ca29a4fd70d7629361181d98d813ba23b7c8a4b`

| Control | Result |
|---|---:|
| Vitest files | 42/42 passed |
| Vitest tests | 383/383 passed |
| Node tests | 228/228 passed |
| JavaScript syntax and Wrangler checks | PASS |
| Full History Secret Scan | PASS |
| Staging smoke | SKIPPED — not executed |

GitHub Actions:
- Connector CI run: [47806816787](https://github.com/mohammadrezayaghoobi123-dev/Chat-gpt/actions/runs/47803773548)
- Full History Secret Scan run: [47806816662](https://github.com/mohammadrezayaghoobi123-dev/Chat-gpt/actions/runs/47803773585)

The regression test itself passed on this head. Exact-head workflow evidence was refreshed after the final regression-hook correction.

## 6. Scope and residual risks

This evidence proves the tested Ledger-side time-of-check/time-of-use repair in the isolated integration branch. It does **not** prove that the entire Platform Admission service chain is production-ready.

The candidate PR #608 exposes 53 changed paths relative to its PR base. A path-level comparison shows 15 of those paths represented in the current integration diff and 38 still outside it. This is a review inventory, not a claim that all 38 are approved capabilities ready for blind copying.

Still open for dependency-ordered review/port:
- Platform Admission Scheduler and bounded intent queue;
- Platform Admission Signer and Directory Policy Signer services, their distinct trust domains and service bindings;
- Completion Evidence verifier and Review Submission path;
- root Worker routing, child Wrangler bindings, deployment profiles and test infrastructure;
- cross-repository authenticated Tenant identity and runtime/semantic-search contracts;
- full Task → execution → artifact read-back → independent verification → Ledger settlement proof.

## 7. Safety boundary

- No Main update or merge was performed.
- No Production or Staging deployment was performed.
- No live database, Durable Object, secret or Cloudflare setting was modified.
- Staging smoke was skipped by the workflow and remains an explicit unknown.
- PR #610 remains Draft; this evidence does not authorize release, migration or deployment.


## 7. Exact-head correction

This evidence document was refreshed on 2026-12-07 after the final test-hook correction. The verified head is `3ca29a4fd70d7629361181d98d813ba23b7c8a4b`; Vitest reports 42 files and 383 tests passed, Node reports 228/228, Cloud Engineering Connector CI run #6085 and Full History Secret Scan run #9640 both succeeded. Staging smoke remains skipped.
