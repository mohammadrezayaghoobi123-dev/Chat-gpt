# Tenant Registry v1 — Hostile Review of Engineered Design

Date: 2026-12-08  
Reviewed design: docs/architecture/2026-12-08-tenant-registry-design-amendments.md  
Design commit: acfb08620d1187d88b8273cc7cbe221dedef72a2  
Implementation baseline: 7ce3a019b1906d729fb6c335df83a1ec3cdbf53f  
Status: DESIGN_CHANGES_REQUIRED. This is a design review only; no runtime implementation or deployment authorization.

## 1. Review method and evidence boundary

This review treats the engineered design as untrusted and attempts to break its guarantees through concurrency, delayed delivery, replay, key rotation, crash recovery, clock faults, stale state, and privileged-operator misuse.

Repository evidence at the exact implementation baseline:
- OrchestratorLedger uses transactionSync for local SQLite transaction boundaries, JTI consumption, semantic idempotency, and durable operation/outbox patterns.
- TenantDirectory has immutable reservations and signed short-lived permits.
- Those patterns do not establish cross-DO atomicity. TenantRegistry runtime and the proposed downstream Registry-operation acceptance protocol do not exist at this baseline.

No test in this document is represented as an executed test. All listed tests are future RED contracts.

## 2. Findings

### B9-HR-08 — Unknown operation from an earlier window does not block a later window

Severity: Critical  
Design evidence: Section 4.5 limits non-terminal uniqueness to tenant + operation type + scheduler namespace + scheduled window. Section 7 creates a new operation identity for each scheduled window.

Attack/failure sequence:
1. Window W1 dispatches to TenantDirectory.
2. The response is lost after the downstream side effect begins.
3. Registry correctly marks W1 unknown.
4. Window W2 creates a different stable operation_id because its scheduled_window_id differs.
5. W2 dispatches while W1 remains unknown.

The same tenant can now receive overlapping logical work despite the stated one-operation-at-a-time intent.

Required correction:
- Enforce a tenant/type/namespace-level unresolved-operation fence across all windows, not only within one window.
- A new window may create a queued record, but it cannot issue a permit while any earlier operation in that scope is accepted, running, unknown, or otherwise non-terminal.
- Release the fence only after a validated terminal receipt or auditable operator adjudication with explicit evidence.

Required tests: unknown W1 blocks W2 permit; completed W1 allows W2; terminal no-effect W1 follows the approved retry policy.

### B9-HR-09 — Permit-attempt retry conflicts with downstream operation uniqueness

Severity: Critical  
Design evidence: Section 8.2 says the first downstream acceptance is keyed by stable operation_id and exact replay returns the existing result. It also permits a new permit attempt after a terminal no-side-effect result.

These statements are incomplete together. If the downstream operation row is immutable and unique by operation_id, a later attempt cannot be accepted after the first attempt's terminal no-effect result without either replacing history or defining attempt rows.

Required correction:
- Model one immutable logical operation root keyed by operation_id and request_digest.
- Model append-only attempt rows keyed by operation_id + attempt_number + permit_id.
- Permit attempt N+1 is accepted only after attempt N has a signed/validated terminal no-effect receipt and the prior permit is expired beyond the downstream clock-skew bound.
- The operation root remains stable; attempt history is never overwritten.
- Define which downstream result codes qualify as terminal no-effect. Unknown, partial, accepted, or running never qualify.

Required tests: attempt N+1 after valid no-effect receipt; attempt N+1 rejected after unknown/partial result; same operation ID with changed digest conflicts; attempt history cannot be rewritten.

### B9-HR-10 — Permit signer recovery and key rotation are not closed

Severity: High  
Design evidence: Section 8.1 commits permit/outbox state before signing and says signing failure is recoverable by exact retry, but does not define how the exact signed capability is regenerated after a process crash or key rotation. Raw signed assertions are excluded from Registry storage.

Attack/failure sequence:
1. Registry commits permit claims and outbox row.
2. Signer produces the permit, but the worker crashes before dispatch.
3. Key rotates; old key becomes verify-only and private signing material is removed.
4. Recovery cannot recreate the same permit, while issuing a new permit may conflict with unknown delivery.

Required correction:
- Define permit states such as reserved, dispatchable, accepted, expired, revoked, and terminal.
- Define deterministic re-signing of identical claims by permit_id while the key is in a bounded drain-only signing state, or define a separately protected short-lived encrypted capability store.
- Key rotation must retain signing capability for pending pre-rotation permits until their expiry plus bounded delivery grace; emergency compromise revokes immediately and moves affected operations to operator_hold/unknown.
- Never silently mint a different permit ID for a potentially delivered permit.

Required tests: crash before send + rotation; crash after send + rotation; drain-only signing; emergency key revocation; no duplicate effect.

### B9-HR-11 — Scheduled run, snapshot, and operation creation are not one atomic admission

Severity: High  
Design evidence: Section 6 defines snapshot creation as its own transaction. Section 7 later says run admission atomically binds a snapshot and creates operations.

A crash between snapshot creation and run admission leaves orphan snapshots. More seriously, if a retry creates another snapshot before the run uniqueness row exists, it can bind a different catalog view to the same logical window.

Required correction:
- For scheduled runs, create the run row, snapshot header/items, and bounded operation rows in one Registry transaction.
- If an independent administrative snapshot endpoint is retained, clearly separate it from scheduler run snapshots and give it independent retention/accounting.
- The unique run key must be inserted before any external action and must make duplicate concurrent admissions converge on the same snapshot digest.

Required tests: crash/transaction abort at each insertion boundary leaves no partial run/snapshot/operation set; concurrent duplicate admission yields one immutable snapshot.

### B9-HR-12 — Global catalog revision and per-tenant revision are ambiguous

Severity: Medium  
Design evidence: Section 4.1 calls the tenant field registry_revision, while snapshot sections also use registry_revision for the catalog snapshot. Permit authorization depends on tenant revision.

A reader cannot determine whether a tenant mutation increments a global revision, a tenant-local revision, or both. This can invalidate cursor digests and authorization checks inconsistently.

Required correction:
- Define catalog_revision as a global monotonic sequence incremented for every catalog mutation.
- Define tenant_revision as a per-tenant monotonic sequence incremented only when that tenant's semantic state changes.
- Snapshot binds catalog_revision and records tenant_revision for each member.
- Permit binds tenant_revision; operation identity excludes both.
- Event uniqueness and ordering include catalog_revision.

Required tests: unrelated tenant mutation increments catalog_revision but not target tenant_revision; target mutation increments both; stale target tenant_revision blocks permit.

### B9-HR-13 — Audit coverage omits security-relevant operation and scheduler transitions

Severity: High  
Design evidence: Section 4.2 says each committed mutation creates one event, but fields and examples focus on tenant lifecycle mutations. Operation, permit, outbox, global pause, receipt reconciliation, and operator adjudication states are mutable elsewhere in the design.

A compromised scheduler or a recovery bug could alter operation state without an append-only explanation.

Required correction:
- Define append-only events for tenant lifecycle, global pause epoch, run admission, operation state transitions, permit issuance/revocation, outbox claims/terminal delivery, downstream acceptance/receipt reconciliation, and operator adjudication.
- Event rows must bind aggregate ID, previous/new state, actor or service identity, request/receipt digest, policy version, and timestamp.
- High-volume delivery attempts may be bounded summaries, but state-changing transitions and adjudications must never be omitted.
- Define event/projection consistency checks for all aggregates, not only tenant rows.

Required tests: every legal state transition emits exactly one event; failed transactions emit none; direct update/delete/replace attempts fail; projection/event mismatch blocks dispatch.

### B9-HR-14 — Scheduler identity and privilege separation remain underspecified

Severity: High  
Design evidence: Sections 7 and 12 require an authenticated scheduler identity but do not define its permissions or prove it cannot mutate tenant lifecycle, choose arbitrary windows, or access operator/attestation signing authority.

Required correction:
- Define explicit roles and allowlisted operations: tenant_operator, scheduler, auditor, provisioning_verifier, and permit_signer.
- Scheduler may admit a run, read bounded run state, and request delivery of already authorized outbox entries; it cannot enroll, activate, suspend, retire, change policy, or sign arbitrary permits.
- Tenant operators cannot mint provisioning attestations.
- Provisioning verifier cannot activate tenants.
- Permit signer accepts only Registry-authenticated, transactionally committed permit claims and cannot create tenant or operation records.
- Enforce role checks at the Registry boundary and bind role/audience/operation in every assertion.

Required tests: cross-role privilege matrix; scheduler attempts lifecycle mutation; signer receives forged claims; operator attempts self-attestation.

### B9-HR-15 — Downstream not-found can race with delayed original delivery

Severity: High  
Design evidence: Section 8.3 correctly says not-found is authoritative only if lookup is serialized with acceptance, but a lookup can still arrive before a delayed original request.

A strongly consistent lookup returning no row does not prove that a request already in the network will not arrive later.

Required correction:
- A not-accepted result is authoritative only after the prior permit's exp time plus maximum clock-skew and a defined delivery grace, and only after TenantDirectory's monotonic clock has advanced beyond that bound.
- TenantDirectory must reject all later arrivals carrying that expired permit.
- A new attempt is permitted only after this authoritative no-acceptance proof and the attempt policy in B9-HR-09.
- Before the expiry/grace barrier, not-found remains unknown.

Required tests: delayed old request after not-found; not-found before expiry; not-found after expiry but before downstream high-water advancement; valid not-accepted proof after all barriers.

### B9-HR-16 — Operation retention and cross-window deduplication are not bounded

Severity: Medium  
Design evidence: Sections 4.5 and 7 create durable operation records per tenant/window but do not define retention or compaction. Permanent deduplication is necessary, while unbounded full receipts and event payloads can exhaust DO storage.

Required correction:
- Preserve a permanent compact operation tombstone containing stable operation_id, request_digest, terminal state, and receipt digest.
- Retain full non-secret diagnostic detail only for a policy-bounded period; do not delete the deduplication identity or append-only event history.
- Define capacity alarms and a hard admission threshold that stops new runs before storage exhaustion.
- Include cross-window unresolved-operation fencing from B9-HR-08.

Required tests: compaction preserves deduplication; old completed window cannot replay; capacity threshold blocks admission without partial writes.

### B9-HR-17 — Assertion key revocation can race signature verification and commit

Severity: High  
Design evidence: Section 9 verifies cryptographic signature before the Registry transaction and revalidates time/revision inside it, but does not bind key-policy state to the transaction.

If key policy changes between verification and commit, a revoked key may authorize a mutation after revocation.

Required correction:
- Persist the accepted key-policy version and key status in Registry-owned durable policy state.
- Verify signature outside the transaction, then re-check key ID, purpose, environment, policy version, and revocation status inside the same transaction that consumes JTI and mutates state.
- Key rotation/revocation updates that durable policy state through the same serialized Registry authority.
- Secret material remains outside storage; durable policy metadata is the transactional revocation authority.

Required tests: revoke-before-commit race; policy-version mismatch; verify-only expiry; revoked key replay; rollback leaves no JTI/event.

### B9-HR-18 — Assertion semantic replay and JTI consumption semantics are ambiguous

Severity: Medium  
Design evidence: Section 9 allows an exact change_id + digest replay but also says a consumed JTI is rejected. It does not say whether a fresh JTI used for an exact semantic replay is itself consumed and audited.

If the fresh JTI is not consumed, the same signed assertion may be reused for a different request until expiry. If it is consumed without an audit record, the security ledger has an unexplained state change.

Required correction:
- A previously consumed JTI is always rejected, including when change_id matches.
- A fresh valid JTI for an already committed exact change_id + digest is consumed transactionally and records an idempotent_replay audit event without incrementing tenant_revision.
- Same change_id with a different digest conflicts and does not mutate tenant state.
- A rolled-back transaction consumes neither JTI nor event.

Required tests: fresh-JTI exact replay is consumed once and returns original result; replay of that JTI is rejected; changed digest conflicts; transaction abort rolls back both consumption and replay event.

### B9-HR-19 — Provisioning attestation freshness after activation is undefined

Severity: Medium  
Design evidence: Section 5 requires current attestation on resume; Section 10 defines expiry, but no rule determines whether an already active tenant remains eligible after its attestation expires or its verifier key is revoked.

Required correction:
- Define attestation validity at enrollment and activation.
- Define whether expiry is a hard dispatch gate, a renewal deadline, or historical provenance only.
- Define key compromise response for previously accepted attestations and whether it forces affected tenants to suspended/unknown pending re-verification.
- Do not silently auto-suspend based on an unreviewed wall-clock event; define a durable, auditable policy transition.

Required tests: expired attestation before activation; expiry while active; verifier key revocation; renewal and reactivation; no dispatch while required evidence is unresolved.

### B9-HR-20 — Operation and outbox state machines are not fully enumerated

Severity: High  
Design evidence: Sections 4.5 and 8 name state fields and describe recovery in prose, but do not enumerate all legal transitions, forbidden transitions, retry ceilings, or terminal result codes.

This permits inconsistent implementations to interpret unknown, retryable_failure, accepted, and terminal differently.

Required correction:
- Publish explicit state-transition tables for run, operation, permit, and outbox aggregates.
- Define exact terminal receipt taxonomy, attempt ceilings, backoff bounds, dead-letter/operator_hold behavior, and whether a terminal failure is retryable in the same window.
- No transition from unknown to queued/permit_issued without the authoritative recovery proof required by B9-HR-09 and B9-HR-15.
- Enforce transitions transactionally and emit audit events under B9-HR-13.

Required tests: every allowed transition, every forbidden transition, attempt exhaustion, stale outbox claim generation, unknown-state recovery, and terminal receipt substitution.

### B9-HR-21 — Snapshot/run filter semantics can silently omit newly eligible tenants

Severity: Medium  
Design evidence: Section 6 says the snapshot uses a deterministic filter, but does not specify whether lifecycle eligibility is part of that filter or whether it contains the full authorized tenant scope.

If active-only filtering is used, a tenant activated after snapshot creation is omitted until a later window. That may be acceptable, but the behavior is not stated and can cause false completeness claims.

Required correction:
- Scheduler snapshot enumerates the full approved tenant scope for the scheduler namespace, independent of lifecycle state.
- Permit issuance applies the current active-state check.
- Run summary distinguishes snapshot members, dispatch-eligible members, skipped members, and members deferred to a later window.
- A run never claims full catalog reconciliation if it only processed its immutable snapshot.

Required tests: tenant activation after snapshot is deferred; suspension after snapshot is skipped; page sequence remains stable; run summary reports exact counts.

## 3. First hostile-review disposition

The first hostile review found B9-HR-08 through B9-HR-21. Those findings were treated as blocking design defects, not implementation tasks. Their required corrections were incorporated into subsequent documentation-only commits and then re-reviewed against the final design SHA recorded in Section 6.

The final review does not infer that the future runtime implements these controls. All controls remain design requirements and must be proven by RED tests and exact-head evidence after owner approval.

## 4. Expanded RED test inventory

The original 20 REG-* contracts remain mandatory. Add:
- REG-RUN-03: unresolved operation from prior window blocks new-window permit.
- REG-RUN-04: operation tombstone survives compaction and prevents old-window replay.
- REG-ATT-03: expiry/revocation policy for attestation after activation is enforced.
- REG-AUTH-05: fresh-JTI exact semantic replay consumes JTI and appends replay event.
- REG-AUTH-06: key revocation racing mutation commit is serialized and denied.
- REG-PMT-01: permit signing recovery works after crash and bounded key rotation.
- REG-PMT-02: emergency key revocation moves pending operations to operator_hold without replay.
- REG-PMT-03: permit attempt N+1 requires authoritative terminal no-effect proof for attempt N.
- REG-PMT-04: downstream operation root and append-only attempt rows prevent duplicate side effects.
- REG-OUT-01: scheduler run, snapshot, and operation admission are all-or-nothing.
- REG-OUT-02: stale outbox claim cannot change terminal operation state.
- REG-REC-01: delayed delivery cannot be accepted after authoritative not-accepted barrier.
- REG-AUD-02: all run/operation/permit/pause/receipt/adjudication transitions emit append-only events.
- REG-ROLE-01: scheduler, tenant operator, auditor, verifier, and signer privilege matrix is enforced.
- REG-SNP-04: activation/suspension during enumeration produces the defined deferred/skipped summary.
- REG-REV-01: catalog_revision and tenant_revision advance independently as specified.

Every test must be observed failing before the relevant implementation. None has been run as part of this design-only PR.

## 5. Superseded first-pass decision

The first-pass DESIGN_CHANGES_REQUIRED status is superseded by the final re-review below. It remains correct that no runtime implementation or operational action is authorized.


## 6. Second hostile review — final engineered revision

Reviewed design SHA: 15fb4966291e2a373cc16deea4f742da44b7031b  
Reviewed implementation baseline: 7ce3a019b1906d729fb6c335df83a1ec3cdbf53f  
PR #612 head at review: 15fb4966291e2a373cc16deea4f742da44b7031b  
Review scope: document-level adversarial review only; no runtime code or executable tests were added.

### 6.1 Closure matrix

| Finding | Final disposition | Evidence in design |
|---|---|---|
| B9-HR-08 Cross-window unknown operation | Resolved | Dispatch-active fence spans all scheduled windows; later operation cannot receive a permit while earlier operation is active |
| B9-HR-09 Permit attempt / operation uniqueness | Resolved | Stable operation root plus append-only parent and page attempt identities; no-effect receipts and expiry barrier required |
| B9-HR-10 Signer recovery and key rotation | Resolved as a protocol; rollout remains gated | Reserved permit claims, deterministic re-signing, drain_only key state, revocation_pending and downstream policy acknowledgement |
| B9-HR-11 Atomic run/snapshot/operation admission | Resolved | One Registry transaction creates run, immutable snapshot, and up to 500 operation roots |
| B9-HR-12 Catalog vs tenant revision | Resolved | catalog_revision is global; tenant_revision is per tenant; snapshot and permit bind the correct one |
| B9-HR-13 Audit coverage | Resolved | Append-only events cover tenant, pause, run, operation, permit, outbox, receipt, and adjudication transitions |
| B9-HR-14 Scheduler privilege separation | Resolved | Explicit tenant_operator, scheduler, auditor, provisioning_verifier, and permit_signer role matrix |
| B9-HR-15 Delayed delivery / not-accepted race | Resolved | Not-accepted requires permit expiry + clock skew + delivery grace and downstream high-water advancement |
| B9-HR-16 Retention and storage exhaustion | Resolved as fail-closed policy; capacity value remains an owner gate | Permanent compact operation tombstones and audit events; measured storage budget and admission threshold required |
| B9-HR-17 Assertion key revocation race | Resolved | Durable key-policy metadata is revalidated in the same Registry transaction as JTI consumption and mutation |
| B9-HR-18 Semantic replay and JTI semantics | Resolved | Fresh JTI exact replay is consumed and audited; previously consumed JTI always rejects |
| B9-HR-19 Attestation expiry semantics | Resolved by explicit v1 default | Historical provenance while active; fresh attestation for activation/resume; verifier compromise enters evidence_review |
| B9-HR-20 State machines and retry bounds | Resolved | Run, operation, permit, Registry outbox, Directory parent/page, and retry ceilings are explicit |
| B9-HR-21 Snapshot scope and fairness | Resolved | Full approved scope snapshot; 500 operation roots, 50 dispatch cap, deterministic fairness and exact deferred/skipped dispositions |
| B9-HR-22 Directory acceptance crash recovery and pagination | Resolved | Permit JTI + operation root + attempt + outbox + event are atomic; page child IDs bind parent attempt/page attempt/cursor; durable continuation |
| B9-HR-23 Permit-key revocation propagation | **Open implementation gate** | Registry revocation is not claimed effective until TenantDirectory acknowledges the new verifier-policy revision; bounded propagation must be demonstrated |
| B9-HR-24 Suspension/retirement drain | Resolved | Final suspended/retired state waits for operation terminal receipts, not merely permit acceptance |
| B9-HR-25 Global pause semantics | Resolved | Pause blocks new permits; already accepted work continues and is not falsely reported cancelled |
| B9-HR-26 Run capacity/fairness | Resolved | Snapshot contains up to 500; run creates bounded roots and dispatches at most 50 using deterministic fair ordering |
| B9-HR-27 Event sequence integrity | Resolved | Aggregate revision ordering plus append-only UPDATE/DELETE/REPLACE rejection tests |
| B9-HR-28 Snapshot immutability | Resolved | Snapshot header/items are immutable; expiry is derived from timestamps, not a mutable header state |
| B9-HR-29 Page-level retry identity | Resolved | Child operation ID includes parent attempt, page sequence, page attempt, and cursor digest |

### 6.2 Remaining mandatory owner/implementation gates

These are not permission to start implementation. They must be resolved or evidenced before the corresponding runtime component can be enabled:

1. Identify and approve the authoritative provisioning verifier, evidence source, and trust owner.
2. Pin the scheduled-window cadence and scheduler namespace policy. Cron remains out of scope.
3. Measure and approve the SQLite storage budget, hard admission threshold, and diagnostic retention; permanent tombstones and audit events remain retained.
4. Bind real operator identities to the role matrix and decide whether retirement/adjudication requires dual control.
5. Define evidence and authorization for operator adjudication of long-lived unknown/partial operations.
6. Pin snapshot TTL, snapshot cap, permit lifetime, clock skew, delivery grace, concurrency, retry ceilings, and page continuation batch size using capacity and failure-injection evidence.
7. Demonstrate a bounded, fail-closed permit-key policy propagation/acknowledgement mechanism across every TenantDirectory verifier. Until then, permit signing and Registry fan-out remain disabled.
8. Select and test the Directory durable continuation mechanism (Durable Object alarm or existing durable dispatcher) without enabling Cron.

### 6.3 Residual risk and evidence boundary

The design deliberately does not claim:
- cross-Durable-Object ACID transactions;
- exactly-once network delivery;
- instantaneous permit-key revocation before downstream verifier acknowledgement;
- cancellation of work already accepted by TenantDirectory;
- success based only on timeout, lease expiry, missing response, or a status label.

No RED test has yet been implemented or executed. The 20 original REG-* tests and all added REG-* contracts are future requirements. The latest GitHub workflow observation for the design head showed Full History Secret Scan pending; no passing result is claimed here. The change is documentation-only.

## 7. Final review decision

<badge color="success">DESIGN_READY_FOR_OWNER_APPROVAL</badge>

The second hostile review found no remaining unresolved critical/high design contradiction in the protocol itself. B9-HR-23 and the other items in Section 6.2 remain hard pre-implementation/enablement gates requiring concrete evidence and owner decisions.

This is approval readiness for the design document only. It is not approval to create RED tests, implement TenantRegistry runtime, provision keys/secrets, add bindings, enroll tenants, enable Cron, mutate Staging/Production, merge, or deploy. Those actions remain blocked pending the user's explicit approval and the separately listed gates.
