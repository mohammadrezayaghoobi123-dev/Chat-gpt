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
- Queue admission is bounded to 5,000 pending or processing intents.
- Proofs and Grants are cleared when an intent completes. A terminal failure can clear proof material explicitly.
- The queue is a single global Durable Object. Capacity, throughput, contention, and recovery characteristics require staging load tests before production use.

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
