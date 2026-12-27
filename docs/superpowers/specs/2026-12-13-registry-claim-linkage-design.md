# Registry Claim Linkage — Design

**Date:** 2026-12-13  
**Status:** Approved implementation direction under the user's standing instruction to continue atomic engineering fixes.  
**Scope:** `Chat-gpt`, PR #683 branch only. No Main/Production deployment or merge.

## Intent

Bind an explicitly accepted TenantRegistry execution-start operation to the corresponding Task Admission record, without accepting a caller-supplied scheduler namespace or inventing environment defaults. Preserve durable Registry Outbox claim replay across Ledger or TenantDirectory eviction.

## Current evidence

- `TenantDirectory` stores accepted Registry operation scope, including `environment`, `projectId`, `taskId`, `operationType`, and `schedulerNamespace`, in immutable operation/attempt/event records.
- Existing `discoverActiveRegistryOperation` required the caller to supply `schedulerNamespace`; this has been corrected by the new task-scoped discovery API.
- `TenantDirectory` independently requires explicit `TENANT_DIRECTORY_ENVIRONMENT` and validates accepted operation receipts against that environment.
- `TenantRegistry` validates and persists `schedulerNamespace` as part of the signed permit-admission scope; its acceptance receipt exposes that exact value.
- The Directory Signer's Registry reservation contract is explicitly restricted to `action=task.create` and binds to the Task Admission ID. `taskAdmissionRequestDigest` already supports an optional `registryLinkageDigest`.
- `OrchestratorLedger.claimTask` is the later Execution Start boundary. Its existing `orchestrator_execution_start_attempts` is a distinct durable state machine and must not be overloaded or duplicated.
- Directory Outbox claim replay requires the exact original `claimRequestId`, signed assertion JTI, request digest, principal, generation, and immutable claim event. Regenerating the assertion on retry is invalid.

## Approaches considered

1. **Pass schedulerNamespace through the Task/Scheduler API.** Rejected as the source of truth: it expands public request contracts and risks treating caller-controlled metadata as authoritative.
2. **Configure one global scheduler namespace per deployment.** Rejected: Registry operation records support multiple namespaces per tenant/operation type; a deployment default can cross-link unrelated work.
3. **Discover by immutable Task scope and derive namespace from TenantDirectory.** Selected: query by tenant, project, task, explicit environment, and `execution_start`; return the persisted namespace only when exactly one active accepted operation exists. Zero matches mean no Registry linkage was requested; multiple matches or invalid/terminal evidence fail closed. This preserves existing non-Registry Task Admission while preventing ambiguous Registry binding.

## Design

1. **Environment authority:** Read only explicit `TENANT_DIRECTORY_ENVIRONMENT` from the Ledger/Directory Worker deployment and require `staging` or `production`. TenantDirectory's persisted root and TenantRegistry acceptance receipt must match it. No fallback to `TENANT_REGISTRY_ENVIRONMENT`, inferred deployment names, or defaults.
2. **Namespace authority:** TenantDirectory resolves `schedulerNamespace` from its persisted accepted Registry operation. The caller cannot supply it to task-scoped discovery. Discovery uses `tenantId + projectId + taskId + environment + operationType`, with a `LIMIT 2` uniqueness check.
3. **Admission boundary:** Registry claim intent is prepared by Ledger during Scheduler Task Admission, before Directory Signer reservation, Platform Admission Grant issuance, and Ledger `createTask`. It is not part of later `claimTask`. The Ledger method operates on the validated Scheduler intent scope; it does not require the Task row to exist.
4. **Durable intent:** Ledger persists a separate Registry Outbox claim intent before the Directory RPC. It includes immutable operation/outbox/attempt scope, environment, stable `claimRequestId`, exact signed assertion bytes/JTI, canonical request digest, and lifecycle state. This is separate from `orchestrator_execution_start_attempts`.
5. **Linkage digest handshake:** After Ledger confirms the Directory claim, the Directory Signer reads the immutable claim context and TenantRegistry acceptance receipt. A read-only preparation step computes and returns the canonical `registryLinkageDigest`; Scheduler binds that digest into its signed admission assertion. The reservation step then re-reads the same evidence, verifies the digest, and persists the Directory reservation. The authorization/receipt path must confirm that persisted reservation before issuing a Registry-linked Directory receipt.
6. **Ledger admission persistence:** Platform Admission request/grant and Ledger `createTask` must bind the same `registryLinkageDigest`. Ledger recomputes the canonical admission request digest and stores the linkage digest in its immutable Task Admission Receipt and `task.admitted` Outbox evidence. A task with no accepted Registry operation retains the existing non-Registry admission path; a present but ambiguous, invalid, held, acknowledged, or mismatched operation is a hard non-success.
7. **Replay:** After eviction or uncertain RPC completion, Ledger reloads the same intent and reuses the same assertion bytes and JTI. Directory's immutable claim event is checked against the exact intent. Changed JTI, request digest, scope, or generation is not replay.
8. **Failure handling:** Missing Registry operation means no Registry linkage only when no accepted operation exists. Multiple matches, invalid receipt, stale generation, expired lease, mismatched environment, or missing audit event yields typed non-success/reconciliation hold. No automatic generation bump on expired lease.
9. **Compatibility:** Keep the existing public Scheduler intent shape unchanged in this slice. Registry linkage is an internal service-to-service admission extension; ordinary Tasks without a Registry operation retain current admission behavior.
10. **Verification:** Test unique/missing/ambiguous discovery, exact claim replay, crash-after-Directory-success, altered assertion/JTI, cross-tenant/project/task mismatch, expired lease, terminal outbox, missing/tampered immutable claim event, and digest propagation through Scheduler → Directory Signer → Platform Admission Signer → Ledger.

## Non-goals

- No merge, deploy, production configuration mutation, or Main changes.
- No caller-controlled scheduler namespace or new public namespace field.
- No exactly-once claim beyond verified idempotency, durable intent, and Directory's immutable claim event.
- No fallback environment, synthesized operation IDs, or inferred acceptance digests.
- No duplicate Execution Start state machine.

## Acceptance criteria

- Registry namespace is sourced only from the accepted Directory record, never caller input.
- Environment is explicit and matches Directory/Registry persisted authority.
- Ledger persists exact claim intent before the RPC and reuses exact assertion/JTI after retry or eviction.
- Claim is performed before Task Admission Grant finalization, not inside `claimTask`.
- Directory reservation, Directory receipt, Platform Admission Grant, Ledger Admission Receipt, and `task.admitted` event bind one identical linkage digest.
- Ordinary Tasks with no accepted Registry operation preserve existing behavior; ambiguous or invalid Registry evidence never silently degrades to unlinked admission.
- All focused tests and required CI/secret scans pass on the exact new SHA.
- SonarQube's current-head Reliability and duplication findings are either fixed with evidence or explicitly remain blockers.
