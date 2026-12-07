# Tenant Registry v1 — Engineered Design Contract

Date: 2026-12-08  
Parent design: docs/architecture/2026-12-07-tenant-registry-design.md  
Prior hostile review: docs/security/2026-12-08-tenant-registry-hostile-review.md  
Reviewed implementation baseline: 7ce3a019b1906d729fb6c335df83a1ec3cdbf53f  
Status: Engineered design candidate; hostile review of this revision is a separate required phase. No runtime implementation or deployment authorization.

## 1. Purpose, scope, and evidence boundary

TenantRegistry is a proposed environment-isolated control-plane authority for explicit tenant enrollment, lifecycle, bounded enumeration, and scheduled reconciliation authorization. It is not a tenant-membership store and does not replace TenantDirectory or OrchestratorLedger.

The reviewed source contains relevant implementation precedents:
- OrchestratorLedger uses Durable Object SQLite transactions through transactionSync for assertion JTI consumption, semantic idempotency, durable operation records, and outbox-style recovery.
- TenantDirectory persists immutable reservations and uses signed, short-lived, operation-bound permits.
- Existing Ledger and Directory code demonstrates local transaction guarantees only. It does not provide a cross-DO ACID transaction.

The proposed Registry is not present at the reviewed SHA. The following contract is normative for a future implementation proposal, not a statement of existing capability.

In scope:
- One Registry Durable Object per environment as the sole tenant catalog and lifecycle authority.
- Privileged, assertion-authorized enrollment and lifecycle mutations.
- Immutable bounded snapshots and authenticated pagination.
- Durable per-tenant scheduled-operation identity, permit lineage, outbox, and recovery state.
- A downstream acceptance protocol at the TenantDirectory boundary.
- Provisioning attestation verification under a separate trust purpose.

Out of scope:
- Tenant membership creation, suspension, or revocation.
- Guessing/discovering tenants by probing Durable Object IDs.
- Cross-DO transactions or claims of exactly-once network delivery.
- Cron enablement, automatic global fan-out, real tenant enrollment, Staging/Production mutation, secret provisioning, merge, or deployment.
- Replacing the existing explicit TenantDirectory control allowlist in this change.

## 2. Architectural choices and selected v1 approach

Three approaches were considered:

| Concern | Option A | Option B | V1 selection |
|---|---|---|---|
| Snapshot consistency | Revisioned history/as-of queries | Materialized immutable manifest | B |
| Dispatch control | Re-read current state only | Registry permit plus downstream durable acceptance | B |
| Retry model | New operation on retry | Stable operation ID with attempt/permit lineage | B |
| Audit | Mutable current-state log | Transactional append-only event ledger | B |

Option B is selected because the initial catalog is explicitly bounded to 500 records and the repository already uses Durable Object SQLite transactions and immutable reservation patterns. This is a conservative v1 choice, not a scale claim. Reconsider versioned history or sharding only after measured capacity evidence and a separately reviewed migration.

## 3. Authority, environment isolation, and storage boundary

Deploy one TenantRegistry Durable Object namespace per environment. Production and Staging must have distinct bindings, storage, assertion keys, permit keys, attestation trust roots, and migration state. Environment is an immutable field in every tenant, snapshot, operation, permit, and receipt binding.

The Registry Durable Object is the only authority allowed to:
- create or mutate tenant catalog records;
- allocate registry revisions;
- issue dispatch permits;
- create stable operation records;
- fence new permits for tenant suspension, retirement, or global pause;
- decide whether a run can progress from Registry-owned evidence.

All Registry mutation, permit issuance, and outbox creation must be serialized inside one synchronous SQLite transaction in that Durable Object. No network request, signer RPC, TenantDirectory call, or other await may occur inside the transaction. Perform cryptographic verification before entering the transaction, then revalidate time-sensitive claims and expected revision inside the transaction before committing.

The Registry must not store bearer credentials, private keys, raw signed assertions, raw provisioning documents, or personal data. Store only bounded identifiers, canonical payload digests, key IDs, policy versions, and non-secret evidence references.

Initial hard bounds:
- 500 tenant records per environment.
- 50 records maximum per page.
- 8 unexpired snapshots maximum per environment.
- 500 tenant IDs maximum per snapshot.
- One active scheduler run per scheduler namespace and scheduled window.
- At most 50 tenant operations created by one run.
- At most 5 concurrent downstream dispatches globally per environment.
- At most one non-terminal operation per tenant, operation type, scheduler namespace, and scheduled window.
- All loops, cleanup batches, retries, and response bodies are explicitly bounded.

Capacity exhaustion fails closed with a typed error. No silent truncation, automatic sharding, or fallback inventory source is permitted.

## 4. Data model and integrity constraints

The schema is logical; exact SQL names and migration versions are implementation details to be fixed in the implementation plan.

### 4.1 Tenant current-state record

Required fields:
- tenant_id: immutable primary key.
- environment: immutable exact environment identifier.
- lifecycle_state: pending, active, suspending, suspended, retiring, or retired.
- registry_revision: monotonically increasing positive integer.
- created_at and updated_at: validated integer timestamps.
- last_change_id: stable semantic mutation identifier.
- provisioning_attestation_id and provisioning_evidence_digest.
- policy_version and namespace_binding_digest.

active means eligible for new permit issuance. pending and every other state are non-dispatchable. There is no separate reconciliation_enabled boolean in v1: activation is the explicit enablement transition. This removes contradictory combinations such as active-but-disabled or suspended-but-enabled.

### 4.2 Append-only event ledger

Each committed mutation creates exactly one event in the same transaction:
- event_id, unique change_id, tenant_id, environment;
- from_state, to_state, resulting registry_revision;
- actor_id, assertion_jti, reason_code;
- canonical request digest, evidence digest, policy version, created_at.

The event table is append-only. UPDATE and DELETE are rejected. Duplicate event_id/change_id insertion, including INSERT OR REPLACE attempts, must abort rather than replace history. Integrity tests must exercise the actual SQLite trigger configuration and verify the original row remains byte-for-byte unchanged.

The current-state row is a materialized projection; the event ledger is the mutation history. A mismatch between projection and the latest committed event is a readiness failure and blocks all dispatch.

### 4.3 Assertion replay ledger

Store consumed assertion JTIs with issuer/subject, operation, key ID, issued/expiry time, and consumed time. A unique constraint protects JTI uniqueness. Pruning is allowed only after assertion expiry plus the configured maximum clock-skew and replay-retention grace. A prune operation is bounded and cannot delete unexpired entries.

### 4.4 Snapshot tables

Use a snapshot header plus normalized snapshot-item rows, not one unbounded JSON blob:
- Header: snapshot_id, environment, registry_revision, scope_digest, filter_version, page_size, ordered_members_digest, created_at, expires_at, state.
- Item: snapshot_id, ordinal, tenant_id, tenant_revision_at_snapshot, lifecycle_state_at_snapshot.

Snapshot header and item rows are immutable after commit. Item count must equal the recorded count and never exceed 500. The digest is computed over canonical, deterministically ordered item tuples.

### 4.5 Operation, permit, and outbox tables

Operation record:
- stable operation_id, environment, tenant_id, operation_type, scheduler_namespace, scheduled_window;
- canonical request_digest, snapshot_id, authorization_revision;
- state, attempt_count, created_at, updated_at, terminal_receipt_digest.

Permit record:
- permit_id, operation_id, attempt_number, tenant_id, environment;
- lifecycle_revision, global_pause_epoch, policy_version;
- request_digest, issued_at, expires_at, key_id, permit_jti, permit_state;
- downstream_acceptance_id and receipt_digest when available.

Outbox record:
- outbox_id, operation_id, permit_id, delivery_state;
- claim_generation, lease_owner, lease_until, attempt_count, next_attempt_at;
- last_error_code and updated_at.

Unique constraints enforce one operation per stable operation identity and one permit ID/JTI per permit. An outbox lease is only a delivery coordination mechanism; lease expiry is never proof that the remote request did not occur.

## 5. Lifecycle and global scheduler state machines

### 5.1 Tenant lifecycle

Allowed transitions:
- pending -> active: only with approved enrollment and valid provisioning attestation.
- active -> suspending: atomically fences all new permits for that tenant.
- suspending -> suspended: only after every pre-fence permit is terminal or authoritatively reconciled.
- suspended -> active: fresh authorized activation, current attestation, and no unresolved prior operation.
- active or suspended -> retiring: atomically fences new permits and starts retirement drain.
- retiring -> retired: only after all permits and operations are terminal and retirement evidence is complete.
- retired is terminal and permanent; no reactivation, ID reuse, namespace reassignment, or tombstone deletion.

Invalid transition, stale expected revision, immutable identity change, or change-ID payload substitution fails without partial writes.

A pre-fence permit may be accepted by TenantDirectory while the Registry state is suspending or retiring. This is intentional and explicit: the Registry cannot atomically cancel a permit across DO boundaries. The tenant is not reported suspended or retired until all such permits have a terminal, authoritative outcome. A local timeout or permit expiry is not a terminal outcome.

### 5.2 Global scheduler pause

Global scheduler state is running, pausing, or paused, with a monotonically increasing pause_epoch.
- running -> pausing atomically blocks new permit issuance for every tenant.
- pausing -> paused only after all pre-fence permits are terminal or authoritatively reconciled.
- paused -> running requires a fresh authorized action and increments the pause_epoch.
- Permits bind the pause_epoch at issuance. A permit issued before the pause fence may still be accepted while state is pausing; no permit is issued after the fence.

A pause does not claim to cancel already accepted downstream work.

## 6. Snapshot creation, pagination, and retention

Snapshot creation is a single bounded Registry transaction:
1. Validate caller scope, filter version, page size, and catalog integrity.
2. Read the current registry revision and all tenant rows (maximum 500).
3. Apply a versioned, deterministic filter and sort by tenant_id.
4. Insert immutable header and item rows.
5. Compute and persist the canonical membership digest and exact item count.
6. Commit all snapshot data atomically.

No partial snapshot is visible. Any catalog overflow, duplicate ID, unknown state, malformed row, digest mismatch, or storage failure aborts creation.

V1 retention defaults:
- Snapshot TTL: 60 minutes from creation; no sliding extension.
- Maximum 8 unexpired snapshots per environment.
- If the cap is reached, reject creation; do not evict an unexpired snapshot.
- Cleanup runs in batches of at most 100 item rows and is idempotent.
- An expired snapshot is not resumed or silently replaced. The associated run becomes snapshot_expired_incomplete if unfinished; it cannot dispatch additional tenants.
- A run's snapshot ID and digest are immutable. Re-running the same scheduler namespace/window returns the existing run record, not a new snapshot.

These values are initial safety defaults and must be revisited only with measured storage and run-duration evidence.

Cursor is opaque and authenticated. Its canonical claims bind:
- cursor format version;
- snapshot ID and membership digest;
- environment and scope digest;
- filter version and page size;
- last ordinal (or validated last tenant ID);
- issued_at and expires_at.

Cursor authentication and all claim validation happen before item enumeration. Cross-snapshot, cross-environment, cross-scope, altered-page-size, altered-filter, malformed, expired, or tampered cursors fail closed. Page retrieval reads only the immutable manifest. It never queries current tenant rows to fill missing snapshot entries.

A snapshot is an enumeration artifact, not an authorization lease. Immediately before permit issuance, Registry re-reads current tenant state and validates that it is active at the expected revision. A stale snapshot member is skipped with a durable reason; a tenant that becomes active after snapshot creation waits for a later scheduled window.

## 7. Stable operation identity and scheduled-run admission

The stable operation identity is computed from versioned canonical fields:
- environment;
- tenant_id;
- operation_type;
- scheduler_namespace;
- scheduled_window_id.

The identity excludes registry_revision, snapshot_id, permit_id, and attempt number. Use a domain-separated SHA-256 digest over canonical JSON, with a version prefix. The request_digest is computed separately over the complete allowlisted semantic request. Same operation ID with a different request digest is a conflict.

The scheduled_window_id must be canonical UTC and derived from a versioned schedule policy. The scheduler cannot choose arbitrary historical/future windows to bypass uniqueness. Exact cadence and allowed dispatch window are policy inputs that must be pinned before implementation; no Cron cadence is authorized here.

Run admission transaction:
1. Validate authenticated scheduler identity and environment.
2. Derive/validate the scheduled window against the configured schedule policy.
3. Insert or return the unique run record for scheduler_namespace + window.
4. Bind the run to exactly one immutable snapshot.
5. Create at most 50 per-tenant operation records using stable operation IDs.
6. Commit run, snapshot binding, and operation rows atomically.

Duplicate concurrent delivery converges on the same run and operation records. Completed operations are never repeated in the same window. Registry revision changes do not create new operation IDs.

## 8. Permit issuance, downstream acceptance, and the TOCTOU boundary

### 8.1 Permit issuance

Permit issuance is serialized in the Registry transaction with tenant lifecycle changes and global pause changes. The transaction:
- confirms tenant is active and environment matches;
- confirms current tenant revision equals the requested authorization precondition;
- confirms scheduler state is running and pause_epoch is current;
- confirms operation identity and request_digest are unchanged;
- confirms no conflicting non-terminal operation exists;
- allocates a unique permit_id/JTI and attempt number;
- stores the permit and durable outbox record atomically.

A separate, purpose-specific signer produces a short-lived signed permit. The private key is not stored in Registry rows. Signing failure leaves a durable operation without a dispatchable permit and is recoverable by exact retry; it must not allocate a second operation identity.

Permit claims bind issuer, audience, environment, tenant, operation ID, permit ID, attempt number, lifecycle revision, pause epoch, request digest, policy version, issued/expiry times, and key ID. The permit lifetime is bounded (initial target: no more than 30 seconds) with a pinned clock-skew tolerance (initial target: 5 seconds). Key rotation uses active, verify-only-with-expiry, and revoked states; purpose and environment are distinct.

### 8.2 Downstream acceptance authority

TenantDirectory is the downstream acceptance authority for Registry-triggered reconciliation. Before any reconciliation side effect, the target tenant's TenantDirectory DO must verify the permit and persist a durable acceptance record in its own SQLite transaction.

Acceptance validates:
- signature, issuer, audience, key purpose, key status, and time bounds;
- exact environment, tenant ID, and namespace binding;
- operation ID, permit ID, attempt number, lifecycle revision, pause epoch, policy version;
- request digest and allowed operation type.

Downstream uniqueness:
- First valid acceptance inserts one durable operation row keyed by stable operation_id and request_digest.
- Exact replay with the same operation_id and digest returns the existing acceptance/receipt and never starts a second logical operation.
- Same operation_id with a different digest conflicts.
- A duplicate permit JTI cannot create a second acceptance.
- A new permit attempt may be accepted only if the previous attempt has an authoritative terminal no-side-effect result. Unknown or partially applied work blocks a new attempt.

TenantDirectory's acceptance record must be committed before calling OrchestratorLedger or beginning reconciliation. This provides at-least-once delivery with deduplicated logical effects; it does not claim exactly-once network delivery.

If TenantDirectory cannot provide this durable acceptance/idempotency boundary, automatic Registry fan-out is not safe and remains disabled.

### 8.3 Receipt and recovery protocol

TenantDirectory returns an authenticated receipt/status bound to operation_id, request_digest, tenant, environment, acceptance ID, attempt, and terminal state. The Registry verifies and persists the receipt.

After timeout, worker eviction, lost response, or outbox lease expiry:
1. Mark the operation unknown; never infer failure from absence of a response.
2. Query TenantDirectory by exact tenant + operation_id.
3. If accepted/in progress, persist the observed state and poll/reconcile the same operation.
4. If completed, verify the receipt digest and mark completed.
5. If authoritative not_accepted is returned, retry the same operation identity; a new permit attempt is allowed only after the old permit is expired and downstream proves no acceptance.
6. If lookup is unavailable, inconsistent, stale, or ambiguous, retain unknown and stop dispatch for that operation.
7. Never create a new operation ID for a retry of the same tenant/window logical operation.

The downstream receipt lookup must be strongly consistent within the target TenantDirectory DO. A not-found response is authoritative only when the DO has processed the request and its acceptance transaction is serialized with receipt lookup. If that property cannot be guaranteed, not-found is inconclusive.

## 9. Assertion authorization and atomic audit

Every privileged Registry mutation uses a dedicated signed operator assertion. Required claims: issuer, audience, operation, actor, target tenant, environment, expected revision, JTI, issued/expiry times, key ID, policy version, and canonical request digest.

Do not reuse MCP tokens, TenantDirectory control tokens/assertions, worker assertions, Ledger transition keys, or provisioning-attestation keys.

Cryptographic verification occurs before the transaction. Inside one Registry transaction:
1. Revalidate assertion time against the Registry monotonic high-water clock.
2. Revalidate expected revision and current state.
3. Check semantic change_id and canonical request digest.
4. Reject consumed JTI unless this is an exact, previously committed semantic replay resolved by change_id.
5. Persist JTI consumption, state mutation, revision increment, and append-only event atomically.
6. Commit or roll back all writes together.

An exact change_id + digest retry returns the original immutable result. Reusing change_id with a different digest conflicts. A fresh JTI does not create a second semantic mutation for the same change_id. A rolled-back transaction consumes neither JTI nor change_id and creates no event.

The Registry clock uses a persisted monotonic high-water mark with bounded backward-clock tolerance. Wall-clock rollback, invalid timestamp, or excessive skew fails closed. Time checks are re-sampled at the commit boundary.

## 10. Provisioning attestation and trust boundary

A digest alone is not proof of provenance. Enrollment requires a signed, typed, environment-bound attestation containing:
- issuer, audience, evidence_id;
- tenant_id, environment, namespace identity, binding identity;
- policy_version and verifier_version;
- canonical non-secret evidence digest;
- issued_at and expires_at;
- unique attestation JTI.

The Registry verifies the signature against a dedicated per-environment trust policy. Staging and Production keys and attestations are non-interchangeable. Registry operator assertions, permit keys, TenantDirectory admin assertions, MCP credentials, and provisioning attestation keys have distinct purposes.

The attestation establishes who signed which claims; it does not prove an untrusted claim is true. The authoritative verifier must independently inspect the actual environment, binding, namespace, and provisioning evidence. The verifier must not be the same mutable trust principal that can unilaterally enroll the tenant. The exact verifier service, evidence source, and trust owner remain explicit approval decisions; no issuer is invented in this design.

Raw secrets, credentials, personal data, and raw provisioning artifacts are never stored in Registry state or audit rows. Only the digest, evidence ID, verifier identity, and immutable external evidence reference may be stored.

## 11. Retirement, tombstones, and separation from membership

Retirement transitions to retiring and fences new permits in the same serialized authority as permit issuance. It drains all pre-fence permits and operations. Final retired commit requires a transactional proof that no active, pending, or unknown operation or permit remains and that required retirement evidence is present.

A retired tenant ID is a permanent tombstone. No delete, reactivation, ID reuse, namespace reassignment, or history erasure is permitted.

Registry lifecycle never changes TenantDirectory membership and never claims a membership revocation occurred. Any membership revocation remains a separate explicit operation through the existing Directory/Ledger protocol with its own immutable receipt.

## 12. Failure semantics and operational evidence

| Condition | Required result |
|---|---|
| Registry unavailable, schema corrupt, event/projection mismatch | Zero new permits; readiness false |
| Unknown lifecycle state or stale revision | Deny permit; persist bounded reason |
| Snapshot expired or corrupt | Stop run; never fall back to live enumeration |
| Permit signer unavailable | Keep operation durable, no dispatch; exact retry only |
| Dispatch timeout or lost response | Unknown; query downstream receipt by stable operation ID |
| Downstream lookup unavailable/inconsistent | Unknown; no new attempt |
| Duplicate scheduler delivery | Return existing run and operation IDs |
| Request digest changes under same operation ID | Conflict |
| Tenant enters suspending/retiring | Fence new permits immediately; drain pre-fence permits |
| Global pause begins | Fence new permits globally; drain pre-fence permits |
| Capacity limit reached | Typed fail-closed error; no partial writes |
| Cross-environment key, binding, cursor, or attestation | Reject before side effects |

Required metrics and bounded evidence:
- catalog count/capacity, snapshot count/age/expiry, cleanup backlog;
- run duration, pages, tenant operations created/completed;
- permits issued/expired/accepted/rejected, outbox attempts and lease generations;
- unknown operations age, receipt lookup outcomes, retry budget exhaustion;
- suspension/retirement drain duration and remaining pre-fence permits;
- schema readiness, event/projection consistency, clock rollback/skew;
- no metric or log may expose credentials, assertions, raw evidence, or personal data.

## 13. Migration, rollback, and deployment separation

Do not reinterpret or remove TENANT_DIRECTORY_CONTROL_TENANTS as part of Registry creation. The existing allowlist remains an independent control-route scope until a separately reviewed migration proves:
1. the source inventory and every tenant owner approval;
2. exact bidirectional equality between approved manifest and imported Registry records;
3. no wildcard, duplicate, malformed, extra, or missing tenant;
4. a tested rollback that disables Registry fan-out without deleting audit history;
5. the old route cannot gain scope implicitly from Registry enrollment.

No real tenant IDs or credentials enter source control. No migration runs against Staging or Production without separate explicit approval.

## 14. Required test contracts before runtime implementation

All 20 existing REG-* tests remain mandatory. Add these engineering-specific cases:
- snapshot creation abort leaves no header or orphan item rows;
- 8 unexpired snapshots block the ninth without evicting any existing snapshot;
- 500-member snapshot is complete and bounded; 501st catalog record cannot exist;
- expired snapshot aborts an unfinished run and cannot be replaced in the same run/window;
- duplicate run admission under concurrency creates one run, one snapshot binding, and one operation per tenant/window;
- permit issuance racing suspension/global pause has one serialized winner and no post-fence permit;
- crash after permit/outbox commit but before send replays the same permit/operation;
- crash after downstream acceptance but before Registry receipt persistence recovers from TenantDirectory;
- concurrent duplicate permit deliveries create one downstream acceptance and one logical effect;
- same operation ID with altered request digest conflicts at both Registry and TenantDirectory;
- a permit from a prior pause epoch or wrong environment is rejected;
- old permit expiry plus authoritative not-accepted evidence is required before a new permit attempt;
- downstream not-found during an in-flight delayed request is not treated as authoritative;
- append-only event INSERT OR REPLACE cannot rewrite an existing event;
- clock rollback and expiry at commit boundary fail closed;
- attestation issuer compromise / same-principal enrollment is covered by trust-boundary review.

Each RED test must be observed failing for the intended invariant before its corresponding implementation. A passing test that never exercised the forbidden path is not evidence.

## 15. Explicit decisions still requiring owner approval

This design resolves protocol defaults but does not silently select business authorities. The following decisions remain open and must be resolved after hostile review:
1. Identity and ownership of the authoritative provisioning verifier and its evidence source.
2. The exact scheduled-window cadence and scheduler namespace policy; Cron is not enabled.
3. Whether the proposed 60-minute snapshot TTL, eight-snapshot cap, 30-second permit lifetime, five-second skew, and concurrency limits fit operational needs. Any change requires capacity evidence.
4. The operator roles allowed to activate, suspend, resume, and retire tenants, including whether retirement requires dual control.
5. The policy for operator adjudication of an operation that remains unknown beyond the maximum recovery window. No automatic assumption of success or failure is allowed.

## 16. Acceptance sequence and non-authorization

Required sequence:
1. Complete engineering review of this contract and its consistency with the exact source baseline.
2. Perform a separate hostile review against concurrency, TOCTOU, replay, key compromise, crash recovery, clock faults, capacity exhaustion, and malicious operator scenarios.
3. Resolve findings and update the contract; repeat hostile review for material changes.
4. Present the final design, residual risks, evidence, and unresolved owner decisions to the user.
5. Stop for explicit user approval before creating RED tests or implementing Registry runtime.

After design approval, runtime work must be decomposed into independent test-first commits: schema/event authority; assertion transaction; snapshots/cursors; run and operation ledger; permit/outbox/downstream acceptance; drain/recovery; provisioning attestation. Cron, Staging mutation, Production mutation, merge, and deployment each require separate authorization.

This document authorizes no runtime code, executable test, secret, binding, tenant enrollment, Cron, Staging/Production mutation, merge, or deployment.
