# Task Completion and Non-Human Hostile Review Contract

**Status:** Proposed contract; runtime implementation not established  
**Date:** 2026-12-04  
**Scope:** Orchestrator Ledger task completion, independent hostile review, exact-commit binding, and receiver-side fencing

## 1. Executive finding

The current candidate has a completion-path contract contradiction.

Source inspection at candidate `8404bdc97d5cac66ff1784ebf4ec372252816a5a` found:

1. `orchestrator-core.js` validates every transition actor as an authenticated actor, and `validateCompletion` requires the completion reviewer role to be `reviewer` or `owner`, distinct from the executor, with `approval.independent === true` and an exact `approval.commitSha === task.commitSha`.
2. `OrchestratorLedger.transitionTask` accepts only an `agent` worker assertion, then requires `actor.role === "agent"` and `workerId === actor.id` before calling the core transition function.
3. Therefore, the ordinary Ledger transition path cannot satisfy the core completion predicate: its actor is constrained to `agent`, while completion requires `reviewer` or `owner`.
4. `assertTaskCompletion` exists as a pure core helper, but the inspected Ledger implementation has no corresponding durable, transactionally fenced completion operation. A pure projection helper is not proof of a persisted completion.
5. The existing `transitionTask` path does provide useful atomic properties for ordinary transitions: it checks tenant/project/task scope, Admission Receipt, expected version/state, assigned executor, active Lease generation and expiry; it persists the Task, optionally enqueues Outbox work, and releases a Lease on terminal transitions in one storage transaction. The completion contract must preserve these controls rather than bypass them.

**Disposition:** `BLOCKED / NOT ESTABLISHED` for durable, independently reviewed task completion. This is a source-level contract finding, not proof that every external route is exploitable.

## 2. User-level policy constraint

A human reviewer is not a required dependency. Completion review must be implementable by a non-human, independently operating hostile-review authority.

However, merely labelling the executor's own output as "reviewed" is not independence. The reviewer must be a distinct machine principal with separate authority and verifiable evidence. A reviewer identity supplied by the executor, caller, or task payload is metadata, not authority.

The system must preserve the outcome vocabulary:

- `REJECTED`
- `DISPUTED`
- `PROVISIONALLY_SUPPORTED`
- `UNKNOWN`

An unavailable, incomplete, or non-executable review is `UNKNOWN`, not a pass and not a failure.

## 3. Required trust and identity boundary

The completion design must define, before runtime implementation:

- A fixed, allowlisted reviewer principal issued by an authority separate from the task executor.
- Separate reviewer signing authority/key custody; executor credentials must not mint reviewer assertions.
- A reviewer assertion bound to operation, task ID, tenant ID, project ID, exact task commit SHA, evidence digest, reviewer run ID, policy version, and a short validity window.
- A durable, immutable review receipt. Its identity and digest must be independently verifiable after process restart.
- Explicit separation between the executor's execution Lease and the review authority. The design must state whether the executor Lease is retained through review, replaced by a bounded review Lease, or invalidated at handoff. No implicit assumption is permitted.
- Fail-closed behavior if reviewer identity, key state, evidence completeness, commit binding, or lease state cannot be verified.

A new assertion role or signing principal must not be added until its authority, issuance path, rotation, revocation, and recovery behavior are specified and tested.

## 4. Atomic completion transaction

The future durable completion operation must, within one receiver-side transaction:

1. Load the Task by exact `taskId + tenantId + projectId`; require an Admission Receipt.
2. Require `state = REVIEW_PENDING` and exact `expectedVersion`; reject stale versions.
3. Verify the task's immutable commit SHA and evidence digest against the signed review assertion and review receipt.
4. Verify the reviewer is an allowlisted non-human principal, distinct from the executor, and that its assertion is valid, unexpired, unrevoked, operation-bound, and not previously consumed.
5. Verify the current execution/review Lease according to the explicitly selected handoff model; check owner, tenant, project, task, generation, and expiry at the write receiver.
6. Re-evaluate the completion acceptance predicate from persisted evidence, not caller-supplied booleans alone.
7. Persist the immutable review receipt and assertion consumption.
8. Transition the Task to `COMPLETED` with a version increment and a canonical audit record.
9. Enqueue the completion Outbox event with a stable idempotency key.
10. Invalidate or release the applicable Lease generation.
11. Read back and verify the Task, receipt, Outbox row, and Lease terminal state before commit.

Any failed predicate or SQL/storage exception must leave no partial completion, no receipt, no Outbox event, no consumed assertion, and no partially released Lease. Idempotent replay may return the original result only when all bound identities, digests, generations, and versions match exactly.

## 5. Hostile regression matrix

The implementation PR must include tests proving all of the following:

| Attack / fault | Required result |
|---|---|
| Executor attempts to approve its own work | Reject; no state change |
| Caller fabricates reviewer ID or `independent=true` | Reject; no state change |
| Reviewer assertion signed by executor key | Reject |
| Reviewer assertion from unknown, revoked, or expired principal | Reject |
| Review receipt references a different task or tenant/project | Reject |
| Review receipt references a different commit SHA or evidence digest | Reject |
| Task version/state changes after review begins | Reject stale completion |
| Executor Lease generation is stale, expired, or owned by another worker | Reject at receiver |
| Review assertion replayed for another task or operation | Reject |
| Duplicate exact completion request | Idempotent replay only |
| Outbox insert fails after Task update is attempted | Entire transaction rolls back |
| Review receipt insert fails | Entire transaction rolls back |
| Lease invalidation fails | Entire transaction rolls back |
| Worker/ledger restart between review and completion | Durable receipt and replay remain verifiable |
| Review evidence is incomplete or contradictory | `UNKNOWN` or `DISPUTED`; never auto-complete |

Tests must inspect persisted rows after each rejection and injected failure, not only returned response objects.

## 6. Required implementation sequence

1. Finalize the reviewer principal and signing-authority boundary.
2. Specify the execution-to-review Lease handoff model.
3. Add a dedicated durable completion operation; do not overload ordinary agent transition semantics.
4. Add exact-commit and evidence-digest binding.
5. Add atomic review receipt, Task transition, Outbox, and Lease updates.
6. Add the hostile regression matrix and transaction-failure injection.
7. Run exact-head unit/integration tests, type/syntax checks, migration/readiness checks, and full-history secret scanning.
8. Keep the PR Draft until evidence is complete. Staging acceptance is separate from CI; Production remains prohibited without explicit authorization and completed readiness gates.

## 7. Explicit non-goals and safety boundary

This ADR does not authorize:

- a human reviewer dependency;
- treating the executor as its own reviewer;
- accepting caller-provided reviewer metadata as authority;
- minting or rotating signing keys;
- changing database schema or production bindings;
- deploying to Staging or Production;
- merging this candidate or changing `main`.

## 8. Source anchors

Candidate source inspected:

- `cloud-engineering-connector/orchestrator-core.js`: `validateActor`, `validateCompletion`, `transitionTask`, and `assertTaskCompletion`.
- `cloud-engineering-connector/orchestrator-ledger.js`: `OrchestratorLedger.transitionTask` (assertion verification, agent-only actor gate, Lease fence, persistence, Outbox, and terminal Lease invalidation).
- `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-admission.test.js`: tests verify Admission Receipt enforcement for Task-scoped writes, but the inspected tests do not establish a successful durable `REVIEW_PENDING -> COMPLETED` path.

The exact candidate SHA reviewed is `8404bdc97d5cac66ff1784ebf4ec372252816a5a`. This document records a design blocker and does not claim a runtime repair.


## 9. Additional signer-boundary findings from hostile source review

A second source pass examined the worker-assertion and owner-assertion modules at parent candidate `8404bdc97d5cac66ff1784ebf4ec372252816a5a`.

### 9.1 No reviewer principal exists in the worker assertion policy

In `orchestrator-worker-identity.js`:

- `verifyWorkerAssertion` accepts only roles `agent`, `publisher`, `system`, and `consumer`; `reviewer` is not an accepted role.
- `AGENT_OPERATIONS` includes `transitionTask` but no review/approve/complete operation.
- `SCHEDULED_SIGNER_POLICY` allowlists scheduler, Outbox publisher, Outbox consumer, and DLQ archiver principals; it has no review principal or completion operation.
- Agent assertions are bound to tenant/project/task, but they are explicitly executor capabilities, not independent review authority.

Consequently, no existing worker assertion can currently authenticate the required non-human reviewer role.

### 9.2 Existing Owner Assertion is not a completion-review authority

In `orchestrator-owner-assertion.js`:

- The assertion is issuer-bound to `chat-gpt111-owner-webhook` and uses an HMAC key set.
- Its allowed operations are exactly `cancel`, `quarantine`, and `release`.
- Claims bind GitHub actor/repository/task, webhook delivery/comment IDs, command hash, and short expiry.
- Claims do not bind the task commit SHA, evidence digest, reviewer run, or acceptance policy version.

This mechanism must not be repurposed as an automated reviewer. It represents a separate owner-control webhook capability, not independent hostile review of executor output.

### 9.3 Ledger receiver constraints

In `OrchestratorLedger.transitionTask`:

- The method verifies `LEDGER_WORKER_ASSERTION_KEYS` with expected role `agent` and operation `transitionTask`.
- It then requires `actor.role === "agent"`, `workerId === actor.id`, and the active task Lease owner/generation/expiry to match.
- It calls the core transition function only after these gates.

This confirms that merely passing a reviewer-shaped actor object in `evidence` cannot establish reviewer identity. The authenticated reviewer must be independently verified by the receiving Ledger method itself, not accepted from caller metadata.

### 9.4 Architecture consequence

The reviewer capability needs a distinct trust domain from both agent and owner-webhook assertions. Before implementation, the owner must select:

1. A fixed non-human reviewer principal and its runtime boundary (separate Worker/service or equivalently isolated authority).
2. A dedicated reviewer verification key set at the Ledger receiver and a signing authority unavailable to the executor. Prefer asymmetric signatures so the verifier does not possess minting authority; if the platform constraint requires symmetric MAC, document and test strict key custody and service isolation.
3. A narrow operation allowlist, initially only `submitCompletionReview`, with no generic task mutation permissions.
4. Exact claims: issuer, audience, subject, role, operation, JTI, issued/expiry times, tenant/project/task, executor ID, task version, commit SHA, evidence digest, reviewer-run ID, policy version, and review outcome.
5. Durable one-time assertion consumption and immutable review receipt persistence in the same transaction as the final completion decision.

No existing Owner Assertion key, Worker Assertion key, admission key, or Outbox key should be silently reused as reviewer authority. No secret/key configuration should be changed by this documentation PR.

## 10. Updated hostile disposition

- Completion path compatibility: `BLOCKED / NOT ESTABLISHED`.
- Reviewer principal and signer: `NOT IMPLEMENTED`.
- Existing owner webhook assertion as reviewer: `REJECTED` (wrong purpose and missing commit/evidence binding).
- Existing agent assertion as reviewer: `REJECTED` (wrong role and same executor trust domain).
- Atomic durable completion: `UNKNOWN / NOT ESTABLISHED`.
- Human reviewer prerequisite: `NOT REQUIRED`; independent non-human review authority remains mandatory.
