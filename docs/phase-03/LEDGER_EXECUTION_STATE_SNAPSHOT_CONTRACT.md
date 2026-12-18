# Ledger Execution-State Snapshot Contract (Proposed)

**Status:** DESIGN ONLY — NOT IMPLEMENTED  
**Target lineage:** `feature/scheduler-directory-signer-linkage-20261213` at Ledger schema v31  
**Proposed migration:** v32, subject to a fresh migration-lineage collision check  
**Scope:** Ledger-owned immutable admission snapshot and authenticated execution-state read contract  
**Non-effects:** This document does not authorize merge, deployment, live migration, credential changes, or Production mutation.

## 1. Problem statement

At Task admission, `createTask()` normalizes the Task, computes `taskDigest = taskAdmissionDigest(normalizedTask)`, and atomically persists the mutable Task row, immutable Admission Receipt, and admission Outbox event.

The Admission Receipt preserves the initial Task digest, but the original canonical Task payload is not separately persisted as an immutable object. The live `orchestrator_tasks.task_json` changes during the Task lifecycle. Consequently, a later reader cannot reconstruct the exact admitted Task payload from the mutable row and the digest alone.

A digest is a commitment to bytes; it is not a reversible snapshot. The current schema therefore cannot provide a self-contained, auditable execution-state response containing both the original admitted Task and its current fenced execution state.

## 2. Required invariants

1. **Admission atomicity:** Task, Admission Receipt, immutable Task Snapshot, Claim Candidate, and Outbox event either all commit or none commit.
2. **Exact payload binding:** Snapshot bytes are produced from the exact normalized/canonical Task representation used to calculate the Admission Receipt's `taskDigest`.
3. **Digest agreement:** Recompute the digest from the stored snapshot and require exact equality with the Admission Receipt's `task_digest`.
4. **Immutability:** Snapshot rows reject UPDATE and DELETE at the SQLite layer. No runtime repair path may rewrite them.
5. **Scope binding:** Every lookup and join is constrained by `task_id`, `tenant_id`, and `project_id`; a task ID alone is never an authorization boundary.
6. **No synthetic historical proof:** Existing Tasks without a verifiable original snapshot remain `SNAPSHOT_UNAVAILABLE`. Do not manufacture snapshots from their mutable current Task JSON.
7. **Fail closed:** Missing, duplicate, malformed, cross-scope, digest-mismatched, or unsupported-version evidence yields a typed invalid result and must not authorize execution.
8. **No business-state side effects on read:** `readExecutionState()` must not mutate Task, Lease, lifecycle state, or Outbox records. The established worker-assertion protocol is one-time-use: consume the exact scope-bound assertion JTI atomically with successful read authorization as security metadata only; failed authorization must not consume it.

## 3. Proposed schema v32

Before using migration version 32, compare all known branches and persisted migration descriptions. A numeric migration version is not globally meaningful across divergent schema lineages. Reject a conflicting existing description; never overwrite or normalize it.

Proposed table (final SQL must be reviewed against the repository's SQLite/Durable Object constraints):

```sql
-- Migration prerequisites; these parent keys do not exist in the current v31 schema.
-- Rebuild/extend the parent tables transactionally before creating this child table.
-- orchestrator_tasks must have NOT NULL tenant_id/project_id columns and:
--   UNIQUE(task_id, tenant_id, project_id)
-- orchestrator_task_admission_receipts must have:
--   UNIQUE(admission_id, task_id, tenant_id, project_id)
-- and a composite FK:
--   FOREIGN KEY(task_id, tenant_id, project_id)
--     REFERENCES orchestrator_tasks(task_id, tenant_id, project_id)
-- The receipt's composite parent key must be backed by a UNIQUE constraint/index.
CREATE TABLE IF NOT EXISTS orchestrator_task_admission_snapshots (
  task_id TEXT PRIMARY KEY,
  admission_id TEXT NOT NULL UNIQUE,
  tenant_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  snapshot_format_version INTEGER NOT NULL CHECK(snapshot_format_version = 1),
  task_snapshot_json TEXT NOT NULL CHECK(json_valid(task_snapshot_json)),
  task_snapshot_digest TEXT NOT NULL
    CHECK(length(task_snapshot_digest) = 64
      AND task_snapshot_digest NOT GLOB '*[^0-9a-f]*'),
  created_at INTEGER NOT NULL,
  FOREIGN KEY(task_id, tenant_id, project_id)
    REFERENCES orchestrator_tasks(task_id, tenant_id, project_id)
    ON DELETE RESTRICT,
  FOREIGN KEY(admission_id, task_id, tenant_id, project_id)
    REFERENCES orchestrator_task_admission_receipts(admission_id, task_id, tenant_id, project_id)
    ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS orchestrator_task_admission_snapshots_by_scope
  ON orchestrator_task_admission_snapshots(tenant_id, project_id, task_id);
```

Add BEFORE UPDATE and BEFORE DELETE triggers that abort with a stable `TASK_ADMISSION_SNAPSHOT_IMMUTABLE` code. **Do not fall back to application-only scoped joins if either composite FK cannot be installed.** If the parent schema or migration lineage cannot support these keys, the snapshot contract is BLOCKED and must not be implemented with weaker relational guarantees.

### Exact parent-schema finding at the inspected v31 candidate

The exact Ledger source blob `afca06e4b5e1717212c6099c648110493a421ae7` shows:

- `orchestrator_tasks` currently has `task_id TEXT PRIMARY KEY` but no normalized `tenant_id` or `project_id` columns.
- `orchestrator_task_admission_receipts` currently has `task_id TEXT NOT NULL UNIQUE REFERENCES orchestrator_tasks(task_id)`, plus separate `tenant_id` and `project_id` columns; it does not declare the required composite foreign key or composite UNIQUE parent key.
- Therefore the original single-column FK proposal did not make database-level Task/Receipt/Snapshot scope congruence enforceable. The revised DDL is a target contract, not executable migration SQL.

Migration v32, if retained as a candidate, must first add and validate normalized Task scope columns, establish the Task composite UNIQUE key, rebuild or otherwise safely revise the immutable Admission Receipt table to install its composite FK and composite UNIQUE key, preserve all existing indexes/triggers, and prove migration/rollback behavior against every relevant lineage. Existing rows may be backfilled only from validated canonical Task payloads with exact scope agreement; ambiguous or mismatched rows must be quarantined and remain unavailable. Do not silently coerce, synthesize, or authorize legacy rows.

The stored snapshot digest should be the same canonical digest used by the Admission Receipt (`task_digest`), or a separately versioned digest only if the canonicalization contract explicitly proves equivalence. Prefer one canonical serialization function and one digest computation rather than maintaining two independently evolving canonicalizers.

## 4. Atomic createTask change

Within the existing `createTask()` transaction, after all admission grant, Directory receipt, Scheduler assertion, scope, expiry, idempotency, and replay checks have passed:

1. Construct the canonical immutable snapshot from the normalized Task.
2. Compute and validate its digest against the already-verified Admission Receipt task digest.
3. Insert the Task row.
4. Insert the immutable Admission Receipt.
5. Insert the immutable Admission Snapshot bound to that exact Admission Receipt and scope.
6. Insert/update the Claim Candidate and insert the Outbox event.
7. Commit once.

Any insert, constraint, digest, or serialization failure must roll back every write in this sequence. Preserve existing replay behavior: a successful idempotent retry returns the already-persisted result and does not create a second snapshot.

Do not insert a snapshot before admission verification. Do not write a second transaction after Task creation. Do not backfill old rows.

## 5. Proposed readExecutionState contract

Proposed signature:

```js
async readExecutionState({
  taskId,
  tenantId,
  projectId,
  workerId,
  workerAssertion,
  now,
})
```

The operation must:

- Validate identifiers and explicit Tenant/Project scope.
- Verify a short-lived worker assertion with exact subject, role `agent`, operation `readExecutionState`, Tenant, Project, Task ID, and time binding.
- Read the Task, Admission Receipt, Admission Snapshot, and Execution Lease using scoped joins.
- Recompute the snapshot digest and compare it with both the stored snapshot digest and Admission Receipt `task_digest`.
- Verify Admission Receipt identifiers, JTI, Task, Tenant, Project, grant digest, and snapshot admission ID agree.
- Return the immutable admitted Task snapshot separately from the mutable current Task projection and current Lease fence.
- Return explicit Lease state, generation, owner, and expiry; expired or released Lease is not an active execution permit.
- Never return an execution permit or imply that a read itself authorizes execution.
- Consume the exact scope-bound worker assertion JTI once, atomically with successful read authorization, matching the existing Ledger worker-assertion protocol used by the Executor state-read candidate. Assertion consumption is anti-replay security metadata, not permission to mutate Task, Lease, lifecycle state, or Outbox records.
- Return typed fail-closed reasons such as `TASK_NOT_FOUND`, `TASK_ADMISSION_RECEIPT_MISSING`, `TASK_ADMISSION_SNAPSHOT_MISSING`, `TASK_ADMISSION_SNAPSHOT_INVALID`, `TENANT_PROJECT_SCOPE_MISMATCH`, `AUTHENTICATED_WORKER_REQUIRED`, and `LEASE_NOT_ACTIVE`.

The exact response fields must be minimized to the Gateway's demonstrated needs. Do not expose unrelated Task metadata, secrets, signed grant contents, or cross-tenant existence signals.

## 6. Worker assertion authorization

Add `readExecutionState` to the authenticated worker-operation allowlist only after the method's exact scope and data-minimization contract is finalized. Do not reuse `claimTask` authority as a generic read permission. Tests must prove that a token bound to another operation, task, tenant, project, or worker is rejected.

## 7. Required regression and adversarial tests

### Admission atomicity
- Snapshot insert succeeds with matching Admission Receipt digest.
- Snapshot insert failure rolls back Task, Receipt, Claim Candidate, and Outbox.
- Digest mismatch rolls back every write.
- Idempotent replay returns the original snapshot and does not duplicate it.
- Concurrent duplicate admissions create one Task/Receipt/Snapshot tuple.

### Snapshot integrity
- UPDATE rejected by trigger.
- DELETE rejected by trigger.
- Malformed JSON rejected.
- Wrong format version rejected.
- Stored digest mismatch rejected.
- Receipt digest mismatch rejected.
- Snapshot bound to another admission ID rejected.
- Missing snapshot on a legacy Task returns unavailable; no synthetic repair occurs.

### Authorization and isolation
- Missing/invalid assertion rejected.
- Wrong role, operation, subject, Task, Tenant, or Project rejected.
- Cross-tenant and cross-project reads do not disclose Task existence or snapshot contents.
- Replayed one-time assertion follows the existing Ledger assertion contract.
- Caller-supplied body metadata never substitutes for the signed worker principal.

### Lease and lifecycle
- Active Lease reports the exact owner/generation/expiry.
- Released Lease is reported inactive.
- Expired Lease is not reported active.
- Stale generation cannot be represented as current.
- Task transition during read cannot produce a mixed-version response; use one consistent transaction snapshot.
- Read does not change Task JSON, state, version, updated_at, Lease generation/owner/expiry, or Outbox rows.

### Gateway contract
- Gateway cannot execute from a read response alone.
- Gateway rejects missing or invalid snapshot proof.
- Gateway binds Task ID, Tenant, Project, Admission ID, snapshot digest, and Lease generation.
- Retry/replay behavior is deterministic and does not bypass claim/start reservation fencing.

## 8. Implementation sequence and gates

1. Confirm exact PR #683 HEAD and inspect all schema migrations through v31.
2. Check migration version 32 against every relevant branch and migration description; create a lineage guard for v32 if needed.
3. Add failing tests first.
4. Implement schema v32 and immutable triggers.
5. Implement atomic snapshot insertion in `createTask()`.
6. Implement authenticated, read-only `readExecutionState()`.
7. Add Gateway adapter only after the Ledger contract tests pass.
8. Run the full connector test suite, syntax/Wrangler checks, npm audit, PR diff secret scan, full-history scan, and code-quality gates on the exact final SHA.
9. Keep PR Draft and do not deploy until the exact-head gates pass and the separate deployment/identity/effect-witness blockers are resolved.

## 9. Explicit unresolved decisions

- One-time assertion consumption semantics for a read operation are specified in Sections 2 and 5: consume the exact scope-bound JTI atomically with successful read authorization as security metadata only; do not mutate Task, Lease, lifecycle state, or Outbox. This item is resolved at the contract level, but remains unimplemented and untested in runtime code.
- Minimal response shape required by the existing Gateway.
- Whether snapshot digest reuses the exact Task Admission canonical digest or introduces a versioned canonicalization contract.
- Migration v32 collision status across all divergent branches.
- Whether current production identity architecture remains a shared service principal with strict scope isolation or moves to per-user OIDC. This document does not decide that separate architecture question.

## 10. Acceptance criteria

This contract is implemented only when the schema, atomic transaction, immutable triggers, worker assertion allowlist, read API, Gateway adapter, and adversarial tests exist on one exact candidate SHA and all required CI/security gates pass. A documentation commit or unit-test-only success is not implementation proof.
