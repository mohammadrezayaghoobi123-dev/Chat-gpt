# Architecture and Overlap Revalidation 02 — Current Parent and Missing Lease-Renewal Contract

- Document ID: MB-AUDIT-ARCH-OVERLAP-002
- Snapshot date: 2026-12-07
- Status: Source-pinned hostile revalidation; not a merge or release approval
- Scope: Chat-gpt PR #605, PR #608, and PR #606 audit branch
- Supersedes only the time-sensitive PR #605 / #608 comparison in A1/A2 report snapshot 01; prior snapshot is retained as historical evidence.

## 1. Current exact refs

| Item | Exact ref | State / result |
|---|---|---|
| PR #605 base | `5525cd44979b67fc42a3a74575f8a8181c4cd954` | Main base of the open Draft |
| PR #605 current head | `c2593ea5db8e5f8100f4efbe67eacdfbd51d7aff` | Open/Draft; latest parent branch tip |
| PR #608 recorded base | `971f5b0216756d11b21d512471659a5b764119fa` | Stale relative to the live PR #605 branch |
| PR #608 head | `a41ff5ddc838ec29b89312198a7066c3091adc9e` | Open/Draft; not current-parent aligned |
| Merge base | `548ceebd8eaa0e60177f4b72d786597c76517d61` | Common ancestor used for direct comparison |
| PR #606 audit head | `626ff784daa57641fa6059a70fc0ddd61b1d550b` | Open/Draft; documentation-only audit branch |

A fresh direct comparison of current PR #605 head `c2593ea5...` against PR #608 head `a41ff5dd...` is **77 commits ahead / 56 commits behind**, status `diverged`. Eight paths remain modified on both sides. GitHub's PR #608 metadata still records its old base SHA; it must not be interpreted as a comparison to the live current parent.

## 2. PR #605 latest change and exact-head verification

The latest PR #605 commit is narrowly scoped:

- Commit: `c2593ea5db8e5f8100f4efbe67eacdfbd51d7aff`
- Message: `fix(tenant-directory): restore signer binding helper implementation`
- File: `cloud-engineering-connector/identity/tenant-directory.js`
- Change: `#executionSigningService()` no longer recursively calls itself. It reads `ADMISSION_SIGNER`, `TENANT_DIRECTORY_SIGNER_AUTH_KEYS` and `TENANT_DIRECTORY_SIGNER_AUTH_ACTIVE_KID` from the Durable Object environment, validates availability, and fails closed with `EXECUTION_START_SIGNER_UNAVAILABLE` when the signer is not configured.

Exact-head workflow results for `c2593ea5...`:

| Workflow | Run | Conclusion |
|---|---:|---|
| Cloud Engineering Connector CI | `47790269705` | SUCCESS |
| Full History Secret Scan | `47790269742` | SUCCESS |
| Gitleaks Allowlist Integrity | `47790269741` | SUCCESS |

The Connector CI run's `test` job succeeded; `post-deploy-staging-smoke` was SKIPPED. This is candidate CI evidence, not proof of a deployed signer binding, live Lease renewal, or Staging execution.

## 3. PR #608 missing-parent contract — source-level root cause

The previous A1/A2 report correctly identified four failing tests but left the cause broad. The source comparison now isolates the primary incompatibility.

### 3.1 Required contract in current parent PR #605

At PR #605 head `c2593ea5...`:

1. `cloud-engineering-connector/orchestrator-worker-identity.js`, blob `90ee12e74c65078651c5448a5c3b88752d796d07`:
   - `AGENT_OPERATIONS` includes `reserveLeaseRenewal`.
   - `LEASE_RENEWAL_RESERVATION_AGENT_CLAIM_KEYS` binds both `leaseRenewalReservationId` and `requestDigest`.
   - Assertion verification has a dedicated claim-key profile for lease-renewal reservations.
   - Assertion creation validates `requestDigest` and `leaseRenewalReservationId` and signs both into the short-lived Worker assertion.

2. `cloud-engineering-connector/identity/tenant-directory-adapter.js`, blob `376febe86a92ba516ae5ee2271e6785e234f2a02`:
   - Exposes `leaseRenewalStore.reserveLeaseRenewal(input)`.
   - Checks the bound Tenant before forwarding to the TenantDirectory stub.

3. `cloud-engineering-connector/identity/tenant-directory.js`, blob `15c6546101ae27a5cde6cf5cdbb145ef0fb9ba83`:
   - Defines immutable reservation storage, indexes and SQLite guards.
   - Implements `reserveLeaseRenewal(input)`.
   - Validates Tenant, principal, membership, task/Lease snapshot, request digest, Worker assertion and expiry.
   - Preserves exact-replay recovery while rejecting changed reservation content and new post-revocation reservations.

4. `cloud-engineering-connector/cloudflare-test/tenant-directory-lease-renewal-reservation.test.js`, blob `12a8c46ec4925ef70a632362defcfb1b7f9a8554`:
   - Exercises immutable reservation, exact replay, revocation ordering, reservation-ID substitution and operation-ID reuse.

### 3.2 Same paths in PR #608 candidate

At PR #608 head `a41ff5dd...`:

- `orchestrator-worker-identity.js`, blob `d7f237e2b42f745833b6dee66959127bf144ee4f`: `AGENT_OPERATIONS` does **not** contain `reserveLeaseRenewal`; there is no dedicated claim-key profile or reservation-ID claim validation/signing.
- `tenant-directory-adapter.js`, blob `692e35fcc73a1a1334b6f2290d957ef1dc819d1f`: no `leaseRenewalStore` adapter method.
- `identity/tenant-directory.js`, blob `3eba10769c12b97c6067a4367be41263f39bae27`: no reservation TTL/table/guard or `reserveLeaseRenewal` handler.
- Candidate Git tree does not contain `tenant-directory-lease-renewal-reservation.test.js`; the current PR #605 parent tree does.

### 3.3 Test failure attribution

PR #608 exact-head Connector CI run `47778452471`, job `146491310867`, executed Node 259/259 and Vitest 345/349. The four failing tests were reported in the Lease-renewal reservation suite.

Three failures terminate while `makeRenewalInput()` tries to mint the Worker assertion for operation `reserveLeaseRenewal`. This is directly explained by the stale candidate's Worker assertion contract: the operation is not allow-listed and the reservation-specific claims are absent. The generic `AUTHENTICATED_WORKER_REQUIRED` error is therefore expected from that candidate source.

A fourth failure reports `TENANT_AUTHORIZATION_TRANSITION_REJECTED` in the membership-revocation ordering path. The current source comparison confirms the candidate carries an older TenantDirectory/worker contract, but the available log/source evidence does not isolate this fourth exception to one exact statement. It remains a separate unresolved integration failure; do not mark it fixed by attributing it to the three assertion failures.

Important test-context boundary: `.github/workflows/connector-ci.yml` uses the normal pull-request checkout and runs `npm test`; the run is PR integration-context evidence, not a bespoke test invocation restricted to the candidate branch tree. The missing renewal reservation suite is present in the current parent and absent from the candidate tree. The CI result therefore reveals a compatibility gap at the PR boundary, not a claim that the candidate's standalone tree contains that test file.

## 4. Eight shared changed paths remain

| Shared path | Parent-side changes | Candidate-side changes |
|---|---:|---:|
| `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-admission.test.js` | 2 | 222 |
| `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-clock-highwater.test.js` | 2 | 2 |
| `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-execution-start.test.js` | 2 | 2 |
| `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-membership-revocation.test.js` | 4 | 4 |
| `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-readiness.test.js` | 15 | 100 |
| `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-review-lease.test.js` | 2 | 4 |
| `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-tenant-scope-migration.test.js` | 16 | 16 |
| `cloud-engineering-connector/orchestrator-ledger.js` | 574 | 226 |

These values are changed-line counts from direct merge-base comparisons, not commit counts. The source conflict is material because both branches change the Ledger and its admission, readiness, revocation and migration tests.

## 5. Current PR #606 Full History outcome

On PR #606 audit head `626ff784...`, Full History Secret Scan run `47790494261`, job `146531258781`, completed **FAILED_CLOSED**:

- Gitleaks scanned approximately 23.18 MB.
- It reported eight historical `generic-api-key` coordinates, with zero malformed or truncated diagnostics.
- The eight coordinates are: one code identifier (`CLAIM_KEYS_V2`) in the historical TenantDirectory signer-assertion source; one historical project-state audit line; three test-policy metadata lines; and three synthetic scheduler-test literals.
- Direct source inspection of the newly reported signer-assertion line shows `CLAIM_KEYS_V2` is a code identifier, not a credential. Existing audit evidence classifies the other historical coordinates as source/test metadata or Git metadata; no live credential value has been established.
- The scanner still exits with code 2 because its policy requires a clean baseline. The source classification does not convert the result to PASS and does not justify a broad allowlist or weakening the scanner.

This is the latest exact-head result for the audit branch. It supersedes the older seven-finding snapshot recorded before the additional code-identifier coordinate was surfaced.

## 6. Required integration disposition

1. Keep PR #608 Open/Draft. Do not merge it or resolve it through a mechanical rebase.
2. Build a fresh isolated integration candidate whose base is exactly PR #605 head `c2593ea5...`.
3. Preserve the current-parent Lease-renewal contract in full: Worker assertion operation + claims, adapter method, TenantDirectory reservation schema/guards/handler, and negative/replay tests.
4. Reapply PR #608 completion-evidence and Platform Admission changes in small dependency-ordered units. Reconcile all eight shared Ledger paths by invariant, not by conflict-marker choice.
5. Reproduce the three assertion failures as red tests before repair; add direct assertion verification tests for the reservation ID, request digest, operation allow-list and wrong-Tenant/wrong-task cases.
6. Isolate the fourth `TENANT_AUTHORIZATION_TRANSITION_REJECTED` failure separately. Keep revocation serialization and transition authentication intact; do not weaken either to gain a green result.
7. Run all Connector, TenantDirectory, Ledger, migration, concurrency, recovery, Gitleaks and Full History checks on one exact candidate SHA. Record skipped Staging jobs separately.
8. Require Staging smoke with actual configured Worker bindings, key material and verified identity before any operational acceptance.

## 7. Change boundary

This revalidation changes documentation and evidence records on PR #606's isolated audit branch only. It does not modify PR #605 or PR #608 source, tests, branch pointers, API/data contracts, database schema, secrets, Cloudflare resources, Main, Production or deployment. It does not authorize any merge.
