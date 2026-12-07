# Platform Admission Scheduler Operations

## Trust boundaries

- The Scheduler Worker accepts task intents only through its private service binding.
- The only accepted intake principal is `service:shared-mcp-bearer`. The Scheduler independently validates this identity after HMAC verification and before queue persistence.
- Intake authentication uses a timestamped HMAC over the canonical intent envelope. The HMAC secret is shared only by the authenticated MCP Worker and this Scheduler Worker.
- The HTTP handler can enqueue intents but cannot mint Scheduler Assertions or Platform Admission Grants.
- The Scheduler Assertion is minted only from the Cloudflare Scheduled Event handler using the Scheduler Worker's isolated Ed25519 private key.
- TenantDirectory policy receipts and Platform Admission Grants are requested through separate private service bindings.
- The Ledger remains the only authority that atomically creates the Task and its related admission records.

## Queue invariants

- An accepted intent is durable intent state, not a created Task and not permission to execute.
- A replay returns the persisted queue state (`PENDING`, `PROCESSING`, `COMPLETED`, or `BLOCKED`). Root `task_submit` returns `queue_status` and sets `task_created=true` only when the persisted queue state is `COMPLETED`, which records a successful Ledger create/replay result.
- Initial Task state is exactly `RECEIVED`; executor identity is exactly `unassigned`.
- Idempotency is scoped by tenant, project, and the digest of the idempotency key. A second intent reusing a Task ID under a different idempotency key is rejected.
- Claims are leased. Every proof write, Grant write, completion, and release is fenced by the current lease token.
- Retryable failures use exponential backoff and stop after eight attempts. Terminal failures transition to `BLOCKED`.
- Proofs, Grants, expected claims, Task payload, raw idempotency key, and operational input hash are cleared whenever an intent reaches COMPLETED or BLOCKED, including crash-recovery exhaustion. A terminal row retains only the tenant/project/task scope, intent ID, idempotency and payload digests, status, bounded result metadata, and failure code needed for replay/conflict handling.
- Terminal completion metadata is capped at 4 KiB. Oversized results are rejected before the state transition.
- Terminal rows are retained as compact idempotency tombstones; no time-based deletion is configured. A tombstone TTL must not be added until the client idempotency contract and Ledger's own idempotency-record retention are explicitly aligned. Until then, total tombstone growth remains an operational capacity risk and is a Staging measurement/release gate.
- Queue admission is bounded to 5,000 pending or processing intents.
- The queue is a single global Durable Object. Capacity, throughput, contention, tombstone growth, and recovery characteristics require staging load tests before production use.

## Required bindings and configuration names

- `PLATFORM_ADMISSION_INTAKE_SECRET`: high-entropy secret, minimum 32 bytes; provisioned independently to MCP and Scheduler.
- `PLATFORM_ADMISSION_SCHEDULER_PRIVATE_KEYS`, `PLATFORM_ADMISSION_SCHEDULER_ACTIVE_KID`, `PLATFORM_ADMISSION_SCHEDULER_KEY_STATUS`, and `PLATFORM_ADMISSION_SCHEDULER_KEYSET_VERSION`: Scheduler-only signing configuration.
- `ADMISSION_INTENT_QUEUE`: Scheduler-owned Durable Object.
- `DIRECTORY_POLICY_SIGNER`: private TenantDirectory policy-signing Worker.
- `PLATFORM_ADMISSION_SIGNER`: isolated Platform Admission Grant signer.
- `ORCHESTRATOR_LEDGER`: Ledger Durable Object binding.
- `PLATFORM_ADMISSION_DIRECTORY_PRIVATE_KEYS`, `PLATFORM_ADMISSION_DIRECTORY_ACTIVE_KID`, `PLATFORM_ADMISSION_DIRECTORY_KEY_STATUS`, and `PLATFORM_ADMISSION_DIRECTORY_KEYSET_VERSION`: Directory receipt signing configuration.
- `PLATFORM_ADMISSION_SCHEDULER_PUBLIC_KEYS` and `PLATFORM_ADMISSION_SCHEDULER_KEY_STATUS`: Scheduler verification configuration for Directory Signer and Platform Signer.
- `PLATFORM_ADMISSION_DIRECTORY_PUBLIC_KEYS` and `PLATFORM_ADMISSION_DIRECTORY_KEY_STATUS`: Directory receipt verification configuration for Platform Signer.
- `PLATFORM_ADMISSION_SIGNER_PRIVATE_KEYS`, `PLATFORM_ADMISSION_SIGNER_ACTIVE_KID`, `PLATFORM_ADMISSION_SIGNER_KEY_STATUS`, and `PLATFORM_ADMISSION_SIGNER_KEYSET_VERSION`: Grant signing configuration held only by the Platform Signer.
- `ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS`, `ORCHESTRATOR_LEDGER_ADMISSION_KEY_STATUS`, and `ORCHESTRATOR_LEDGER_ADMISSION_KEYSET_VERSION`: Ledger-only Grant verification and monotonic keyset configuration.

Do not place private signing keys in MCP configuration, client requests, source control, or CI variables accessible to untrusted jobs. Do not reuse the existing execution-start `ADMISSION_SIGNER` binding for Platform Task Admission. Configuration names are contracts; this document does not assert that any live secret is present.

## Proof contract

- Scheduler proof: issuer `platform-scheduler`, audience `platform-admission-signer`; signed only by the Scheduler Worker scheduled handler.
- Directory receipt: issuer `tenant-directory`, audience `platform-admission-signer`; issued only after Scheduler proof verification and current shared TenantDirectory membership/policy authorization.
- Admission Grant: issuer `platform-admission-signer`, audience `orchestrator-ledger`; issued only after independent verification of both prior proofs and keyset state.
- Ledger verifies the Grant signature, exact request digest, both proof digests, keyset version, expiry, and replay state. The Ledger does not treat an untrusted client tenant selector as an authorization fact.

## Release gates still required

- Independent verification of Scheduler and Directory signatures at the Grant signer, and Grant signature/request/keyset verification at the Ledger.
- Durable JTI replay protection and idempotent issuance at the Grant signer.
- Key custody, rotation, verification-only transition, revocation, recovery, and compromise drills.
- Staging deployment with real service bindings, secrets, Durable Object migrations, and end-to-end negative tests.
- Load, contention, retry-storm, crash/restart, and reconciliation tests.
- Cross-repository contract tests against pinned Backend and MCP Hub revisions. OpenClaw remains deferred until the local product is operationally accessible.

This document describes intended operational contracts. It does not assert that production secrets, bindings, or runtime deployments are configured.
