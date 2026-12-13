# Registry Claim Linkage — Design

**Date:** 2026-12-13  
**Status:** Approved implementation direction under the user's standing instruction to continue atomic engineering fixes.  
**Scope:** `Chat-gpt`, PR #683 branch only. No Main/Production deployment or merge.

## Intent

Connect a Task's Ledger execution-start claim to exactly one authoritative TenantDirectory Registry operation, without accepting a caller-supplied scheduler namespace or inventing environment defaults. Preserve durable replay semantics when Ledger or TenantDirectory work is retried after eviction or a process crash.

## Current evidence

- `TenantDirectory` stores accepted Registry operation scope, including `environment`, `projectId`, `taskId`, `operationType`, and `schedulerNamespace`, in immutable operation/attempt/event records.
- `TenantDirectory.discoverActiveRegistryOperation` currently requires the caller to supply `schedulerNamespace`, although that value is already persisted in the authoritative Directory record.
- `TenantDirectory` independently requires explicit `TENANT_DIRECTORY_ENVIRONMENT` and validates accepted operation receipts against that environment.
- `TenantRegistry` validates and persists `schedulerNamespace` as part of the signed permit-admission scope; its acceptance receipt exposes that exact value.
- `OrchestratorLedger.claimTask` currently has no Registry claim intent. Its existing `orchestrator_execution_start_attempts` is a distinct durable Execution Start state machine and must not be overloaded or duplicated.
- Directory Outbox claim replay requires the exact original `claimRequestId`, signed assertion JTI, request digest, principal, generation, and immutable claim event. Regenerating the assertion on retry is invalid.

## Approaches considered

1. **Pass schedulerNamespace through the Task/Scheduler API.** Rejected as the source of truth: it expands public request contracts and risks treating caller-controlled metadata as authoritative unless a separate signed contract is introduced.
2. **Configure one global scheduler namespace per deployment.** Rejected: Registry operation records already support multiple namespaces per tenant/operation type; a single deployment default would be semantically wrong and could cross-link unrelated work.
3. **Discover by the immutable Task scope and derive namespace from TenantDirectory.** Selected: query by tenant, project, task, explicit environment, and `execution_start`; accept exactly one active operation and return the persisted namespace only after validating the authoritative receipt and scope lock. Zero or multiple matches fail closed. This avoids trusting user/worker namespace input and preserves multi-namespace semantics.

## Design

1. **Authority:** Environment is read only from explicit `TENANT_DIRECTORY_ENVIRONMENT` on the Ledger/Directory Worker deployment and must be `staging` or `production`. TenantDirectory's persisted root and TenantRegistry acceptance receipt must match it. No fallback to `TENANT_REGISTRY_ENVIRONMENT`, inferred deployment names, or defaults.
2. **Namespace:** TenantDirectory resolves `schedulerNamespace` from its persisted accepted Registry operation. The caller cannot supply it to the new discovery API. Discovery must return exactly one active operation for `tenantId + projectId + taskId + environment + operationType`; ambiguity is a hard hold.
3. **Durable intent:** Ledger persists a separate Registry Outbox claim intent before the Directory RPC. It includes immutable operation/outbox/attempt scope, environment, stable `claimRequestId`, exact signed assertion bytes/JTI, canonical request digest, and lifecycle state. This is separate from `orchestrator_execution_start_attempts`.
4. **Replay:** After eviction or uncertain RPC completion, Ledger reloads the same intent and reuses the same assertion bytes and JTI. Directory's immutable claim event is then checked against the exact intent. A changed JTI, request digest, scope, or generation is not treated as replay.
5. **Failure handling:** Missing/ambiguous operation, invalid receipt, stale generation, expired lease, mismatched environment, or missing audit event yields a typed non-success result and reconciliation/operator hold. No automatic generation bump on expired lease.
6. **Compatibility:** Existing Task Admission contract and public intent shape remain unchanged in this first linkage slice. Registry linkage is attached at the Ledger execution-start boundary, after Task admission and before execution-start reservation.
7. **Verification:** Add behavior tests for unique/missing/ambiguous discovery, exact replay, crash-after-Directory-success, altered assertion/JTI, cross-tenant/project/task mismatch, expired lease, terminal outbox, and missing/tampered immutable claim event.

## Non-goals

- No merge, deploy, production configuration mutation, or Main changes.
- No changes to the Task Admission scheduler's public request schema.
- No exactly-once claim beyond verified idempotency, durable intent, and Directory's immutable claim event.
- No fallback namespace, synthesized operation IDs, or inferred acceptance digests.
- No duplicate Execution Start state machine.

## Acceptance criteria

- Registry namespace is sourced only from the accepted Directory record, never caller input.
- Environment is explicit and matches Directory/Registry persisted authority.
- Ledger persists exact claim intent before the RPC and reuses exact assertion/JTI after retry or eviction.
- Directory replay is accepted only with the matching immutable claim event and all scope fields.
- All focused tests and required CI/secret scans pass on the exact new SHA.
- SonarQube's current-head Reliability finding is either fixed with evidence or explicitly remains a blocker.
