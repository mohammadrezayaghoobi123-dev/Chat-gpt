# Architecture Overlap Revalidation 03 — Admission, Completion Evidence and Runtime Authority

- Document ID: MB-AUDIT-ARCH-OVERLAP-003
- Snapshot date: 2026-12-07
- Status: Source-pinned contract audit; not a merge or release approval
- Scope: Chat-gpt PR #605 current parent, PR #608 candidate, Platform Admission, Completion Evidence, Orchestrator Ledger and TenantDirectory
- Historical snapshots 01 and 02 are retained. This document supersedes their time-sensitive current-parent values where noted.

## 1. Latest branch state

| Item | Exact SHA | State |
|---|---|---|
| PR #605 base | `5525cd44979b67fc42a3a74575f8a8181c4cd954` | Main base |
| PR #605 current head | `8cf79c819fac274dbcc10c9c0c3302b89032dd8f` | Open/Draft |
| PR #608 candidate head | `a41ff5ddc838ec29b89312198a7066c3091adc9e` | Open/Draft |
| PR #608 recorded base | `971f5b0216756d11b21d512471659a5b764119fa` | Stale |
| Common merge base | `548ceebd8eaa0e60177f4b72d786597c76517d61` | Divergence anchor |
| PR #606 audit head | `8573ee6d0bc521335564d6806448fbbef24d5db9` | Open/Draft, docs-only |

Direct comparison of current #605 head to #608 head: **77 ahead / 62 behind**, status `diverged`. From the common merge base, current #605 has 62 commits and 23 changed paths; #608 has 77 commits and 44 changed paths. Eight changed paths overlap (table in Section 3).

### 1.1 Latest #605 candidate checks

The latest #605 commit is `8cf79c819fac274dbcc10c9c0c3302b89032dd8f`, titled `refactor(ledger): express renewal receipt schema as static SQL template`. Its diff changes the SQL table declaration from concatenated string literals to a static template literal; the schema columns and constraints are preserved in the diff.

| Workflow | Run | Exact-head result |
|---|---:|---|
| Cloud Engineering Connector CI | `47791611969` | SUCCESS; test job SUCCESS |
| Gitleaks Allowlist Integrity | `47791612444` | SUCCESS |
| Full History Secret Scan | `47791612018` | IN_PROGRESS at this snapshot |

The Connector CI `post-deploy-staging-smoke` job is SKIPPED. Thus the current source/test candidate has green Connector CI and allowlist integrity, but Full History and Staging acceptance are not complete at this snapshot.

## 2. Lease-renewal authority chain — current parent versus candidate

The current parent PR #605 has a complete source-level chain for a Directory-authorized Lease renewal:

```text
Worker identity assertion
  operation = reserveLeaseRenewal
  claims = tenant + project + task
           + leaseRenewalReservationId + requestDigest
       |
       v
TenantDirectory adapter
  tenant-bound leaseRenewalStore.reserveLeaseRenewal()
       |
       v
TenantDirectory Durable Object
  immutable reservation table + guards
  membership/revocation ordering
  exact retry / digest / reservation ID checks
       |
       v
Directory-signed Lease-renewal Permit
       |
       v
Orchestrator Ledger
  verifyLeaseRenewalPermit()
  atomically extend Lease + insert immutable receipt
  schema migration v26 + four integrity triggers
```

At current parent #605 head `8cf79c8...`:

- `orchestrator-worker-identity.js`, blob `90ee12e74c65078651c5448a5c3b88752d796d07`: allow-lists `reserveLeaseRenewal` and verifies/signs a dedicated claim profile including `leaseRenewalReservationId` and `requestDigest`.
- `identity/tenant-directory-adapter.js`, blob `376febe86a92ba516ae5ee2271e6785e234f2a02`: exposes a Tenant-bound `leaseRenewalStore.reserveLeaseRenewal`.
- `identity/tenant-directory.js`, blob `15c6546101ae27a5cde6cf5cdbb145ef0fb9ba83`: persists immutable Lease-renewal reservations, validates exact-retry and revocation ordering, and issues the permit after the authorization decision.
- `orchestrator-execution-permit.js`, blob `3b4b62b4473e6d5ad7d9fd13d12c5edb96e84aec`: exports `verifyLeaseRenewalPermit`.
- `orchestrator-ledger.js`, blob `f43f7033c7050253f4d7594d4c41ab906e479afe`: imports and calls `verifyLeaseRenewalPermit`, defines `orchestrator_lease_renewal_receipts`, applies schema migration v26, enforces four integrity triggers, and consumes the permit in the Lease renewal transaction.
- `tenant-directory-lease-renewal-reservation.test.js`, blob `12a8c46ec4925ef70a632362defcfb1b7f9a8554`: verifies immutable reservation, replay, revocation ordering, ID substitution and operation-ID reuse.

At PR #608 head `a41ff5dd...`, the corresponding blobs show:

- Worker identity `d7f237e2b42f745833b6dee66959127bf144ee4f`: no `reserveLeaseRenewal` operation or reservation claim profile.
- TenantDirectory adapter `692e35fcc73a1a1334b6f2290d957ef1dc819d1f`: no `leaseRenewalStore`.
- TenantDirectory `3eba10769c12b97c6067a4367be41263f39bae27`: no reservation table/guard/handler.
- Execution-permit module `13f78a0e0aba9ae28edb2764005a80488bb5c5f3`: no `verifyLeaseRenewalPermit` export.
- Ledger `ee5a8e1a6417bd29e021e4caa8afbeb5e63e299a`: no import/call to `verifyLeaseRenewalPermit`, no schema-v26 `orchestrator_lease_renewal_receipts` table or guards.
- The current parent reservation test file is absent from the candidate's exact tree.

This is not a single missing helper. The candidate omits the reservation/permit/consumption contract across **five boundaries**: Worker identity, adapter, TenantDirectory, permit verifier, and Ledger persistence/transaction. Merging #608 without restoring the parent contract would remove a complete authorization chain.

## 3. Shared changed Ledger paths

| Shared path | Current parent changes from merge base | Candidate changes from merge base |
|---|---:|---:|
| `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-admission.test.js` | 2 | 222 |
| `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-clock-highwater.test.js` | 2 | 2 |
| `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-execution-start.test.js` | 2 | 2 |
| `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-membership-revocation.test.js` | 4 | 4 |
| `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-readiness.test.js` | 15 | 100 |
| `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-review-lease.test.js` | 2 | 4 |
| `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-tenant-scope-migration.test.js` | 16 | 16 |
| `cloud-engineering-connector/orchestrator-ledger.js` | 646 | 226 |

These are changed-line counts from merge-base comparisons, not commit counts. The Ledger is the largest shared surface and the conflict must be resolved by invariant-level review.

## 4. Platform Admission — real but bounded integration

At candidate #608:

- `orchestrator-admission.js`, blob `81c7abb2005225697ce649cb4f43f9535d43bcce`, provides `verifyPlatformAdmissionProofs`, `createTaskAdmissionGrant`, and `verifyTaskAdmissionGrant`.
- The verifier validates distinct trusted Scheduler and TenantDirectory key material; binds the Scheduler assertion to `tenantId`, `projectId`, `taskId`, `admissionId` and request digest; binds the Directory decision to principal, Tenant/project, action, resource/task digests, membership ID/version, policy epoch/rule version and decision ID; and limits grant expiry to the source proof expiries.
- The admission signer rejects reuse of the Scheduler/Directory public-key material.
- `orchestrator-ledger.js`, blob `ee5a8e1a6417bd29e021e4caa8afbeb5e63e299a`, invokes `verifyTaskAdmissionGrant` during Task admission and binds claims to the normalized Task, idempotency digest, admission ID, trusted keyset and request digest.

Disposition: **source-level cryptographic integration exists** for Platform Admission → Ledger. This does not prove a deployed scheduler, live key bindings, an end-to-end Task execution, or Staging.

## 5. Completion Evidence — signature binding is not artifact read-back

At candidate #608:

- `orchestrator-completion-evidence.js`, blob `e1fddf387a6486943ab4eec3d32cbde20a855f0c`, exports `verifyCompletionEvidence`.
- It validates exact claim fields, purpose and audience, Tenant/project/task/review-request binding, issuer/key ID, signed canonical payload, Ed25519 signature, time window, locator syntax and SHA-256 digest syntax.
- Ledger `submitCompletionReview()` verifies a distinct reviewer assertion and current Tenant membership; checks review request scope, executor/commit/policy/challenge fields; verifies the evidence attestation; and compares `source.contentDigest` with the stored review request's `evidence_digest` before inserting the completion receipt.
- The verifier returns the signed `source.locator` and `contentDigest`; neither it nor the inspected `submitCompletionReview()` path fetches the locator and recomputes a digest from the actual artifact bytes.

Therefore the evidence established by the code is **signed attestation + scope + digest consistency with a stored request**, not independent byte-level artifact verification. A compromised/misconfigured evidence issuer or a wrong object behind a locator is not disproven by merely comparing two copies of the same asserted digest.

Still unestablished in the inspected end-to-end path:

1. A trusted immutable Artifact Registry contract binding locator to object version/tenant/task.
2. Storage read-back of actual bytes and recomputation of SHA-256 against the attested digest.
3. An independent verifier which obtains the bytes independently and evaluates evidence/claim support.
4. Durable evidence of the read-back and verifier result in the Ledger receipt, including verifier identity/version and failure/UNKNOWN semantics.

This is a P0 architecture acceptance gap for treating Completion Evidence as independent proof. Do not weaken the existing reviewer/membership/attestation checks; add the read-back and independent-verification layer as an explicit contract.

## 6. Hostile conclusion and acceptance gates

| Claim | Falsification evidence | Disposition |
|---|---|---|
| “#608 is a safe successor to latest #605.” | 77 ahead / 62 behind, eight shared paths, and five missing Lease-renewal source boundaries. | REJECTED |
| “Lease renewal is fully represented in #608.” | No renewal-specific assertion claims, adapter, TenantDirectory handler, permit verifier, Ledger table/trigger/transaction. | REJECTED |
| “Platform Admission is only documentation.” | Signed proof verifier and Ledger Grant verification call sites exist. | REJECTED; source integration present, runtime not proven |
| “Completion Evidence means artifact bytes were independently checked.” | The inspected code verifies signed metadata and digest equality but does not retrieve `source.locator` or hash bytes. | NOT ESTABLISHED |
| “A green Connector CI proves the feature is deployed.” | Staging smoke is skipped; Full History is still running at this snapshot. | REJECTED |

## 7. Next atomic engineering sequence

1. Preserve PR #605 head `8cf79c8...` as the current parent snapshot while its Full History result is pending.
2. Keep PR #608 Open/Draft and do not resolve eight Ledger overlaps mechanically.
3. Create an isolated integration branch from the eventual accepted exact parent. Reapply #608 Platform Admission and Completion Evidence behavior while retaining the complete five-boundary Lease-renewal chain.
4. Build a contract matrix with positive and negative tests for wrong Tenant/project/task, untrusted key, key reuse, expired proof, changed request digest, stale membership version/epoch, replay, revocation-first, reservation-first, stale Lease generation and duplicate permit consumption.
5. For Completion Evidence, specify and implement: immutable object version + tenant/task scope; storage read-back; digest recomputation; independent verifier identity/version; durable verifier receipt; failure/UNKNOWN recovery.
6. Re-run all exact-SHA tests, Full History and allowlist scans. Run Staging smoke only after the actual Worker/key bindings are deployed and verified.
7. Update the capability registry only when code, test, cross-service, artifact read-back, independent verification and (where operational) Staging evidence all pass.

## 8. Change boundary

This document is an audit artifact only. It changes no PR #605/#608 runtime source, tests, branch pointers, database, migrations, API contract, secret, Cloudflare resource, Main, Production or deployment. It authorizes no merge.
