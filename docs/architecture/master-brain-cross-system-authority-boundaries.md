# Master Brain Cross-System Authority Boundaries

**Status:** architecture contract proposal. This document does not declare any component production-ready.

## Purpose

Define which repository owns each state and prevent the four-repository system from creating duplicate authorities or confusing memory records with executable Task state.

## Repository roles — evidence-based

| Repository | Verified current role | Must not become |
| --- | --- | --- |
| Chat-gpt | Platform Admission Scheduler, TenantDirectory/Ledger integration and Task/Lease protocol candidate | OpenClaw runtime or Master Brain memory database |
| openclaw | Agent runtime, existing Agent Run Admission, local and delegated execution | Task scheduler, Task database or membership authority |
| Master-Brain-MCP-Hub | MCP stdio adapter for Brain memory tools; Brain search/save/stats/recent/observe; HTTP client to BRAIN_API_URL using BRAIN_API_KEY | Orchestrator Ledger client, Task scheduler or Lease authority |
| Master_Brain | Backend runtime candidate exists on stacked PR #2/#19 branches; main remains template/governance baseline | TenantDirectory identity authority, Task/Lease Ledger or production-ready backend |

## Hard authority boundaries

1. TenantDirectory is the membership/policy authority for platform Task admission.
2. Orchestrator Ledger is the sole authority for platform Task creation, claim, Lease generation, renewal, fencing, settlement, Outbox and UNKNOWN reconciliation.
3. OpenClaw is the Executor. It uses its existing Agent Run Admission lifecycle to bind a Ledger-verified claim to one run.
4. Master Brain Backend owns BrainEntry/memory semantics only after its runtime implementation and API contract are verified. It does not own platform Task or Lease state.
5. MCP Hub is a memory-tool adapter. It must not be used as a substitute for the authenticated Ledger API. Its current API contract only describes Brain memory endpoints.

## Non-equivalences

- A BrainEntry, memory ID, search result, session ID or audit event is not a Task.
- A taskId supplied by a prompt, memory record, MCP tool argument or public HTTP request is not execution authority.
- A Brain API bearer token is not a Ledger worker assertion.
- MCP stdio authentication is not a Ledger worker identity.
- Tenant/project labels in memory metadata are not TenantDirectory membership proofs.
- A green CI run in one repository does not validate contracts in another repository.

## Cross-system execution path

1. TenantDirectory authenticates principal membership and policy, then signs the existing esp1 Execution Start Permit for the Ledger audience.
2. Orchestrator Ledger verifies and consumes that permit as part of its atomic claim/lease transaction.
3. The trusted OpenClaw host adapter receives the committed Ledger claim receipt through a pinned authenticated Ledger transport.
4. OpenClaw binds the Task/tenant/project/worker/lease generation to its existing admitted run context.
5. OpenClaw renews and settles through Ledger operations using host-held, operation-scoped worker assertions.
6. Brain memory writes, if requested, occur through the separate Brain API/MCP Hub path and are not part of Task authorization or settlement.

## Integration blockers confirmed by source review

- The current MCP Hub exposes memory-oriented tools and calls the Brain HTTP API. PR #54's passing immutable-candidate integration proves the BrainEntry client contract only. PR #55 records that semantic search is advertised by Hub but Backend returns HTTP 501; semantic retrieval remains DISPUTED / NOT ESTABLISHED. No Ledger claim/renew/settle adapter was found in the inspected MCP entry point or API contract.
- Master_Brain main PROJECT_STATE.md and API/data contracts remain template-level. A real HTTP BrainEntry runtime exists only in candidate PR #2/#19 branches, not main. PR #2's source-pinned hostile review says its static Bearer auth does not establish end-user/tenant identity and its schema has no tenant/task/lease/RLS. PR #17 proposes a separate tenant-authorization contract but is Draft and leaves owner decisions unresolved.
- The Master_Brain contract files are German template documents and conflict with the project's requirement for precise, versioned English technical integration contracts.
- The OpenClaw repository has an existing Agent Run Admission and execution identity lifecycle. This should be reused; a parallel admission owner would violate single-owner architecture.
- The platform candidate already verifies TenantDirectory esp1 permits inside the Ledger and returns generation-fenced claim receipts. The MCP Worker currently exposes task_submit only for intent intake; it does not expose a per-Executor claim/renew/settle API. Its current shared MCP bearer maps to a service principal, not a distinct OpenClaw worker identity. Therefore an authenticated remote Executor gateway and per-worker credential/identity mapping are missing.

## Required independent workstreams

### Workstream A — Platform Task authority
- Complete admission queue, Ledger claim, lease renewal, transition/settlement, Outbox and UNKNOWN reconciliation.
- Publish exact API schemas and worker assertion key lifecycle.
- Prove tenant isolation and atomicity in Durable Object owner tests.

### Workstream B — OpenClaw Executor adapter
- Implement a host-only Ledger client/adapter using pinned authenticated transport.
- Bind claims to existing Agent Run Admission and assertSourceCurrent.
- Add lease renewal/abort and write-capable tool fencing.
- Keep LOCAL execution behavior unchanged.

### Workstream C — Brain memory service
- Establish whether a real Backend exists, its runtime entry point, persistence, auth and deployment ownership.
- Replace template-only API/data contracts with source-aligned schemas only after the actual backend is identified.
- Keep BrainEntry idempotency, tenant scope and retention separate from Task/Lease records.

### Workstream D — MCP Hub
- Preserve current memory tool contracts.
- Align semantic search behavior to the actual Backend implementation.
- Do not add Task/Lease tools unless a separate adapter contract and authority boundary are explicitly designed; do not make MCP Hub a Ledger owner.

## Integration acceptance gates

- Every cross-repository request/response has a versioned schema and exact producer/consumer tests.
- Each mutable state has exactly one owner.
- All cross-tenant access is denied at the owning boundary.
- Claim, renewal, settlement and side effects are idempotent/fenced.
- UNKNOWN remains quarantined until positive evidence exists.
- Restart/recovery cannot reuse stale in-memory capabilities.
- Exact SHAs and CI evidence are recorded for all four repositories.
- No production readiness claim is made from docs, mocks or branch-only CI alone.

## Current decision

Model A is selected: tenant-scoped OpenClaw Executor. The model is approved for branch-only design and implementation work. Merge, deploy, production changes, live Gateway changes, and secret/config changes remain out of scope.
