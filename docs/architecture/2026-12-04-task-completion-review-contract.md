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


## 11. Hardened Option A: Isolated Reviewer Authority

Option A is refined into a three-boundary architecture. The executor, reviewer signer, and Ledger receiver are separate security principals with non-overlapping capabilities.

### 11.1 Components and authority

| Component | Allowed authority | Explicitly forbidden |
|---|---|---|
| Executor | Produce task output and immutable evidence manifest; request handoff to review | Sign reviewer assertions; approve its own output; mutate review receipts |
| Review Worker | Read the exact task snapshot and evidence through narrowly scoped read-only access; run hostile checks; sign a bounded review decision | Execute task work; write Task state; mint Admission/Owner/Agent assertions; call generic transition APIs |
| Ledger | Verify reviewer signatures and current state; consume one-time assertions; persist review receipt and final workflow transition | Perform the substantive review itself; trust caller-supplied reviewer identity or booleans |
| MCP Hub / Dashboard | Submit/read authorized requests and display Ledger receipts | Become an identity, signing, lease, or completion authority |

The Review Worker must run in a separate deployment and secret scope from the executor. The executor's runtime identity, CI identity, and credentials must have no permission to read the review private key, change reviewer deployment code, change reviewer policy, or alter the Ledger's reviewer public-key trust set.

A separate Worker alone is not sufficient if the same executor-controlled deployment pipeline can alter it or read its secrets. Deployment and secret administration are part of the trust boundary and must be separately restricted and audited. If this separation cannot be demonstrated, reviewer independence remains `UNKNOWN`.

### 11.2 Cryptographic profile

- Use Ed25519 signatures with a fixed algorithm identifier; reject algorithm negotiation and unsigned/alternate forms.
- The Review Worker holds the private signing key. The Ledger holds only public verification keys.
- Use a versioned `kid` registry with principal, purpose, algorithm, public-key fingerprint, `not_before`, `not_after`, and revocation status.
- A key is valid only for the exact reviewer principal and the narrow review operations. Agent, Owner, Admission, Outbox, and webhook keys are never reused.
- Sign a deterministic canonical payload with explicit domain separation, for example `MASTER_BRAIN_COMPLETION_REVIEW_V1\n` followed by canonical UTF-8 JSON. Reject duplicate JSON keys, unknown critical fields, non-canonical encodings, oversized payloads, and unsupported schema versions.
- The signed envelope carries `kid`, payload, and signature. The Ledger computes the payload digest itself; a caller-provided digest is never authoritative.
- Private-key generation, storage, rotation, backup, recovery, and revocation require a separate operational design. No key is created or configured by this ADR.

Ed25519 is preferred because the Ledger verifier cannot use its public key to mint a reviewer signature. This reduces verifier-to-signer privilege coupling; it does not eliminate compromise of the Review Worker's deployment or signing runtime.

### 11.3 Review assertion claims

The signed payload must include, at minimum:

- `schemaVersion`, `issuer`, `audience`, `subject`, `role`, `operation`, `kid`, and `jti`;
- `issuedAt`, `notBefore`, `expiresAt`, and a Ledger-issued one-time `challengeNonce`;
- `tenantId`, `projectId`, `taskId`, `executorId`, `taskVersion`, and `reviewLeaseGeneration`;
- exact `commitSha`, immutable `evidenceManifestDigest`, `reviewRunId`, `policyVersion`, and `reviewerBuildDigest`;
- epistemic outcome (`REJECTED`, `DISPUTED`, `PROVISIONALLY_SUPPORTED`, or `UNKNOWN`);
- `findingsDigest`, `counterEvidenceDigest`, `falsificationTestsDigest`, and `acceptanceCriteriaDigest`;
- a bounded `completionDisposition` (`COMPLETE`, `REJECT`, or `HOLD`) derived from the versioned policy, not from caller input.

The Ledger compares every claim to its own persisted Task, review request, Lease, and policy snapshot. The signed `completionDisposition` is not sufficient by itself: the Ledger independently enforces the acceptance mapping. `UNKNOWN` and `DISPUTED` can never produce `COMPLETED`. `REJECTED` cannot produce `COMPLETED`. `PROVISIONALLY_SUPPORTED` may produce a workflow completion only when the explicit acceptance policy permits provisional completion and all mandatory criteria pass; the stored receipt must preserve that provisional epistemic label and must never describe it as proven fact.

### 11.4 Single-DO atomic boundary and Lease handoff

Do not attempt a distributed transaction across the Ledger Durable Object, Tenant Directory, GitHub, object storage, or the Review Worker. Cloudflare Durable Object `transactionSync` can provide the atomic boundary only for data owned by that Ledger storage transaction. External calls must occur before or after it, never inside it.

The authoritative handoff must be a single Ledger-local transaction:

1. Authenticate the executor using its existing agent assertion and verify the current task's Admission Receipt, tenant/project scope, expected version, assigned executor, and active execution Lease owner/generation/expiry.
2. Require the exact persisted task result and immutable evidence manifest. Record its digest, exact commit SHA, and evidence references before handoff.
3. Move the Task to `REVIEW_PENDING` with an optimistic version increment.
4. Invalidate the execution Lease (including generation fencing) so every late executor write is rejected.
5. Create a durable review request with a cryptographically random one-time challenge, exact Task version, commit SHA, evidence digest, policy version, and a bounded deadline.
6. Create a separate review Lease row scoped by tenant/project/task, owned only by the allowlisted reviewer principal, with a monotonically increasing generation and expiry.
7. Enqueue a `task.review.requested` Outbox event with a tenant/project-scoped idempotency key.
8. Read back the Task, execution Lease, review request, review Lease, and Outbox row; verify all exact values before commit.

If any write or read-back check fails, the whole transaction rolls back. The executor cannot renew or reclaim the old execution Lease after the generation fence. The review Lease is not an execution Lease and cannot authorize task mutation outside review submission.

The reviewer obtains the review request and evidence through read-only, least-privilege interfaces. It must independently fetch and hash the referenced artifacts; it must not trust an executor-provided `passed=true`, reviewer identity, or evidence digest without recomputation. If artifact authenticity, completeness, or availability cannot be established, the review outcome is `UNKNOWN`.

### 11.5 Receiver-side review submission

The only write path for a review result is a dedicated Ledger operation, initially `submitCompletionReview`. It must not reuse `transitionTask` or the Owner webhook path.

Signature verification is performed before entering the synchronous storage transaction because WebCrypto verification is asynchronous. The receiver then enters one transaction and rechecks the verified envelope against current durable state:

1. Resolve `kid` to an active reviewer key record; compare the exact key fingerprint and key-registry version used during cryptographic verification.
2. Require the fixed reviewer principal, exact issuer/audience, `role=reviewer`, `operation=submitCompletionReview`, supported schema, bounded time window, and unused `jti`.
3. Load Task, Admission Receipt, review request, review Lease, and immutable evidence manifest by exact tenant/project/task scope.
4. Require `REVIEW_PENDING`, exact task version, exact commit SHA, evidence digest, policy version, challenge nonce, reviewer principal, review Lease generation, owner, and unexpired Lease.
5. Require reviewer principal to differ from executor and reject any signer key or deployment identity shared with the executor.
6. Re-evaluate the server-side acceptance predicate against persisted review evidence and policy. Do not trust a signed boolean as a substitute for policy evaluation.
7. Insert the immutable review receipt and consume the assertion `jti` exactly once.
8. Persist the review outcome and decision; transition the Task only to a state permitted by the outcome/policy mapping.
9. Enqueue the completion/rejection/hold Outbox event with a deterministic idempotency key.
10. Invalidate the review Lease generation and close the review request.
11. Read back and verify the receipt, consumed assertion, Task, Outbox row, and Lease terminal state before commit.

No network request, object-store read, GitHub call, signature generation, or asynchronous crypto operation is permitted inside the synchronous transaction. Those operations occur before it; all facts they produce are bound into the signed envelope and revalidated against durable receiver-side state.

A transaction exception rolls back every local write, including receipt insertion, assertion consumption, Task transition, Outbox event, and Lease invalidation. A domain rejection is not silently converted into success. If a valid signed review returns `HOLD`, the receipt may be durably recorded with the Task remaining non-completed; the workflow must not consume it as a completion.

### 11.6 Durable data model and immutability

The implementation should introduce additive, tenant/project-scoped structures (exact names are provisional):

- `orchestrator_review_requests`: request ID, Task scope/version, commit SHA, evidence digest, challenge digest, policy version, status, deadline, and creation time.
- `orchestrator_review_leases`: reviewer principal, generation, expiry, status, and request scope.
- `orchestrator_review_receipts`: immutable signed envelope, payload digest, signer `kid`, reviewer principal, run/build/policy digests, outcome, disposition, and creation time.
- `orchestrator_consumed_review_assertions`: one-time `jti`, payload digest, task scope, operation, and consumption time.
- A versioned reviewer-key trust registry, or an equivalently controlled configuration source with an auditable key-set version and revocation semantics.

Use unique constraints to prevent duplicate active review requests per Task version, duplicate `jti`, and conflicting receipts for the same review request. Add database-level no-update/no-delete guards for immutable receipts and consumed assertions. Tenant/project identifiers must be part of every lookup and uniqueness scope; globally unique opaque IDs do not replace authorization predicates.

### 11.7 Idempotency, retry, and recovery

- A retry of the exact same signed envelope and review request returns the original durable receipt only if payload digest, task version, commit, evidence digest, policy version, reviewer principal, and Lease generation all match.
- Reuse of the same `jti` with any changed payload is a hard conflict.
- A new review run requires a new challenge, `jti`, and review Lease generation.
- Expired review Leases are fenced before a new generation is issued. A delayed result from an earlier generation is rejected even if its signature is cryptographically valid.
- If the Ledger commits but the HTTP response is lost, the caller recovers by querying the exact request/receipt ID; it must not mint a different review to guess whether the first write committed.
- If review is unavailable, the Task remains non-completed and the review request can be retried under a new generation. Availability failure is `UNKNOWN`, not approval.
- Key rotation is additive: accept old and new public keys during a bounded overlap, record the exact `kid` and key-set version in every receipt, then revoke the old key. Emergency revocation blocks new submissions but does not rewrite historical receipts; incident response may mark affected receipts disputed through a separate append-only event.

### 11.8 Hostile tests required before runtime acceptance

In addition to Section 5, test:

- executor cannot read, invoke, deploy, or modify the Review Worker's signing authority;
- reviewer cannot execute tasks, mutate Task state directly, or call generic agent/owner operations;
- wrong `kid`, algorithm substitution, malformed canonical JSON, duplicate keys, oversized payload, wrong domain separator, and altered signature are rejected;
- stale key-set version or key revoked between signature verification and transaction commit is rejected;
- wrong challenge nonce, expired challenge, replayed challenge, wrong reviewer build digest, or unsupported policy version is rejected;
- executor Lease invalidation and review Lease creation are atomic under injected failures at every write boundary;
- old executor generation cannot renew, release, transition, or write results after handoff;
- stale review generation cannot submit after expiry/reclaim;
- evidence is independently fetched and hashed; missing, truncated, non-executable, contradictory, or unauthenticated artifacts yield `UNKNOWN` or `DISPUTED`;
- a valid signature with mismatched Task version, commit, tenant, project, evidence digest, policy, or request ID is rejected;
- assertion consumption, receipt, Task state, Outbox event, and Lease invalidation all roll back together on injected SQL failures;
- exact duplicate submission is idempotent; same `jti` with altered payload is a conflict;
- restart/eviction after handoff, after review computation, after signature generation, and after Ledger commit preserves safe recovery;
- no path can transition `UNKNOWN` or `DISPUTED` to `COMPLETED`.

Tests must inspect durable rows and generations after every rejection and injected failure, not just API return values.

### 11.9 Operational gates and residual risks

Before any runtime implementation is considered accepted:

- prove separate deployment and secret administration for the Review Worker;
- establish a read-only evidence source with authenticity and retention guarantees;
- define reviewer policy ownership, versioning, reproducibility, and emergency revocation;
- define public-key provisioning and rotation without exposing private keys to the Ledger or executor;
- validate schema migration, legacy-task quarantine, backup/restore, and rollback behavior;
- verify exact-head CI, full-history secret scan, independent test-oracle coverage, and Staging acceptance.

Residual risks must remain explicit: compromise of the reviewer deployment or its signing key; common administrators able to alter both executor and reviewer; compromised evidence sources; policy defects; clock rollback; and unavailable/revoked key infrastructure. These risks cannot be eliminated by an Ed25519 signature alone.

### 11.10 Decision status

- Architecture A is the preferred target design, not an implemented control.
- The Ledger-local transaction is the sole authority for durable completion.
- The Review Worker is an independent evidence evaluator and bounded signer, not a second Ledger.
- Cross-Durable-Object atomicity is not claimed. Cross-system work uses durable Outbox/inbox, idempotency, and receiver-side fencing.
- Runtime implementation remains blocked until trust-domain separation, evidence provenance, reviewer policy ownership, and key lifecycle are specified.
- No human reviewer prerequisite is introduced.
- No Production, deployment, secret, key, schema, or `main` change is authorized by this document.
