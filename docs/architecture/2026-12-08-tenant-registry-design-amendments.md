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

All Registry mutation, permit issuance, and outbox creation must be serialized inside one synchronous SQLite transaction in that Durable Object. No network request, signer RPC, TenantDirectory call, or other await may occur inside the transaction. Perform cryptographic verification before entering the transaction, then revalidate time-sensitive claims, expected tenant_revision, and durable key-policy status inside the transaction before committing. Key-policy changes and revocations are themselves serialized through this Registry authority; secret key material remains outside storage.

The Registry must not store bearer credentials, private keys, raw signed assertions, raw provisioning documents, or personal data. Store only bounded identifiers, canonical payload digests, key IDs, policy versions, and non-secret evidence references.

Initial hard bounds:
- 500 tenant records per environment.
- A measured SQLite storage budget and hard admission threshold must be pinned before implementation; new runs fail closed at the threshold with reserved headroom for receipts, audit, and recovery. The numeric byte budget is an owner approval input, not guessed here.
- 50 records maximum per page.
- 8 unexpired snapshots maximum per environment.
- 500 tenant IDs maximum per snapshot.
- One active scheduler run per scheduler namespace and scheduled window.
- At most 500 logical operation roots created by one run (one per snapshot member).
- At most 50 downstream tenant dispatches per run.
- At most 5 concurrent downstream dispatches globally per environment.
- At most one dispatch-active operation (permit_reserved, dispatching, accepted, running, or unknown) per tenant, operation type, and scheduler namespace across all scheduled windows. Queued operation roots for later windows may exist but cannot receive a permit while an earlier operation is dispatch-active.
- All loops, cleanup batches, retries, and response bodies are explicitly bounded.

Capacity exhaustion fails closed with a typed error. No silent truncation, automatic sharding, or fallback inventory source is permitted.

## 4. Data model and integrity constraints

The schema is logical; exact SQL names and migration versions are implementation details to be fixed in the implementation plan.

### 4.1 Tenant current-state record

Required fields:
- tenant_id: immutable primary key.
- environment: immutable exact environment identifier.
- lifecycle_state: pending, active, suspending, suspended, evidence_review, retiring, or retired.
- tenant_revision: monotonically increasing positive integer, scoped to this tenant.
- created_at and updated_at: validated integer timestamps.
- last_change_id: stable semantic mutation identifier.
- provisioning_attestation_id and provisioning_evidence_digest.
- policy_version and namespace_binding_digest.

active means eligible for new permit issuance. pending and every other state are non-dispatchable. There is no separate reconciliation_enabled boolean in v1: activation is the explicit enablement transition. This removes contradictory combinations such as active-but-disabled or suspended-but-enabled.

### 4.2 Append-only event ledger

Every security-relevant aggregate transition creates exactly one append-only event in the same transaction as its state change. Aggregates include tenant lifecycle, global scheduler pause, run admission, operation state, permit issuance/revocation, outbox terminal transitions, downstream acceptance/receipt reconciliation, and operator adjudication.

Each event contains event_id, aggregate_type, aggregate_id, aggregate_revision, tenant_id when applicable, environment, event_type, from_state, to_state, catalog_revision when applicable, tenant_revision when applicable, actor_or_service_identity, assertion_jti when applicable, reason_code, canonical request/receipt digest, policy_version, and created_at. Unique aggregate_type + aggregate_id + aggregate_revision ordering prevents event gaps or duplicate state versions. Repeated delivery attempts that do not change aggregate state may be summarized in bounded diagnostics, but state transitions and adjudications are never omitted.

The event table is append-only. UPDATE and DELETE are rejected. Duplicate event_id/aggregate sequence insertion, including INSERT OR REPLACE attempts, must abort rather than replace history. Integrity tests must exercise the actual SQLite trigger configuration and verify the original row remains byte-for-byte unchanged.

Current-state rows are materialized projections; the event ledger is the mutation history. Projection/event sequence mismatch for any dispatch-relevant aggregate is a readiness failure and blocks all dispatch.

### 4.3 Assertion replay ledger

Store consumed assertion JTIs with issuer/subject, operation, key ID, issued/expiry time, and consumed time. A unique constraint protects JTI uniqueness. Pruning is allowed only after assertion expiry plus the configured maximum clock-skew and replay-retention grace. A prune operation is bounded and cannot delete unexpired entries.

### 4.4 Snapshot tables

Use a snapshot header plus normalized snapshot-item rows, not one unbounded JSON blob:
- Header: snapshot_id, environment, catalog_revision, scope_digest, filter_version, page_size, item_count, ordered_members_digest, created_at, expires_at.
- Item: snapshot_id, ordinal, tenant_id, tenant_revision_at_snapshot, lifecycle_state_at_snapshot, last_terminal_operation_at_snapshot.

catalog_revision is a global monotonic sequence incremented for every catalog mutation. tenant_revision is a per-tenant sequence incremented only when that tenant's semantic state changes. A snapshot binds catalog_revision and records each member's tenant_revision. A permit binds tenant_revision, not catalog_revision. Operation identity excludes both revisions.

Snapshot header and item rows are immutable after commit. Item count must equal the recorded count and never exceed 500. The digest is computed over canonical, deterministically ordered item tuples.

### 4.5 Operation, permit, and outbox tables

Logical operation root:
- stable operation_id, environment, tenant_id, operation_type, scheduler_namespace, scheduled_window;
- canonical request_digest, snapshot_id, authorization tenant_revision;
- state, created_at, updated_at, terminal_receipt_digest.

Append-only operation-attempt rows:
- operation_id, attempt_number, permit_id, permit_jti, request_digest;
- attempt_state, issued_at, expires_at, downstream_acceptance_id, receipt_digest.
- Unique key on operation_id + attempt_number and unique permit_id/JTI.

Permit record:
- permit_id, operation_id, attempt_number, tenant_id, environment;
- tenant_revision, global_pause_epoch, policy_version, permit_key_policy_revision;
- request_digest, issued_at, expires_at, key_id, permit_state.

Outbox record:
- outbox_id, operation_id, permit_id, delivery_state;
- claim_generation, lease_owner, lease_until, attempt_count, next_attempt_at;
- last_error_code and updated_at.

The logical operation root is unique by stable operation identity and is never replaced. Attempt history is append-only. A later attempt is allowed only after the previous attempt has an authoritative terminal no-side-effect receipt and the previous permit is beyond expiry plus the downstream clock-skew and delivery-grace barrier. Unknown, accepted, running, or partially applied attempts block all later attempts. An outbox lease coordinates delivery only; lease expiry is never proof that the remote request did not occur.

Compact terminal operation tombstones preserve operation_id, request_digest, terminal state, and receipt digest permanently. Full non-secret diagnostics may be compacted after a policy-bounded period. Tombstones and append-only events are not deleted.

## 5. Lifecycle and global scheduler state machines

### 5.1 Tenant lifecycle

Allowed transitions:
- pending -> active: only with approved enrollment and valid provisioning attestation.
- active -> suspending: atomically fences all new permits for that tenant.
- suspending -> suspended: only after every pre-fence operation is terminal with a validated receipt; accepted, running, unknown, or partially applied work blocks finalization. A terminal no-effect receipt is acceptable; a partial-effect result requires explicit operator adjudication before suspension can finalize.
- suspended -> active: fresh authorized activation, current attestation, and no unresolved prior operation.
- active or suspended -> evidence_review: triggered by verifier-key compromise or a policy-defined evidence-integrity incident; this state fences new permits.
- evidence_review -> active or suspended: only after fresh evidence is verified and an authorized operator records the resolution.
- active or suspended -> retiring: atomically fences new permits and starts retirement drain.
- retiring -> retired: only after all pre-fence operations are terminal, no partial/unknown work remains, and retirement evidence is complete.
- retired is terminal and permanent; no reactivation, ID reuse, namespace reassignment, or tombstone deletion.

Invalid transition, stale expected revision, immutable identity change, or change-ID payload substitution fails without partial writes.

A pre-fence permit may be accepted by TenantDirectory while the Registry state is suspending or retiring. This is intentional and explicit: the Registry cannot atomically cancel a permit across DO boundaries. Acceptance alone is not a drained outcome. The tenant is not reported suspended or retired until every pre-fence operation has a validated terminal outcome: completed, failed_no_effect, cancelled_no_effect, or operator_adjudicated_terminal. Accepted, running, unknown, and partial-effect outcomes block finalization. A local timeout or permit expiry is not a terminal outcome.

### 5.2 Global scheduler pause

Global scheduler state is running, pausing, or paused, with a monotonically increasing pause_epoch.
- running -> pausing atomically blocks new permit issuance for every tenant.
- pausing -> paused only after all pre-fence permits are terminal or authoritatively reconciled.
- paused -> running requires a fresh authorized action and increments the pause_epoch.
- Permits bind the pause_epoch at issuance. TenantDirectory validates the signed epoch as provenance but does not perform an online Registry lookup; the Registry transaction is the linearization point for permit issuance versus pause. A permit issued before the pause fence may still be accepted while state is pausing; no permit is issued after the fence.

paused means no new permits can be issued and every pre-fence permit has a durable accepted/rejected/expired disposition. It does not mean accepted operations have completed and does not claim to cancel already accepted downstream work.

## 6. Snapshot creation, pagination, and retention

For scheduled work, run admission, snapshot creation, snapshot-item insertion, and bounded operation-root creation are one bounded Registry transaction:
1. Validate scheduler identity, environment, namespace, schedule policy, filter version, page size, and catalog integrity.
2. Insert or find the unique scheduler_namespace + scheduled_window run row.
3. If this is an exact duplicate admission, return the existing run and snapshot; never create a new snapshot for that window.
4. Read catalog_revision and all tenant rows (maximum 500).
5. Apply the versioned scope filter independent of lifecycle eligibility, then sort deterministically by tenant_id.
6. Insert immutable snapshot header/items and compute the canonical membership digest and item count.
7. Create one operation root for every snapshot member (maximum 500), using stable operation identities.
8. Commit run, snapshot, and all operation roots together. Dispatch is a later bounded phase and remains capped at 50 tenants per run.

No partial run/snapshot/operation set is visible. Any catalog overflow, duplicate ID, unknown state, malformed row, digest mismatch, capacity error, or storage failure aborts the whole admission transaction. If a separate administrative snapshot endpoint is ever added, it is not a scheduler run snapshot and has separate retention/accounting.

V1 retention defaults:
- Snapshot TTL: 60 minutes from creation; no sliding extension.
- Maximum 8 unexpired snapshots per environment.
- Scheduler run admission and its snapshot are created atomically; orphan scheduler snapshots are therefore impossible.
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

A scheduler snapshot enumerates the full approved tenant scope for its scheduler namespace independent of lifecycle state. A snapshot is an enumeration artifact, not an authorization lease. Immediately before permit issuance, Registry re-reads current tenant state and validates that it is active at the current expected tenant_revision. A stale/inactive snapshot member is durably marked skipped; a tenant activated after snapshot creation is deferred to a later window. Run summaries distinguish snapshot members, dispatch-eligible members, skipped members, and deferred members; a run never claims to have processed tenants outside its immutable snapshot.

## 7. Stable operation identity and scheduled-run admission

The stable operation identity is computed from versioned canonical fields:
- environment;
- tenant_id;
- operation_type;
- scheduler_namespace;
- scheduled_window_id.

The identity excludes catalog_revision, tenant_revision, snapshot_id, permit_id, and attempt number. Use a domain-separated SHA-256 digest over canonical JSON, with a version prefix. The request_digest is computed separately over the complete allowlisted semantic request. Same operation ID with a different request digest is a conflict.

The scheduled_window_id must be canonical UTC and derived from a versioned schedule policy. The scheduler cannot choose arbitrary historical/future windows to bypass uniqueness. Exact cadence and allowed dispatch window are policy inputs that must be pinned before implementation; no Cron cadence is authorized here.

Run admission is the atomic transaction specified in Section 6. Duplicate concurrent delivery converges on the same run, snapshot, and operation roots. Completed operations are never repeated in the same window. Catalog or tenant revision changes do not create new operation IDs.

The run creates one logical operation root for each snapshot member (maximum 500), then dispatches no more than 50 tenants in that run. An accepted Directory parent operation continues its own bounded page workflow across worker invocations; the Registry does not create a new logical operation merely because the Directory has more pages. Dispatch selection is deterministic and fair: order snapshot members by last_terminal_operation_at_snapshot ascending (never-completed first), then tenant_id. The remaining dispatch-eligible members receive a terminal deferred_budget disposition for that window and are reconsidered in the next scheduled window. A candidate blocked by an unresolved prior-window operation remains queued while the run is active; if the run closes before the fence clears, it receives a terminal deferred_prior_operation disposition. Ineligible members receive a terminal skipped_ineligible disposition. A blocked candidate does not consume one of the 50 dispatch slots; selection continues to the next eligible candidate. A run is complete only when every snapshot member has a durable disposition: completed/terminal, skipped_ineligible, or deferred_budget.

Cross-window fence: before issuing a permit, Registry checks for any earlier dispatch-active operation with the same tenant_id + operation_type + scheduler_namespace, regardless of scheduled_window. If one exists, the later-window operation remains queued/deferred and cannot receive a permit. The fence is released only by a validated terminal receipt or an auditable operator adjudication with explicit evidence. An unknown operation from W1 therefore blocks dispatch in W2 and later windows.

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

A separate, purpose-specific signer produces a short-lived signed permit outside the Registry transaction. The Registry first commits a permit reservation and outbox row with state reserved; signing and delivery occur only after commit. The signer deterministically signs the exact canonical claims for the same permit_id and key_id. The signed bearer capability is not persisted in Registry storage; a recovery worker regenerates it from the immutable claims.

Key rotation has active, drain_only, verify_only, revocation_pending, and revoked states. A drain_only key cannot authorize new permit reservations but may re-sign already reserved permits until their expiry plus bounded delivery grace. The private signing material is retained only for that bounded drain period and then removed. Emergency compromise stops new Registry signing immediately, pauses all new dispatch, and moves affected undispatched/unknown operations to operator_hold. However, Registry-side revocation alone cannot invalidate a permit at TenantDirectory: the Directory verifier must acknowledge the new environment-specific permit-key policy revision before the key is considered revoked. Until that acknowledgement, a compromised key may still forge permits accepted by a stale verifier policy. The propagation mechanism and maximum propagation bound are mandatory pre-implementation gates; if they cannot be demonstrated, v1 permit signing must remain disabled. No automatic replacement permit is minted for a potentially delivered operation.

Permit claims bind issuer, audience, environment, tenant, operation ID, permit ID, attempt number, tenant_revision, pause_epoch, policy version, permit_key_policy_revision, request digest, issued/expiry times, and key ID. The permit lifetime is bounded (initial target: no more than 30 seconds) with a pinned clock-skew tolerance (initial target: 5 seconds).

### 8.2 Downstream acceptance authority

TenantDirectory is the downstream acceptance authority for Registry-triggered reconciliation. Before any reconciliation side effect, the target tenant's TenantDirectory DO must verify the permit and persist a durable acceptance record in its own SQLite transaction.

Acceptance validates:
- signature, issuer, audience, key purpose, key status, and time bounds;
- environment-specific permit-key policy revision and the verifier's acknowledged revision;
- exact environment, tenant ID, and namespace binding;
- operation ID, permit ID, attempt number, lifecycle revision, pause epoch, policy version;
- request digest and allowed operation type.

Downstream uniqueness and transaction:
- In one TenantDirectory SQLite transaction, consume the permit JTI, insert/find the immutable logical operation root keyed by stable operation_id + request_digest, append the attempt row, append the Directory outbox row, and append the acceptance event.
- A unique constraint protects permit JTI. Exact replay of the same JTI + operation_id + request_digest returns the original immutable acceptance/receipt; the same JTI with any changed operation, tenant, environment, attempt, or digest conflicts.
- Exact replay of the same attempt and permit never starts a second logical effect.
- Same operation_id with a different digest conflicts.
- The acceptance transaction commits before any Ledger call or reconciliation side effect.
- A new attempt row may be appended only after the prior attempt has an authoritative terminal no-side-effect receipt and the prior permit is beyond expiry plus clock-skew and delivery grace. The logical operation root is never replaced; attempt rows are never updated to conceal history.
- Unknown, accepted, running, or partially applied attempts block a new attempt.

TenantDirectory's acceptance record, consumed permit JTI, append-only attempt row, Directory-owned durable outbox row, and append-only Directory event must be committed together before calling OrchestratorLedger or beginning reconciliation. The Directory outbox state machine is ready -> leased -> acknowledged, with leased -> unknown on ambiguous delivery and safe replay of the same stable operation/attempt after lease expiry. It has a monotonic claim generation and a ceiling of 8 deliveries per page with bounded exponential backoff; exhaustion moves the parent operation to operator_hold. One parent operation processes at most 5 pages per continuation wake, with at most one page in flight per parent and the Registry-wide concurrency ceiling still enforced. A Directory recovery worker resumes the same accepted parent operation and page cursor after eviction/crash; it never creates a second logical operation. The Directory operation is a durable parent workflow that may span multiple bounded reconciliation pages. Each page has an immutable child operation ID derived from the parent operation_id, parent permit-attempt number, page sequence, page-attempt number, and cursor digest; the exact child ID is used as the Ledger idempotency/transition identity. A new parent permit attempt can therefore create new child IDs only after the previous parent attempt is authoritatively terminal with no side effects; unknown or partial parent attempts cannot be restarted. Directory stores each page cursor and Ledger receipt before advancing to the next page. A duplicate delivery of the same page attempt returns the existing child receipt. A new page attempt is allocated only after an authoritative terminal no-effect receipt for the prior page attempt; page_attempt_number is part of the child operation ID. Unknown or partially applied page attempts cannot be replaced. Directory continues in bounded batches through a durable continuation mechanism (a reviewed Durable Object alarm or existing durable dispatcher); it never requires Cron enablement. The parent operation state machine is accepted -> running -> completed, with running -> unknown on ambiguous Ledger/page outcomes, running -> failed_no_effect only when no page has side effects and an authoritative terminal no-effect receipt exists, and running -> failed_partial/operator_hold when any earlier page completed before a later terminal failure. The parent operation returns RUNNING while pages remain or any page is pending/unknown, and COMPLETED only after all pages are terminal with no pending/failed/more-page work. It returns FAILED_NO_EFFECT only when no page produced a side effect and a validated terminal no-effect receipt exists; if any earlier page completed and a later page fails, it returns FAILED_PARTIAL and requires operator adjudication. A page-level no-effect failure is retried only through the bounded same-parent-attempt page retry policy; it cannot silently restart the entire parent workflow. Directory state advances only from the corresponding immutable Ledger receipt. Directory outbox lease expiry is not proof of non-execution; recovery queries the Ledger receipt or replays the same idempotent transition.

This provides at-least-once delivery with deduplicated logical effects; it does not claim exactly-once network delivery. If TenantDirectory cannot provide this durable acceptance/outbox boundary, automatic Registry fan-out is not safe and remains disabled.

### 8.3 Receipt and recovery protocol

TenantDirectory returns an authenticated receipt/status bound to operation_id, request_digest, tenant, environment, acceptance ID, attempt, and terminal state. The receipt taxonomy is explicit: ACCEPTED, RUNNING, COMPLETED, FAILED_NO_EFFECT, FAILED_PARTIAL, CANCELLED_NO_EFFECT, and NOT_ACCEPTED. Only FAILED_NO_EFFECT, CANCELLED_NO_EFFECT, or a time-barrier-qualified NOT_ACCEPTED receipt permit a later attempt. FAILED_PARTIAL requires operator adjudication; ACCEPTED/RUNNING remain non-terminal. The Registry verifies and persists the receipt.

After timeout, worker eviction, lost response, or outbox lease expiry:
1. Mark the operation unknown; never infer failure from absence of a response.
2. Query TenantDirectory by exact tenant + operation_id.
3. If accepted/in progress, persist the observed state and poll/reconcile the same operation.
4. If completed, verify the receipt digest and mark completed.
5. If authoritative not_accepted is returned, retry the same operation identity; a new permit attempt is allowed only after the old permit is expired and downstream proves no acceptance.
6. If lookup is unavailable, inconsistent, stale, or ambiguous, retain unknown and stop dispatch for that operation.
7. Never create a new operation ID for a retry of the same tenant/window logical operation.

The downstream receipt lookup must be strongly consistent within the target TenantDirectory DO. A not-found response is not authoritative merely because a strongly consistent read returned no row: the original request may still be delayed in the network. It is authoritative only after the prior permit expiry + maximum clock skew + configured delivery grace, and after the TenantDirectory monotonic high-water clock has advanced beyond that barrier. At that point all later arrivals with the old permit are rejected as expired. Before the barrier, not-found is inconclusive and the operation remains unknown. If the downstream cannot enforce this barrier, no new attempt is permitted.

## 9. Assertion authorization and atomic audit

Every privileged Registry mutation uses a dedicated signed operator assertion. Required claims: issuer, audience, operation, actor, target tenant, environment, expected revision, JTI, issued/expiry times, key ID, policy version, and canonical request digest.

Do not reuse MCP tokens, TenantDirectory control tokens/assertions, worker assertions, Ledger transition keys, or provisioning-attestation keys.

Cryptographic verification occurs before the transaction. Inside one Registry transaction:
1. Revalidate assertion time against the Registry monotonic high-water clock.
2. Revalidate key ID, key purpose, environment, accepted key-policy version, and revocation status against Registry-owned durable policy metadata.
3. Revalidate expected tenant_revision and current state.
4. Check semantic change_id and canonical request digest.
5. Reject a previously consumed JTI in all cases.
6. For a fresh JTI and exact already-committed change_id + digest, consume the fresh JTI and append an idempotent_replay event without incrementing tenant_revision.
7. For a new semantic mutation, persist JTI consumption, state mutation, catalog_revision increment, tenant_revision increment, and append-only event atomically.
8. Commit or roll back all writes together.

An exact change_id + digest retry returns the original immutable result. Reusing change_id with a different digest conflicts and does not mutate tenant state. A previously consumed JTI is always rejected, including when change_id matches. A rolled-back transaction consumes neither JTI nor change_id and creates no event.

The Registry clock uses a persisted monotonic high-water mark with bounded backward-clock tolerance. Wall-clock rollback, invalid timestamp, or excessive skew fails closed. Time checks are re-sampled at the commit boundary. Key-policy metadata changes and privileged mutations serialize through the same Registry transaction authority, closing the verify-before-commit revocation race.

## 10. Provisioning attestation and trust boundary

A digest alone is not proof of provenance. Enrollment requires a signed, typed, environment-bound attestation containing:
- issuer, audience, evidence_id;
- tenant_id, environment, namespace identity, binding identity;
- policy_version and verifier_version;
- canonical non-secret evidence digest;
- issued_at and expires_at;
- unique attestation JTI.

The Registry verifies the signature against a dedicated per-environment trust policy. Staging and Production keys and attestations are non-interchangeable. Registry operator assertions, permit keys, TenantDirectory admin assertions, MCP credentials, and provisioning attestation keys have distinct purposes.

Attestation validity is required at enrollment and every transition into active. Expiry while active is governed by an explicit policy: v1 treats the accepted attestation as historical enrollment provenance and does not silently auto-suspend solely because its original expiry passes. If the verifier key is revoked for compromise, affected tenants enter an auditable evidence_review hold and receive no new permits until fresh evidence is verified. Whether ordinary attestation expiry should instead be a dispatch-time hard gate remains an owner approval decision.

The attestation establishes who signed which claims; it does not prove an untrusted claim is true. The authoritative verifier must independently inspect the actual environment, binding, namespace, and provisioning evidence. The verifier must not be the same mutable trust principal that can unilaterally enroll the tenant. The exact verifier service, evidence source, and trust owner remain explicit approval decisions; no issuer is invented in this design. If a verifier key is compromised, affected tenants transition to the non-dispatchable evidence_review state through an auditable policy action. Ordinary attestation expiry while active does not auto-suspend under the v1 historical-provenance default; a fresh attestation is mandatory before activation/resume.

Raw secrets, credentials, personal data, and raw provisioning artifacts are never stored in Registry state or audit rows. Only the digest, evidence ID, verifier identity, and immutable external evidence reference may be stored.

## 11. Retirement, tombstones, and separation from membership

Retirement transitions to retiring and fences new permits in the same serialized authority as permit issuance. It drains all pre-fence operations, not merely permit records. Final retired commit requires a transactional proof that no accepted, running, unknown, partial-effect, or otherwise non-terminal operation remains; every pre-fence operation must have a validated terminal receipt or auditable operator adjudication, and required retirement evidence must be present.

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
- catalog count/capacity, catalog_revision, per-tenant revision drift, snapshot count/age/expiry, cleanup backlog;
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


### 14.1 Additional state-machine, authorization, and recovery contracts

- REG-RUN-03: unresolved operation from an earlier scheduled window blocks a later-window permit for the same tenant/type/namespace.
- REG-RUN-04: operation tombstone survives compaction and prevents old-window replay.
- REG-RUN-05: scheduler run, snapshot, and operation roots are all-or-nothing under transaction abort and concurrent duplicate admission.
- REG-RUN-06: snapshot scope includes all approved namespace members independent of lifecycle; activation is deferred and suspension is skipped with exact counts.
- REG-ATT-03: attestation expiry and verifier-key compromise follow the approved historical-provenance/evidence-review policy.
- REG-AUTH-05: fresh-JTI exact semantic replay consumes JTI and appends replay event; replay of that JTI is rejected.
- REG-AUTH-06: key revocation racing mutation commit is serialized and denied.
- REG-PMT-01: permit signing recovery works after crash and bounded drain-only key rotation.
- REG-PMT-02: emergency key revocation moves pending/unknown operations to operator_hold without minting replacement permits.
- REG-PMT-03: permit attempt N+1 requires authoritative terminal no-effect proof for attempt N.
- REG-PMT-04: downstream logical operation root and append-only attempt rows prevent duplicate side effects.
- REG-PMT-05: delayed delivery cannot be accepted after the authoritative not-accepted barrier.
- REG-OUT-01: stale outbox claim generation cannot alter terminal operation state.
- REG-AUD-02: all run/operation/permit/pause/receipt/adjudication transitions emit append-only events.
- REG-ROLE-01: scheduler, tenant operator, auditor, provisioning verifier, and permit signer privilege matrix is enforced.
- REG-REV-01: catalog_revision and tenant_revision advance independently as specified.
- REG-CAP-01: operation compaction preserves permanent deduplication tombstones and stops admission at the configured storage threshold.
- REG-DIR-01: permit JTI consumption, Directory operation root, attempt, outbox, and acceptance event commit or roll back atomically.
- REG-DIR-02: exact permit replay returns the original acceptance; JTI substitution across operation/tenant/environment conflicts.
- REG-DIR-03: crash after Directory acceptance but before Ledger call resumes the same parent operation and outbox.
- REG-DIR-04: page retry uses the same child operation ID for the same parent attempt/page/page-attempt/cursor; a new page attempt changes child IDs only after terminal no-effect proof; a new parent attempt requires parent-level no-effect proof.
- REG-DIR-05: multi-page parent returns COMPLETED only after all page receipts are terminal; partial effects produce FAILED_PARTIAL/operator_hold.
- REG-KEY-01: permit-key revocation is not marked effective until the TenantDirectory verifier acknowledges the new policy revision; stale verifier policy fails closed or remains explicitly in revocation_pending.

### 14.2 Normative aggregate state machines

Tenant lifecycle:
- pending -> active only after authorized enrollment and verified attestation.
- active -> suspending -> suspended; the final transition waits for every pre-fence operation to be terminal, not merely permit-accepted.
- suspended -> active only after fresh authorization, valid attestation, and no unresolved operation.
- active/suspended -> evidence_review on verifier compromise; evidence_review -> active/suspended only after fresh verification and authorized resolution.
- active/suspended -> retiring -> retired only after all pre-fence operations are terminal and retirement evidence is complete.
- retired is terminal; no reactivation or identity reuse.

Run:
- admitted -> running -> completed, where completed means every snapshot member has a durable terminal, skipped_ineligible, deferred_budget, or deferred_prior_operation disposition.
- admitted/running -> snapshot_expired_incomplete or operator_hold.
- No transition from completed back to running.

Operation:
- queued -> permit_reserved -> dispatching -> accepted -> running -> completed.
- queued -> skipped_ineligible, deferred_budget, or deferred_prior_operation are terminal no-dispatch dispositions for this window. A prior-operation-blocked item may remain queued until the run closes or the earlier operation becomes terminal.
- dispatching -> unknown on timeout, eviction, or lost response.
- unknown -> accepted/running/completed only from validated downstream receipt.
- accepted/running -> attempt_no_effect only from a validated FAILED_NO_EFFECT or CANCELLED_NO_EFFECT receipt after the prior permit expiry/skew/delivery-grace barrier.
- unknown -> attempt_no_effect only from authoritative NOT_ACCEPTED proof after the same barrier.
- attempt_no_effect -> permit_reserved only when attempt budget remains; operation_id and request_digest remain unchanged.
- accepted/running -> terminal_failure only from authoritative downstream terminal receipt; FAILED_PARTIAL moves to operator_hold pending adjudication.
- unknown/partial/accepted/running never transition to a fresh operation or a new window dispatch.
- The downstream receipt taxonomy is ACCEPTED, RUNNING, COMPLETED, FAILED_NO_EFFECT, FAILED_PARTIAL, CANCELLED_NO_EFFECT, and NOT_ACCEPTED. Only FAILED_NO_EFFECT, CANCELLED_NO_EFFECT, or barrier-qualified NOT_ACCEPTED are terminal no-effect outcomes.
- Any unresolved state beyond policy deadline -> operator_hold; no automatic success/failure inference.

Permit:
- reserved -> dispatchable -> accepted.
- reserved/dispatchable -> expired only after expiry and delivery grace, with downstream no-acceptance proof.
- any non-terminal permit -> revoked only through an auditable emergency key-compromise action; affected operation becomes operator_hold/unknown.
- accepted -> terminal only from validated downstream receipt.

Directory parent/page workflow:
- accepted -> running -> completed, failed_no_effect, failed_partial, unknown, or operator_hold based only on immutable page/Ledger receipts.
- Each page child identity binds parent operation, parent attempt, page sequence, page attempt, and cursor digest.
- Page cursor advancement and page receipt persistence are atomic in TenantDirectory.

Outbox:
- ready -> leased -> delivered/acknowledged.
- leased -> ready after lease expiry only for the same operation_id, permit_id, and attempt number.
- leased -> unknown when delivery outcome is ambiguous.
- acknowledged/dead are terminal; stale claim_generation cannot update them.
- Outbox retry ceiling: 8 deliveries per permit with bounded exponential backoff; permit-attempt ceiling: 3 per logical operation. Exhaustion moves operation to operator_hold.

The role matrix is normative:
- tenant_operator: enrollment, activation, suspension, resume, retirement requests; no attestation signing or permit signing.
- scheduler: run admission, bounded run/status reads, and outbox delivery requests only; no lifecycle mutation, policy changes, or arbitrary permit claims.
- auditor: read-only event, run, operation, and receipt metadata; no mutation.
- provisioning_verifier: issue attestations only; no Registry mutation or activation.
- permit_signer: sign only exact permit claims committed by Registry; no catalog/run/operation writes.
All roles are environment-bound and operation/audience-scoped.

## 15. Explicit decisions still requiring owner approval

This design resolves protocol defaults but does not silently select business authorities. The following decisions remain open and must be resolved after hostile review:
1. Identity and ownership of the authoritative provisioning verifier and its evidence source.
2. The exact scheduled-window cadence and scheduler namespace policy; Cron is not enabled.
3. Whether the proposed 60-minute snapshot TTL, eight-snapshot cap, 30-second permit lifetime, five-second skew, concurrency limits, retry ceilings, and operation tombstone retention fit operational needs. Any change requires capacity evidence.
4. The operator roles allowed to activate, suspend, resume, and retire tenants, including whether retirement requires dual control.
5. The policy for operator adjudication of an operation that remains unknown beyond the maximum recovery window. No automatic assumption of success or failure is allowed.
6. Whether attestation expiry is historical provenance or a dispatch-time gate; the default is historical provenance, with key compromise forcing evidence_review.
7. The evidence source and acceptance criteria for a terminal no-side-effect receipt from TenantDirectory.
8. The measured SQLite storage budget, hard admission threshold, and retained diagnostic period; permanent compact operation tombstones and audit events remain mandatory.
9. The maximum delivery grace after permit expiry; downstream not-accepted proof must wait for expiry + clock skew + this grace and advance the downstream high-water clock.
10. The shared permit-key policy distribution/acknowledgement mechanism and its maximum propagation bound. Registry revocation is not effective at TenantDirectory until the verifier policy revision is acknowledged.

## 16. Acceptance sequence and non-authorization

Required sequence:
1. Complete engineering review of this contract and its consistency with the exact source baseline.
2. Perform a separate hostile review against concurrency, TOCTOU, replay, key compromise, crash recovery, clock faults, capacity exhaustion, and malicious operator scenarios.
3. Resolve findings and update the contract; repeat hostile review for material changes.
4. Present the final design, residual risks, evidence, and unresolved owner decisions to the user.
5. Stop for explicit user approval before creating RED tests or implementing Registry runtime.

After design approval, runtime work must be decomposed into independent test-first commits: schema/event authority; assertion transaction; snapshots/cursors; run and operation ledger; permit/outbox/downstream acceptance; drain/recovery; provisioning attestation. Cron, Staging mutation, Production mutation, merge, and deployment each require separate authorization.

This document authorizes no runtime code, executable test, secret, binding, tenant enrollment, Cron, Staging/Production mutation, merge, or deployment.
