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
- UNKNOWN requires independent read-after-write reconciliation against the Ledger using the tenant/project/task/idempotency scope. Until that reconciliation capability is implemented and verified, UNKNOWN remains quarantined; it is not interpreted as success, failure, or permission to execute.
- Proofs and Grants are cleared when an intent completes. Terminal denials may clear proof material explicitly. UNKNOWN retains only the proof context needed for reconciliation and never retains the bearer Grant.
- The queue is a single global Durable Object. Capacity, throughput, contention, storage growth, and recovery characteristics require staging load tests before production use.

## Archive and retention contract

- This version does not automatically archive or delete records. When the retained-record ceiling is reached, intake stops with `INTENT_QUEUE_STORAGE_CAPACITY_REACHED`.
- A future archive implementation must write an immutable snapshot containing the complete audit record, stable intent/task identity, tenant/project scope, terminal state, timestamps, and integrity digests.
- The archive must be independently read back and verified for completeness, integrity, durability, and identity uniqueness before any source-row reclamation is considered.
- Even after verified archival, a compact idempotency tombstone must remain authoritative for the full approved replay-protection horizon. No finite tombstone expiry is assumed by this contract.
- Archive failure, timeout, partial write, digest mismatch, or uncertain verification must leave the source row and all uniqueness constraints intact. No best-effort deletion is permitted.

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
