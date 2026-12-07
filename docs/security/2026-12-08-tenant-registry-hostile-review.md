# Tenant Registry Hostile Review and RED Test Contract

Date: 2026-12-08
Reviewed source: 7ce3a019b1906d729fb6c335df83a1ec3cdbf53f
Related change: PR #611, feature/tenant-directory-control-plane-20261207
Status: Review artifact only; no runtime implementation or deployment authorization.

## 1. Scope and evidence boundary

This review examines the proposed design in docs/architecture/2026-12-07-tenant-registry-design.md against the existing TenantDirectory and OrchestratorLedger implementation at the exact reviewed source SHA.

The current implementation contains useful precedents that should be reused as patterns, not copied blindly:

- TenantDirectory.reserveLeaseRenewal persists immutable reservations and returns the original result for an exact retry.
- OrchestratorLedger.consumeWorkerAssertion records assertion JTI consumption transactionally and rejects a previously consumed JTI.
- OrchestratorLedger.applyMembershipRevocationFence binds a stable transition ID to a semantic payload digest and returns the existing immutable receipt for an exact semantic replay, including when a fresh assertion is used.
- TenantDirectory.beginMembershipRevocation rejects reuse of a transition ID for a different tenant, principal, or expected membership version.
- Existing Ledger tests cover replay, payload substitution, concurrent lease transitions, and rollback of assertion consumption when the enclosing transaction aborts.

These precedents correct an over-broad interpretation that the repository has no replay or idempotency patterns. The gap is narrower: the proposed TenantRegistry has not yet defined its own equivalent transactional mutation and dispatch protocols.

No TenantRegistry runtime, Cron scheduler, registry binding, operator key, tenant inventory, or Staging operation exists in this change.

## 2. Findings

### B9-HR-01 — Suspension/retirement versus dispatch has no defined linearization protocol

Severity: High architectural risk  
Evidence: The design requires a current eligibility re-read immediately before dispatch, but Registry mutation and the external TenantDirectory call are separate operations and Durable Object transaction domains.

A re-read narrows the race window but does not close it. A tenant can be suspended after the re-read and before the remote request is accepted. A signed permit alone does not eliminate this race if the permit can be consumed after suspension.

Required design decision:

1. Introduce a Registry-owned dispatch-intent/permit record with a unique operation ID, tenant ID, lifecycle revision, policy version, issuance time, expiry, and one-time permit ID.
2. Serialize permit issuance and the transition to suspending in the Registry authority.
3. Suspending blocks new permit issuance. Already-issued permits are explicitly tracked as in-flight and must be acknowledged, completed, cancelled, or reconciled as unknown.
4. Define when suspension becomes effective. Recommended semantics: it becomes suspended only after all permits issued before the suspension fence are terminal or explicitly reconciled. If product semantics require immediate suspension, document that already-issued work may still start and cannot be claimed cancelled.
5. The downstream caller validates the permit immediately before the call and reports a durable operation receipt. A timeout is unknown, not proof that no call occurred.

A lease expiry alone is not proof that a remote call did not start. Do not silently release an unknown permit and issue a second logical operation.

### B9-HR-02 — Snapshot pagination is underspecified

Severity: High  
Evidence: The design binds cursors to a snapshot_revision, but does not specify how historical record state is retained across pages while registry rows are concurrently updated.

A revision number without as-of query semantics or a materialized snapshot does not provide a stable snapshot.

Required design decision: Select exactly one v1 strategy before implementation:

- Versioned history: append-only tenant state versions keyed by tenant ID and registry revision; enumerate the latest version at or before the snapshot revision.
- Materialized snapshot manifest: create a bounded, immutable manifest of eligible tenant IDs for one snapshot and paginate only that manifest.

The manifest approach is simpler to reason about at the proposed 500-record ceiling, but requires atomic snapshot creation, capacity accounting, retention/expiry, cleanup, and crash recovery. The versioned-history approach has more query and migration complexity but supports audit and as-of reconstruction.

The cursor must authenticate the snapshot identifier, last ordered tenant ID, page size, filter version, and tenant/environment scope. A cursor must never silently switch to a newer snapshot.

### B9-HR-03 — Registry assertion replay and mutation atomicity need an explicit contract

Severity: High  
Evidence: Existing Ledger code already provides a strong local pattern: consume JTI inside the same transaction as the protected mutation, while semantic business retries are resolved by a stable operation ID and payload digest.

Required design decision: TenantRegistry must atomically:
- validate assertion issuer, audience, operation, actor, target tenant, expected revision, key ID, time bounds, and canonical request digest;
- reject a previously consumed JTI;
- persist the JTI consumption, mutation, and append-only event in one transaction;
- bind a stable change_id to the canonical semantic payload digest;
- return the prior mutation result only for an exact semantic retry; reject changed payload under the same change ID.

Do not make an assertion single-use by storing its JTI in a separate non-transactional call. Do not treat a fresh signature as a new business operation when the semantic operation ID and digest are unchanged.

### B9-HR-04 — Provisioning digest does not prove provisioning authority or truth

Severity: High  
Evidence: The design requires a provisioning_evidence_digest, but a digest only commits to bytes; it does not authenticate who produced them or whether the underlying checks were authoritative.

Required design decision: Define a typed, environment-bound provisioning attestation. It must identify the issuer, audience, tenant ID, exact environment, namespace/binding identity, policy version, issue/expiry time, unique evidence ID, and digest of the evidence payload. The Registry verifies the attestation against a dedicated trust policy. A Staging attestation must be rejected by Production and vice versa. Raw secrets and personal data remain excluded.

### B9-HR-05 — Idempotency identity is coupled too tightly to mutable registry revision

Severity: High  
Evidence: The proposed scheduler key is derived from registry revision, tenant ID, and scheduled window. A harmless registry revision change can therefore produce a second key for the same tenant/window logical operation.

Required design decision: Use a stable operation identity independent of the current authorization revision, for example a deterministic key over environment, tenant ID, operation type, and scheduled window (plus a stable scheduler namespace). Bind the current registry revision separately into the dispatch permit as an authorization precondition. A retry reuses the same operation ID; a revision mismatch blocks dispatch but does not create a second logical operation.

Define explicitly whether a completed or unknown operation may be retried in the same window and what authoritative receipt permits that retry.

### B9-HR-06 — Run-state ownership and recovery protocol are not concrete

Severity: High  
Evidence: The design proposes states such as queued, running, completed, retryable_failure, and unknown, but does not identify the authoritative storage owner, uniqueness constraints, transaction boundary, or recovery procedure.

Required design decision: The Registry owns the durable scheduler operation record and enforces uniqueness on the stable operation ID. The record stores the request digest, tenant ID, scheduled window, authorization revision, permit ID, attempt number, state, and evidence/receipt references. It must not store bearer tokens or signed assertions. State transitions are monotonic except for explicitly modelled retry transitions. Recovery must query authoritative downstream receipts before resubmitting an unknown operation.

### B9-HR-07 — Retirement needs a drain/fence protocol

Severity: High  
Evidence: The design says retirement waits until no registry-owned operation is pending/unknown, but does not define how an already-issued permit or a concurrently created operation is prevented from escaping the check.

Required design decision: Retirement enters a non-dispatchable retiring state under the same serialized authority that issues permits. It then drains or reconciles every previously issued permit and operation. The final retired transition is allowed only after a transactional check confirms no non-terminal operation or active permit remains. Tombstone and identity immutability remain permanent.

## 3. RED-before-implementation contract

The following tests are requirements, not claims that executable tests already exist. Each test must be added before its corresponding runtime implementation and observed failing for the intended reason.

| ID | Test | Required assertion |
|---|---|---|
| REG-DSP-01 | suspending_blocks_new_permit_issuance | After the suspension fence commits, no new permit can be issued. |
| REG-DSP-02 | suspension_waits_for_pre_fence_permits | Registry cannot report suspended while a pre-fence permit remains active or unknown. |
| REG-DSP-03 | expired_or_wrong_revision_permit_is_rejected | A permit for another environment, tenant, revision, operation, or expired window is rejected before remote access. |
| REG-DSP-04 | unknown_dispatch_is_not_reissued_as_new_operation | Timeout after dispatch preserves the same operation ID and enters unknown/reconciliation; no second logical dispatch is created. |
| REG-SNP-01 | snapshot_pages_are_stable_during_concurrent_registry_mutation | A page sequence returns exactly the snapshot's ordered members with no omissions or duplicates despite later mutations. |
| REG-SNP-02 | cursor_rejects_snapshot_scope_page_size_and_filter_substitution | Any cursor binding substitution is rejected before enumeration. |
| REG-SNP-03 | expired_snapshot_fails_closed_without_fallback_to_latest | Expired snapshot never silently resumes from current state. |
| REG-AUTH-01 | registry_assertion_jti_is_consumed_atomically_with_mutation | A committed mutation consumes JTI; a rolled-back mutation consumes neither JTI nor event. |
| REG-AUTH-02 | same_change_id_same_digest_returns_original_result | Exact semantic retry returns the original immutable result. |
| REG-AUTH-03 | same_change_id_different_digest_conflicts | Payload substitution cannot reuse a change ID. |
| REG-AUTH-04 | assertion_replay_and_wrong_audience_are_rejected | JTI replay, wrong issuer/audience/operation/actor/tenant, expired assertion, and revoked key fail closed. |
| REG-EVD-01 | provisioning_attestation_is_bound_to_environment_and_tenant | Altered tenant, environment, namespace, policy, issuer, or evidence digest is rejected. |
| REG-EVD-02 | staging_attestation_cannot_enroll_production_tenant | Cross-environment evidence is rejected. |
| REG-IDM-01 | registry_revision_change_does_not_change_window_operation_identity | The same tenant/window maps to one stable operation ID across unrelated registry revisions. |
| REG-IDM-02 | authorization_revision_is_revalidated_without_new_operation_identity | A stale revision blocks dispatch while preserving the original operation ID for reconciliation. |
| REG-RUN-01 | duplicate_scheduler_delivery_creates_one_operation_record | Concurrent duplicate delivery creates one durable operation record and one permit lineage. |
| REG-RUN-02 | crash_after_remote_success_recovers_from_receipt_before_retry | Recovery reads the authoritative receipt and does not repeat the side effect. |
| REG-RET-01 | retirement_fences_new_permits_and_drains_existing_work | No permit after retirement fence; retired state waits for all pre-fence work to be terminal. |
| REG-RET-02 | retired_tenant_identity_is_never_reusable | Re-enrollment or identity mutation fails permanently. |
| REG-AUD-01 | registry_event_log_rejects_update_delete_and_replace | Audit history remains append-only under direct SQL mutation attempts. |

## 4. Atomic implementation sequence after design approval

1. Finalize the Registry state machine and dispatch/suspension semantics. No runtime code.
2. Add schema contract tests and transaction/rollback tests; verify RED.
3. Implement immutable Registry state/event storage and atomic assertion consumption.
4. Implement snapshot strategy and cursor validation.
5. Implement operation ledger, stable idempotency identity, and dispatch permit lifecycle.
6. Implement suspension/retirement fences and recovery from unknown operations.
7. Add provisioning attestation verification and environment-isolation tests.
8. Run focused tests, complete Cloudflare Durable Object suite, static/security checks, and exact-head GitHub Actions.
9. Conduct a hostile review against the threat model and test matrix.
10. Only after separate approval: Staging-only synthetic enrollment, pause, pagination, dispatch, lost-response recovery, and retirement exercise. Cron enablement and deployment remain separate decisions.

Each numbered implementation unit requires its own test-first cycle and reviewable commit. Do not combine Registry runtime and scheduler fan-out into one change.

## 5. Acceptance gates and non-goals

This review does not authorize implementation, tenant enrollment, secret creation, bindings, Cron, Staging mutation, Production mutation, merge, or deployment.

B8 (Gitleaks allowlist necessity) is independent and remains UNKNOWN. This document does not modify Gitleaks configuration, its manifest, or its scan orchestration.

B9 remains DESIGN_CHANGES_REQUIRED until the seven findings above are resolved in the design. Runtime implementation remains blocked until the revised design and implementation plan are approved.

## 6. Source evidence references

Reviewed at 7ce3a019b1906d729fb6c335df83a1ec3cdbf53f:

- cloud-engineering-connector/identity/tenant-directory.js: beginMembershipRevocation, reconcileMembershipRevocations, and reserveLeaseRenewal.
- cloud-engineering-connector/orchestrator-ledger.js: consumeWorkerAssertion, applyMembershipRevocationFence, and getMembershipRevocationReceipt.
- cloud-engineering-connector/cloudflare-test/orchestrator-ledger-membership-revocation.test.js: exact replay, semantic replay, transition-ID payload substitution, JTI reuse, and immutable receipt tests.
- cloud-engineering-connector/cloudflare-test/tenant-directory-lease-renewal-reservation.test.js: immutable reservation, exact retry, permit binding, and mutation guard tests.
- cloud-engineering-connector/cloudflare-test/orchestrator-ledger-lease-concurrency-recovery.test.js: lease races and transaction rollback evidence.
