# Platform Admission Scheduler Operations

## Trust boundaries

- The Scheduler Worker accepts task intents only through its private service binding.
- Intake authentication uses a timestamped HMAC over the canonical intent envelope. The HMAC secret is shared only by the authenticated MCP Worker and this Scheduler Worker.
- The HTTP handler can enqueue intents but cannot mint Scheduler Assertions or Platform Admission Grants.
- The Scheduler Assertion is minted only from the Cloudflare Scheduled Event handler using the Scheduler Worker's isolated Ed25519 private key.
- TenantDirectory policy receipts and Platform Admission Grants are requested through separate private service bindings.
- The Ledger remains the only authority that atomically creates the Task and its related admission records.

## Queue invariants

- An accepted intent is durable intent state, not a created Task and not permission to execute.
- Initial Task state is exactly `RECEIVED`; executor identity is exactly `unassigned`.
- Idempotency is scoped by tenant, project, and the digest of the idempotency key. A second intent reusing a Task ID under a different idempotency key is rejected.
- Claims are leased. Every proof write, Grant write, completion, and release is fenced by the current lease token.
- Retryable failures use exponential backoff and stop after eight attempts. Terminal failures transition to `BLOCKED`.
- Capacity checks and insertion execute inside one synchronous Durable Object storage transaction. The checks are linearized with the insert; no caller may reserve capacity outside that transaction.
- Initial source-level guardrails are 5,000 active intents globally, 500 active intents per tenant, 200 active intents per tenant/project, and 25,000 retained records globally. These are conservative policy ceilings, not measured throughput or storage guarantees; staging load and storage measurements are required before any production use.
- Active counts include only `PENDING` and `PROCESSING`. Retained counts include every status, including `COMPLETED`, `BLOCKED`, and `UNKNOWN`.
- Exact idempotent retries and Task-ID conflicts are resolved before capacity checks. Therefore a valid retry can retrieve its existing state even when the queue is full.
- Reaching any capacity ceiling fails closed with a specific `503` capacity code. No existing row is evicted, compacted, or deleted to admit new work.
- An ambiguous Ledger transport outcome or malformed Ledger response transitions the currently leased intent to `UNKNOWN`. UNKNOWN is not claimable and is never automatically retried. The transition is fenced by the current lease token, preserves task identity and signed reconciliation evidence, and clears the bearer Grant and its expiry.
- UNKNOWN is reconciled in a separate bounded scheduled pass; it is never returned to the normal Task-creation claim path. Reconciliation claims use the existing lease columns while status remains UNKNOWN. Only a positive Ledger result matching Task ID, tenant, project, idempotency-key digest, input hash, immutable Admission Receipt, and `task.admitted` Outbox row may transition UNKNOWN to COMPLETED. NOT_FOUND, conflict, missing receipt, missing Outbox, malformed response, or transport failure leaves the row UNKNOWN and releases only the reconciliation lease. No negative result is treated as proof of non-commit.
- Proofs and Grants are cleared when an intent completes. Terminal denials may clear proof material explicitly. UNKNOWN retains only the proof context needed for reconciliation and never retains the bearer Grant.
- The queue is a single global Durable Object. Capacity, throughput, contention, storage growth, and recovery characteristics require staging load tests before production use.

## Archive and retention contract

- This version does not write to an external archive and does not delete or compact source rows. The Scheduler Wrangler configuration currently has no archive-storage binding. When the retained-record ceiling is reached, intake stops with `INTENT_QUEUE_STORAGE_CAPACITY_REACHED`.
- A future archive implementation must write an immutable snapshot containing the complete audit record, stable intent/task identity, tenant/project scope, terminal state, timestamps, and integrity digests.
- The archive must be independently read back and verified for completeness, integrity, durability, and identity uniqueness before any source-row reclamation is considered.
- Even after verified archival, a compact idempotency tombstone must remain authoritative for the full approved replay-protection horizon. No finite tombstone expiry is assumed by this contract. The current single Durable Object schema has no separate strongly consistent tombstone index; therefore source-row reclamation is explicitly prohibited until that index and its atomic admission protocol exist. A fixed local retained-row cap and indefinitely retained local tombstones cannot both provide unbounded lifetime admission.
- Archive failure, timeout, partial write, digest mismatch, or uncertain verification must leave the source row and all uniqueness constraints intact. No best-effort deletion is permitted.


## UNKNOWN reconciliation protocol

1. The scheduled handler claims at most ten UNKNOWN rows using a lease token and bounded lease duration. The row remains UNKNOWN and is excluded from normal task creation.
2. The Scheduler calls the Ledger's read-only `reconcileTaskAdmission` operation with the exact tenant, project, Task ID, idempotency key, and input hash.
3. The Ledger returns one of `NOT_FOUND`, `COMMITTED`, `CONFLICT`, or `INTEGRITY_ERROR`. It returns `COMMITTED` only when Task, immutable Admission Receipt, idempotency digest, input hash, and `task.admitted` Outbox row agree in one read transaction.
4. Only `COMMITTED` evidence can transition the matching UNKNOWN row to COMPLETED. The queue independently rechecks the full identity and current reconciliation lease before committing that transition.
5. Every other outcome releases the reconciliation lease but preserves UNKNOWN. It never authorizes Task creation, retries, or deletion.
6. Reconciliation is bounded to ten rows per scheduled invocation. Stale leases can be reclaimed; stale lease holders cannot finalize a row.

## Archive architecture gate

- Archive is currently a design contract, not an enabled storage integration. No R2 bucket name, binding, credentials, or staging resource has been assumed or created.
- An archive object must use a deterministic, versioned key and contain a canonical snapshot plus schema version, tenant/project identity, intent/task identity, terminal outcome, timestamps, replay digests, and an integrity digest.
- The writer must read the object back and independently verify exact bytes, canonical payload, digest, scope, and object metadata before recording an archive receipt.
- Object write and Durable Object SQL cannot share a distributed transaction. The protocol is therefore write -> read-back verify -> atomic SQL receipt; a failed SQL receipt leaves an orphan object that is safe to retry and never causes source deletion.
- Archive eligibility is limited to known terminal states COMPLETED and BLOCKED. UNKNOWN is never archived as a resolved outcome.
- Source deletion remains prohibited until a strongly consistent replay-identity index exists. R2 object storage alone is not a uniqueness authority and cannot safely replace the current SQL unique constraints.
- The 25,000 retained-row ceiling remains fail-closed. Archive export does not increase this ceiling or imply that local rows can be reclaimed.

## Required bindings and configuration

- `PLATFORM_ADMISSION_INTAKE_SECRET`: high-entropy secret, minimum 32 bytes; provisioned independently to MCP and Scheduler.
- `PLATFORM_ADMISSION_SCHEDULER_PRIVATE_KEYS`, `PLATFORM_ADMISSION_SCHEDULER_ACTIVE_KID`, and `PLATFORM_ADMISSION_SCHEDULER_KEY_STATUS`: Scheduler-only signing configuration.
- `ADMISSION_INTENT_QUEUE`: Scheduler-owned Durable Object.
- `DIRECTORY_POLICY_SIGNER`: private TenantDirectory policy-signing service.
- `PLATFORM_ADMISSION_SIGNER`: isolated Platform Admission Grant signer.
- `ORCHESTRATOR_LEDGER`: Ledger Durable Object service binding.

Do not place private signing keys in MCP configuration, client requests, source control, or CI variables accessible to untrusted jobs. Do not reuse the existing execution-start `ADMISSION_SIGNER` binding for Platform Task Admission.

## Release gates still required

- Independent verification of Scheduler and Directory signatures at the Grant signer and Ledger.
- Durable JTI replay protection and idempotent issuance at the Grant signer.
- Key custody, rotation, verification-only transition, revocation, recovery, and compromise drills.
- Staging deployment with real service bindings, secrets, Durable Object migrations, and end-to-end negative tests.
- Load, contention, retry-storm, crash/restart, and reconciliation tests.
- Cross-repository contract tests against pinned Backend, MCP Hub, and OpenClaw revisions.

This document describes intended operational contracts. It does not assert that production secrets, bindings, or runtime deployments are configured.
