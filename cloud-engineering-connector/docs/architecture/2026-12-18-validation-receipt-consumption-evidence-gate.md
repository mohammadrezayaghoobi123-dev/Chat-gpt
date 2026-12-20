# Validation Receipt Consumption Contract — Evidence Gate (2026-12-18)

## Status

**DESIGN / IMPLEMENTATION BLOCKED BY MISSING AUTHORITATIVE INPUTS.** This document records the concrete Ledger contract required before a Validation Receipt can authorize `VALIDATING → READY`. It does not add an endpoint, mutate runtime state, or claim the quarantine-release liveness gap is fixed.

Base evidence: Ledger schema-v32 branch head `2873067b192640fcaf0b477f5386ef5f875d0be6`.

## 1. Verified implementation facts

1. Schema v32 stores immutable Validation Receipt metadata and one-time JTI consumption rows. The stored token value is not persisted; only its SHA-256 digest is.
2. Receipt claims bind environment, Task/Tenant/Project, Task version, Lease generation, evidence digest, Registry revision, Membership revision, result, issuer/audience/purpose, issue/expiry time, and JTI.
3. `transitionTask` is an ordinary worker operation. It verifies a worker assertion, requires a live execution Lease owned by that worker, checks the assigned executor, consumes the assertion, and applies the ordinary transition inside a Ledger transaction.
4. The ordinary worker transition path is not a valid Validation Authority path. The Validation Authority must not impersonate an executor or borrow a worker assertion.
5. The existing Registry claim-attempt table has attempt numbers and mutable claim lifecycle fields; no independently authoritative monotonic Registry revision or terminalization receipt was established by this inspection.
6. Membership authorization fences expose membership version and authorization epoch, but a fence row alone is not proof that the current external membership remains active or that the exact membership snapshot was authoritatively revalidated.
7. The Task row has version/state and tenant/project scope. The inspected Task storage schema does not expose a durable per-Task environment column. Environment must come from an authenticated, deployment-controlled Ledger scope—not a caller-supplied request field.
8. No Ledger-owned Artifact Verifier receipt store/API was found in the inspected transition path. A worker-supplied digest is explicitly insufficient.
9. Schema v32 does not persist a request idempotency-key digest or a replayable response snapshot for consumeValidationReceipt; an API-level idempotent retry contract therefore requires a subsequent additive schema change.

## 2. Hard blockers — do not implement a state transition until resolved

| Input | Current evidence | Required authority |
|---|---|---|
| Environment | Not a proven Task-owned field | Deployment-controlled Ledger environment identity, bound to the Validator request |
| Artifact evidence digest | No authoritative Artifact Verifier receipt/API in the inspected Ledger path | Immutable verifier receipt whose digest is recomputed/verified by the trusted verifier boundary |
| Registry revision | Claim-attempt history only; no proven monotonic revision or signed terminalization receipt | Registry-owned monotonic revision plus a verifiable scoped snapshot/terminalization proof |
| Membership revision | Authorization fence has membership version/epoch | Authoritative active-membership snapshot or signed membership assertion with monotonic version/epoch and revocation check |
| Validator identity | Ed25519 receipt primitive exists; no deployed/configured independent Validator authority is proven | Isolated Validator service identity, key custody, public-key distribution, rotation policy and runtime binding |
| Request idempotency | Schema v32 stores JTI consumption but not request-key identity or a replayable response | Ledger-owned request-key digest, caller/operation scope, uniqueness fence and immutable result snapshot |
| Scheduler resume | No verified `task.validated` consumer established here | Idempotent consumer that accepts only Ledger-committed validation events and safely schedules READY Tasks |

**Fail-closed rule:** never fill an unavailable revision with `0`, infer a Registry revision from attempt_number, treat a linkage digest as terminalization proof, or accept a digest supplied by the request caller.

## 3. Required Ledger API boundary

Implement a dedicated Ledger-owned operation (proposed name: `consumeValidationReceipt`) rather than extending ordinary `transitionTask` worker authorization.

The operation must accept only:
- the signed receipt token;
- a transport/request idempotency key;
- authenticated service-to-service caller identity for the Validator channel, if the deployment architecture requires it.

It must not accept caller-authoritative values for Task state/version, Lease generation, environment, Artifact digest, Registry revision, Membership revision, actor role, Audit hash, or Outbox payload.

Before opening the commit transaction, the Ledger must:
1. Load its deployment-controlled environment identity and the pinned Validation public-key set.
2. Load the durable key-policy high-water and reject policy rollback, stale policy, unknown key IDs, or invalid rotation overlap.
3. Parse the receipt strictly and verify Ed25519 signature, issuer, audience, purpose, exact claim set, short lifetime, and canonical encoding.
4. Resolve the Task, Lease, Artifact Verifier receipt, Registry proof, and Membership authority snapshot from their authoritative stores.
5. Construct the expected receipt scope exclusively from those trusted snapshots and compare every claim exactly.

Then, inside one synchronous Ledger transaction, re-read and fence every mutable row used by the preflight:
1. Task still exists in the same Tenant/Project, remains `VALIDATING`, and has exactly the receipt Task version.
2. Lease generation and lease ownership/expiry state still match the authoritative validation snapshot; a stale or invalidated generation is rejected.
3. Artifact, Registry, and Membership evidence revisions/digests still match the verified snapshot; any changed version rejects the operation.
4. JTI has not been consumed; the receipt remains within its issue/expiry window.
5. Insert one immutable receipt record (if not already durably recorded) and one immutable JTI consumption row.
6. Update Task from `VALIDATING` to `READY` with compare-and-swap on Task version and state.
7. Append the hash-chained Audit event and enqueue exactly one idempotent `task.validated` Outbox event.
8. Commit all writes together. Any failed fence, uniqueness conflict, Audit failure, or Outbox failure rolls back the entire transition.

**Request idempotency and lost-response retry contract (required; not implemented by schema v32):**

- Derive a request-key digest from the high-entropy client idempotency key and bind its uniqueness to the authenticated Validator principal, Ledger environment, and operation. Persist the digest, receipt digest, exact Task/Tenant/Project scope, resulting Task version, and original Audit/Outbox identifiers in an immutable Ledger-owned result record. Never persist the raw idempotency key or bearer receipt token.
- Same authenticated principal + environment + operation + idempotency-key digest + receipt digest + exact scope, after a committed consume: return the stored original success result and resulting `READY` Task version. Do not write another receipt consumption, Task transition, Audit event, or Outbox event.
- Same idempotency key with a different receipt digest or scope: reject as an idempotency conflict.
- Same JTI with a different idempotency key, principal, environment, or receipt digest: reject as replay/conflict. Do not infer that it is a safe retry merely because the Task is already `READY`.
- Concurrent identical requests must converge on the one committed result using a unique constraint/CAS and a read-after-conflict path. If the prior transaction's outcome cannot be determined, return an indeterminate/retryable transport result without creating new effects.
- This requires an additive migration and tests; do not claim schema v32 already supports it.

The exact semantics for whether a validation Lease is retained, released, or invalidated must be explicitly specified and tested. Do not silently reuse the worker execution Lease semantics.

## 4. Scheduler consumer contract

The Scheduler consumer must:
- accept only a Ledger-originated, authenticated `task.validated` event;
- bind event ID, Task ID, Tenant/Project, resulting Task version, Validation JTI and receipt digest;
- be idempotent under duplicate delivery and safe under out-of-order delivery;
- re-read Ledger state and require `READY` plus the exact resulting version before scheduling;
- never schedule from an uncommitted event or directly from a Validator callback;
- record a durable consumer receipt and expose reconciliation for lost/duplicate delivery;
- preserve tenant/project isolation and existing Admission/Lease fences.

## 5. Required negative tests

At minimum, test:
- wrong issuer, audience, purpose, environment, signature, key ID, key-policy revision, non-canonical payload, unknown claim, missing claim, invalid result, expiry and future issue time;
- key-policy rollback, predecessor-key expiry, duplicate JTI, replay across Task/Tenant/Project;
- Task version/state race, Task deletion, Task scope mismatch;
- Lease generation rollover, expiry, reassignment, and quarantine-release invalidation;
- Artifact evidence replacement or verifier receipt revocation;
- Registry revision rollback/change and absent terminalization proof;
- Membership version/epoch change, revocation, missing authority snapshot;
- transaction rollback if Task update, Audit append, or Outbox enqueue fails;
- identical retry after lost response returns the original result with no duplicate Audit/Outbox writes;
- same idempotency key with a different receipt digest/scope is rejected; same JTI under a different key/principal/environment is rejected as replay; concurrent identical requests converge on one result;
- duplicate/out-of-order Scheduler delivery and Ledger-state mismatch;
- production/staging environment cross-over.

Unknown authority inputs must produce a rejected/blocked result, not a passing test fixture with fabricated revisions.

## 6. Acceptance gates

- [ ] Independent Validator service exists and its runtime/key custody is independently evidenced.
- [ ] Deployment-controlled environment identity is bound to the Ledger instance.
- [ ] Artifact Verifier receipt store/API is authoritative and independently tested.
- [ ] Registry monotonic revision and terminalization proof contract is implemented.
- [ ] Membership authority snapshot/revocation contract is implemented.
- [ ] Dedicated Ledger receipt verification + atomic consume transaction is implemented.
- [ ] Failure injection proves Task, JTI, Audit and Outbox are all-or-nothing.
- [ ] Scheduler `task.validated` consumer is implemented and replay/reconciliation tested.
- [ ] Cross-repository contract tests cover Validator ↔ Ledger ↔ Scheduler.
- [ ] CI, security scans and exact commit evidence are green; historical secret-scan findings are separately resolved.

Phase 03 in this evidence gate means the implementation and cross-repository qualification of the independent Validation Authority, Ledger-owned receipt verification/consumption, authoritative Artifact/Registry/Membership evidence, and idempotent Scheduler resume path. Until all applicable gates pass, the quarantine-release liveness gap remains **OPEN** and this Phase 03 scope remains **BLOCKED**.

## 7. Scope and safety

This is a documentation-only contract commit on a feature branch stacked on PR #728. It must remain Draft. No default/Main branch, Production resource, secret, binding, migration execution, merge, or deployment is changed by this document.
