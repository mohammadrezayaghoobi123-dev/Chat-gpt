# Execution Start Reservation and Revocation Contract

**Date:** 2026-12-03  
**Status:** Owner-approved semantic contract; implementation gate OPEN  
**Target:** Current main integrated through PR #557  
**Deployment:** Not included. No Worker, Durable Object, secret, namespace, Cron, Staging, or Production resource is changed by this contract.

## 1. Owner decision

The owner approved this v1 rule:

- A membership or project-policy revocation that commits before the durable Start Reservation must prevent execution start.
- The Start Reservation is the authorization linearization point. Its commit must be serialized inside the per-tenant TenantDirectory authority against membership and policy mutations.
- Once the immutable reservation commits, the system does not claim that an already-authorized external side effect can be canceled. No cross-Durable-Object ACID or absolute post-reservation cancellation guarantee is claimed.
- An uncertain RPC outcome is retried using the same stable startReservationId. Recovery must not create a second reservation merely because an acknowledgement was lost.

This decision does not approve any runtime activation, secret creation, Cloudflare mutation, Staging acceptance, or Production release.

## 2. Current source facts

1. Current-main TenantDirectory.revokeMembership() changes membership status/version, disables affected active policies, advances each distinct policy-scope epoch, and appends the audit event inside one transactionSync transaction.
2. Current-main TenantDirectory.authorizeProjectAction() reads membership status/version, the policy-scope epoch, and the selected exact-or-wildcard rule in one synchronous transaction.
3. PR #557 now implements the source-level two-phase execution-start path: Ledger preflight persists a durable PREPARED attempt, TenantDirectory serializes membership/policy revalidation with an immutable Start Reservation, and Ledger finalization re-reads Task/Receipt/Lease before consuming the signed Start Permit and committing the Lease in one Ledger-local transaction. The system does not claim cross-Durable-Object ACID.
4. Durable Objects have independent storage transactions. A Ledger transaction and a TenantDirectory transaction cannot be described as one ACID transaction.
5. The currently inspected live Cloudflare inventory does not establish a deployed TenantDirectory, OrchestratorLedger, Admission Signer binding, or execution-permit key configuration. Source code or Wrangler configuration is not live-runtime evidence.

## 3. Authority and ownership

- **TenantDirectory is the sole authority** for membership, policy state, policy-scope epochs, and the immutable decision to reserve an execution start.
- **OrchestratorLedger is the sole authority** for Task, Lease, Lease Generation, and Ledger-side one-time permit consumption.
- **The isolated Admission Signer** is the recommended cryptographic signing boundary for per-tenant Ed25519 Start Permits. It is not an HSM/KMS. Its master wrapping-key secret remains a trust root and must not be bound to the application Worker or TenantDirectory.
- **OpenClaw or another executor** receives only the task and the resulting fenced Lease contract. It receives no TenantDirectory signing key, admission signer master key, or broad Backend credential.

No second policy database, second Lease writer, or generic execution proxy is introduced.

## 4. Reservation protocol

### Phase A — Ledger preflight

The Ledger authenticates the executor using its existing tenant/project/task-scoped Worker assertion. It reads the Task, its immutable Admission Receipt, and the current Lease row without holding a SQLite transaction across an RPC.

It derives the expected next Lease Generation and a deterministic request digest over:

- Tenant, Project, Task ID and canonical Task digest;
- Admission ID and Admission Receipt JTI;
- Task version and exact Task state;
- executor identity;
- expected next Lease Generation;
- membership ID/version;
- policy-scope epoch, selected policy-rule version, decision ID, action and resource digest;
- the stable startReservationId.

The Ledger does not accept a caller-supplied policy snapshot as authority. It uses only the stored Admission Receipt projection and authenticates the call to TenantDirectory as the Ledger service principal.

### Phase B — TenantDirectory reservation

The Ledger calls the selected TenantDirectory object through its internal Durable Object binding. The call carries a narrowly scoped, short-lived, authenticated service assertion bound to Tenant, Project and Task.

Inside one TenantDirectory transactionSync transaction, reserveExecutionStart(input) must:

1. Verify the internal Ledger caller assertion and exact Tenant/Project/Task scope.
2. Verify that the current membership exists, is active, and exactly matches the receipt's membership ID and version.
3. Verify that the current policy-scope epoch equals the receipt's epoch.
4. Re-select the current exact-resource-or-wildcard policy rule using the same precedence as authorizeProjectAction(); require allow effect and exact equality of selected rule version, decision ID, selected resource digest, action and resource digest to the Admission Receipt.
5. Verify the Task digest and all reservation fields are internally consistent with the caller-authenticated Ledger projection.
6. Insert one immutable reservation record with a stable startReservationId, request digest, admission identity, policy snapshot, Task version/state, executor and expected Lease Generation.
7. Enforce uniqueness for startReservationId and for the tuple (tenant_id, project_id, task_id, lease_generation).

The reservation insert is the authorization linearization point. Because both this insert and revokeMembership() serialize through the same TenantDirectory storage transaction, exactly one of these orderings applies:

- Revocation commits first: reservation fails with a stable authorization-stale result and no reservation row is created.
- Reservation commits first: the reservation remains valid after later revocation; the system makes no promise that an already-authorized external effect can be recalled.

An exact retry of the same startReservationId and request digest returns the same reservation. Reusing the ID with different claims or trying to reserve the same Task/Lease Generation under a different ID is a conflict.

### Phase C — Ledger finalization

After TenantDirectory returns the reservation/permit, the Ledger starts a new synchronous SQLite transaction and re-reads the Task and Lease. It must:

1. Require exact equality with the Task version/state, executor, Admission Receipt JTI/digest, reservation ID and expected Lease Generation used in preflight.
2. Verify the Start Permit with a trusted per-tenant public key resolved from TenantDirectory/Signer metadata. The public key supplied by the caller or embedded in the permit is never trusted by itself.
3. Verify issuer, audience, key ID, signature, JTI, validity window, Tenant, Project, Principal, Admission ID, Task digest, expected Task version/state, executor, reservation ID, operation and Lease Generation.
4. Consume the permit JTI and reservation ID using unique constraints in the same transaction that consumes the Worker assertion and creates/updates the execution Lease.
5. Store start_reservation_id and the permit JTI against the resulting Lease Generation for idempotent recovery.
6. Return the result only after the transaction commits.

A changed Task, changed Lease Generation, competing executor, consumed permit JTI, or conflicting reservation must produce no Lease update and no partial assertion/permit consumption. A SQLite abort must roll back all Ledger-local writes together.

## 5. Retry and recovery semantics

- **Lost TenantDirectory response:** retry the same startReservationId and request digest. Directory returns the same immutable reservation.
- **Signer unavailable after reservation commit:** keep the reservation. Retry permit issuance for that same reservation; do not insert a second reservation.
- **Lost Ledger acknowledgement after Lease commit:** the Ledger recognizes the same startReservationId and Lease Generation and returns the original committed result without creating a new Lease Generation or consuming another permit.
- **Lease or Task snapshot changed before Ledger finalization:** reject the stale finalization. Do not silently overwrite the new Task or Lease, and do not consume its Worker assertion or permit. In the same Ledger-local transaction, append an immutable `orchestrator_execution_start_fence_events` row binding the stale Directory reservation, request digest, claim operation, expected/observed Task version, expected/observed Lease generation, and exact stale reason. The Directory reservation remains immutable and is never deleted or updated. The fenced `claimOperationId` is terminal and replays as `EXECUTION_START_STALE`; a new logical claim must use a new signed operation ID and a fresh Directory reservation for the next generation `max(current Lease generation, highest fenced generation) + 1`.
- **Legacy Task or legacy Receipt without complete policy snapshot:** fail closed. Do not synthesize action, resource, membership, epoch, decision or permit claims from current state.
- **Signer/key unavailable, key revoked, unknown key ID, invalid signature, expiry, or malformed claims:** fail closed before Lease creation.
- **Post-reservation external effects:** the durable reservation is the boundary. The system may report the later revocation, but must not claim it canceled an external effect already authorized after that boundary.

## 6. Required data constraints

### TenantDirectory

An append-only reservation table records at least:

- start_reservation_id (primary key);
- request_digest;
- tenant_id, project_id, principal_id;
- admission_id, admission_receipt_jti, task_id, task_digest;
- membership_id, membership_version;
- policy_scope_epoch, policy_rule_version, policy_decision_id, action, resource_digest;
- task_version, task_state, executor_id, lease_generation;
- created_at.

The reservation itself is immutable. Permit issuance/reissuance, if stored, is a separate append-only record keyed by permit JTI and references the same reservation ID. Permit refresh must never create a new reservation.

### OrchestratorLedger

The Ledger records one-time consumed permit JTIs and the stable reservation ID used for each resulting Lease Generation. Uniqueness prevents a second executor or replay from creating another Lease for the same reservation.

The Ledger also records stale Phase-C finalizations in an append-only `orchestrator_execution_start_fence_events` table (schema v19). Fence rows are keyed by the immutable Directory reservation ID and uniquely bind the tenant/project/task/Lease Generation and claim operation. They preserve the request digest, preflight and observed Task versions, preflight and observed Lease generations, failure reason, and timestamp. Fence rows have no update/delete path. Future generation selection uses the maximum of the persisted Lease generation and the latest fenced generation; historical Directory reservations and their audit records remain untouched.

Existing v15 receipts are not backfilled with policy fields that were not captured at admission. New admission claims must bind action and resource digest before the Ledger can permit a start. Any additive schema migration must be monotonic, marker-guarded, and tested for one-time execution and reconstruction.

## 7. Adversarial acceptance matrix

| Case | Expected outcome |
|---|---|
| Membership revoked before reservation | Deny; no reservation, Lease, consumed permit or consumed Worker assertion |
| Policy disabled/epoch advanced before reservation | Deny; no reservation or Ledger side effect |
| Reservation commits, then membership is revoked | Reservation remains valid; no claim that external effects are canceled |
| Reservation and revocation race | Result corresponds to the actual TenantDirectory transaction order; no partial mutation |
| Exact reservation retry after lost acknowledgement | Same reservation ID and request digest; one reservation row |
| Same reservation ID with different Task/Executor/Generation | Conflict; no second reservation |
| Different reservation ID for the same Task/Lease Generation | Conflict |
| Task version/state or Lease Generation changes before finalization | Deny; no Lease or permit consumption; append one immutable Ledger Fence; a new operation ID may retry only at the next generation |
| Wrong tenant, project, principal, task digest, action, resource or executor | Deny; no Ledger side effects |
| Invalid signature, unknown/revoked key, wrong issuer/audience, expiry | Deny; no Lease |
| Permit JTI replay or second executor | Deny; preserve first committed Lease |
| SQLite failure during Ledger finalization | Roll back Lease, consumed permit, reservation consumption and Worker assertion together |
| Durable Object eviction after reservation, before Ledger commit | Retry same reservation; no duplicate reservation |
| Durable Object eviction after Lease commit, before response | Return idempotent committed result; do not allocate another generation |
| Legacy Task/Receipt lacking complete admission snapshot | Deny; no inferred authorization fields |

## 8. Release gates

1. Exact-source tests pass on real SQLite-backed TenantDirectory and Ledger Durable Objects.
2. Revocation-before-reservation, reservation-before-revocation, and concurrent ordering tests pass.
3. Retry, eviction, permit replay, generation fencing and injected transaction failure tests pass.
4. Existing Ledger Lease, reconciliation, Outbox, migration and idempotency regression suites remain green.
5. Exact-head CI, syntax/Wrangler checks and full-history secret scan pass.
6. A separate data-impact plan covers v15 quarantine of legacy Task/Lease/Outbox state and a recovery rehearsal.
7. Only after source gates pass may a separate Staging plan be prepared. Live bindings, signer keys, namespaces, Cron and Staging/Production remain disabled until a separately reviewed operational change is approved.

**Current classification:** owner decision APPROVED; protocol specification RECORDED; source implementation partially verified; remaining adversarial and operational release gates remain OPEN; Staging/Production NOT AUTHORIZED.


## Exact-head stale-snapshot recovery verification — 2026-12-03

- Exact source ref: `bb4a5d371532a3e815aded56f9b8f2241377879b`.
- Ledger schema v19 adds append-only `orchestrator_execution_start_fence_events`; TenantDirectory reservation rows remain immutable and are not deleted or modified.
- Phase C now compares the Task's SQL version/state/updated_at and canonical task JSON, the complete Admission Receipt projection, and all persisted Lease fields against the Phase-A snapshot.
- A stale Task or Lease mismatch appends a Ledger Fence in the same local transaction as the stale result. The failed Worker assertion and Start Permit are not consumed, and no Lease is assigned by the stale operation.
- Preflight selects the next generation from `max(current Lease generation, highest fenced generation) + 1`. The old fenced operation ID is terminal; a fresh operation ID is required for a new reservation.
- Real Durable Object regression tests cover both post-reservation Task mutation (fence generation 1, recovery Lease generation 2) and post-reservation Lease mutation (fence generation 2, recovery Lease generation 3). They also assert Directory history retains the original reservations, Fence rows cannot be updated/deleted, and the original Worker assertion remains unconsumed.
- The initial RED test was observed on exact commit `85db69795b0ccca659fe4f3cf61473e8ee1ff7bd`: after a real Directory reservation and a Task mutation, the next claim failed because the same immutable Task/Generation reservation blocked reuse. The test then passed after the Ledger Fence/generation recovery implementation.
- Exact-head Cloud Engineering Connector CI run `47090366029`: **SUCCESS** — 220 Node tests; 31 Vitest files / 254 tests; npm audit 0 vulnerabilities; syntax checks and default/Staging Wrangler dry-runs succeeded. Post-deploy Staging smoke was **SKIPPED**.
- Exact-head Full History Secret Scan run `47090366204`: **SUCCESS** — PR diff, merge-resolution diffs, reachable Git object database, and fetched-ref/reachable-commit scans all completed.
- The PR remains Open/Draft, unmerged; formal GitHub review submissions remain 0. No live Cloudflare resources, Staging, Production, secrets, or namespaces were changed.
- Remaining gaps are separate: deterministic reserve-first/revoke-first ordering evidence, signing-key lifecycle, competing-executor/permit-JTI replay matrix, Scheduler provenance, retention/archival/cost controls, and live migration/rollback rehearsal.

**Current classification:** stale Task/Lease snapshot recovery is source-implemented and exact-head CI-tested; the broader protocol is still **NOT RELEASE-CLOSED**. Staging/Production remain **NOT AUTHORIZED**.



## 9. Signing-key retirement and in-flight Permit issuance

The following fail-closed invariants are now implemented and source-tested in PR #557:

1. Ordinary execution-start provisioning may create the first tenant signing key only when the tenant has no signing-key history. It may resume a key row that is already in `provisioning`. If no key is `active` and the tenant has a `verify_only` or `revoked` key, ordinary claim handling must not silently provision a replacement; it returns `EXECUTION_START_SIGNER_UNAVAILABLE` until an explicit authenticated rotation workflow exists.
2. The Signer RPC is an asynchronous trust boundary. After the signer returns a signature and the Directory verifies it against the captured public key, Directory re-reads the exact tenant/key row in its own local transaction. It returns the Permit only when the same key remains `active` and its public key and encrypted envelope are unchanged. If the key was retired or altered while signing was in flight, no Permit is returned; the immutable reservation remains for recovery.
3. These checks do **not** implement the missing tenant-key lifecycle API. Authenticated create/rotation, `active -> verify_only -> revoked`, in-flight rotation coordination, idempotent retry, and recovery after partial rotation still require a separately designed and tested lifecycle workflow.
4. A Permit already returned before a later key retirement is not retroactively described as canceled. The approved Start Reservation boundary and the existing short Permit validity window remain the governing execution semantics; no external-side-effect cancellation guarantee is claimed.

### Deterministic ordering evidence

- **Revoke-first:** membership revocation commits first; the subsequent Start Reservation is denied and no reservation row is created.
- **Reserve-first:** the immutable Start Reservation commits first; membership revocation then commits; an exact retry returns the same reservation ID and request digest with a fresh short-lived Permit under the still-active signing key. Exactly one Directory reservation row remains.
- A separate concurrent race test remains complementary. It does not replace these two deterministic ordering tests.


## 10. Executor binding and cross-task Permit replay

- A valid Worker Assertion is necessary but not sufficient to start execution. Before the Ledger asks TenantDirectory to reserve a Start, the authenticated Worker ID must equal the executor assigned in the current Task projection. A different valid Worker receives `ASSIGNEE_MISMATCH` before a Directory reservation, Ledger PREPARED attempt, Lease, Start Receipt, or Worker Assertion consumption is created.
- The Start Permit is bound to the exact Tenant, Project, Principal, Task ID and digest, Admission Receipt identity, membership/policy snapshot, executor, expected Lease Generation, claimOperationId, startReservationId and canonical request digest. Replaying a signed Permit from another Task/reservation must fail verification even when the signing key is valid for the same tenant.
- A rejected replayed Permit does not authorize or mutate a Lease and does not consume the Worker's Assertion. The Ledger's PREPARED intent and the immutable Directory reservation remain recoverable. An exact Retry of the same logical operation reuses that reservation and may obtain a fresh short-lived Permit; it must not allocate another reservation or inherit a different Task's Permit JTI.
- These semantics are source-tested with a valid-but-unassigned competing Worker and a real TenantDirectory response whose Permit is deliberately substituted from another Task. The test verifies rejection before Lease/Assertion consumption and successful retry using the same stable reservation.

