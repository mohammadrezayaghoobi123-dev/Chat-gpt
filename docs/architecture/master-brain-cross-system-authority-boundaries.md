# Master Brain Cross-System Authority Boundaries

**Status:** architecture contract proposal. This document does not declare any component production-ready.

## Purpose

Define which repository owns each state and prevent the three-repository platform plus replaceable execution clients from creating duplicate authorities or confusing memory records with executable Task state.

## Repository roles — evidence-based

| Repository | Verified current role | Must not become |
| --- | --- | --- |
| Chat-gpt | Platform Admission Scheduler, TenantDirectory/Ledger and tenant-scoped Executor Gateway (PR #603) | Executor runtime or Master Brain memory database |
| Master-Brain-MCP-Hub | MCP stdio adapter for Brain memory tools; Brain search/save/stats/recent/observe; HTTP client to BRAIN_API_URL using BRAIN_API_KEY | Orchestrator Ledger client, Task scheduler or Lease authority |
| Master_Brain | Backend runtime candidate exists on stacked PR #2/#19 branches; main remains template/governance baseline | TenantDirectory identity authority, Task/Lease Ledger or production-ready backend |

## Hard authority boundaries

1. TenantDirectory is the membership/policy authority for platform Task admission.
2. Orchestrator Ledger is the sole authority for platform Task creation, claim, Lease generation, renewal, fencing, settlement, Outbox and UNKNOWN reconciliation.
3. The Executor is a replaceable client. It consumes only Ledger-authorized claims and must enforce the current Lease generation before write-capable actions.
4. Master Brain Backend owns BrainEntry/memory semantics and, under the approved AT-002 A+C target architecture, the logical Artifact Registry (artifact identity, immutable manifest lifecycle, tenant/project/task authorization, retention policy, and manifest issuance) only after its runtime implementation, persistence, tenant-authorization contract, and signing-key trust path are verified. This Artifact Registry authority does not transfer Task/Lease ownership: Orchestrator Ledger remains the sole owner of platform Task and Lease state. Until those runtime gates pass, Backend Artifact Registry ownership is a target boundary, not an implemented capability.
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
3. An authenticated Executor client receives a bounded Task/Lease claim projection through the per-worker HTTPS Executor Gateway (/v1/executor/*), not through MCP. The immutable Task Admission Receipt remains Ledger-owned and is not exposed in the Executor response.
4. The Executor binds the Task/tenant/project/worker/lease generation to its active execution context.
5. The Executor renews its Lease and submits bounded nonterminal outcomes through the Gateway using a per-worker credential; the Gateway mints operation-scoped Ledger assertions server-side. The Ledger alone enforces final completion from machine-verifiable evidence and versioned policy.
6. Brain memory writes, if requested, occur through the separate Brain API/MCP Hub path and are not part of Task authorization or settlement.

## Integration blockers confirmed by source review

- The current MCP Hub exposes memory-oriented tools and calls the Brain HTTP API. PR #54's passing immutable-candidate integration proves the BrainEntry client contract only. PR #55 records that semantic search is advertised by Hub but Backend returns HTTP 501; semantic retrieval remains DISPUTED / NOT ESTABLISHED. No Ledger claim/renew/settle adapter is present in the MCP Hub; the new Executor Gateway is a separate Chat-gpt Worker route.
- Master_Brain main PROJECT_STATE.md and API/data contracts remain template-level. A real HTTP BrainEntry runtime exists only in candidate PR #2/#19 branches, not main. PR #2's source-pinned hostile review says its static Bearer auth does not establish end-user/tenant identity and its schema has no tenant/task/lease/RLS. PR #17 proposes a separate tenant-authorization contract but is Draft, marked PROPOSED — owner decision required, and leaves principal issuer, TenantDirectory owner, project authorization and database isolation decisions unresolved.
- The Master_Brain contract files are German template documents and conflict with the project's requirement for precise, versioned English technical integration contracts.
- No specific agent runtime is selected or required for the current integration release. Owner decision MB-DEC-009 preserves OpenClaw as an optional, deferred local/external adapter; current operational state is NOT_ESTABLISHED. Any future runtime adapter must remain replaceable, consume claims through the Executor Gateway, and must not create a second admission, Lease, or completion authority. OpenClaw activation and restoration of bootstrap/watchdog assets require separate review.
- The platform candidate verifies TenantDirectory esp1 permits inside the Ledger and returns generation-fenced claim receipts. PR #603 is the current combined /v1/executor/* HTTPS Gateway candidate with per-worker credential mapping and server-side assertion minting; it is branch-only code and is not merged or deployed. No live per-worker credential or assertion-key configuration has been provisioned. The MCP Worker still exposes task_submit only for intent intake, and its shared MCP bearer maps to a service principal, not an Executor worker identity. Executor's runtime client, host-secret custody, lease controller and tool-boundary fencing remain unimplemented.

## Integrated Platform candidate and integration gate

PR #603 is the current combined, runtime-neutral integration candidate. Its branch is based on the bounded-admission candidate and contains the reconciled per-worker Executor Gateway and Ledger state-operation changes in the same `orchestrator-ledger.js` owner file. Independent green checks on earlier sibling candidates are historical evidence only; acceptance is determined by checks on the exact PR #603 head.

The current PR #603 head has completed its repository test workflow, Gitleaks PR/ref scan, and allowlist-integrity check successfully. The post-deploy staging smoke is skipped and therefore provides no staging or deployment evidence. The PR remains open, draft, unmerged, and branch-only. Do not merge or deploy based on this evidence alone.

Before any future merge, rerun the complete Cloudflare/Node suite, tenant-isolation, idempotency, queue-capacity, claim/renew/release/transition, and full-history secret scan on the exact proposed merge head. Preserve the source branches until the combined candidate is accepted. No merge or deploy is authorized by this document.

## Executor state-read disclosure gate

The Ledger validates and persists the complete Admission Receipt internally. Neither the successful Claim projection nor the `readExecutionState` Lease projection returns that receipt or its principal, membership, policy-decision, or grant-digest fields. A hostile regression test asserts that principal, membership, policy-decision, and grant-digest fields are absent from the Executor response. The receipt remains persisted and is still used for scope/integrity checks inside the Ledger.

The Gateway now emits a versioned `projectionVersion: 1` Executor state response and constructs the Task object from a strict metadata allowlist: task identity/scope, state/version, creation/update timestamps, agent round, and assigned executor identity. It validates that the Task scope and assignee match the authenticated request. Task state must belong to the canonical `TASK_STATES` enumeration; Task data must be a plain data object with no inherited fields, symbols, non-enumerable properties, or accessors. Unknown Task fields (including opaque execution payloads) fail closed with `EXECUTOR_TASK_PROJECTION_UNAVAILABLE`; they are not silently dropped or returned. The current repository contains no deployed Executor consumer or formal execution-input schema, and `inputHash` is persisted separately from `task_json`. Therefore this v1 contract is intentionally metadata-only. Any future execution-input delivery requires a separately specified, versioned, size-bounded, integrity-bound field and dedicated consumer contract tests before exposure.

## Required independent workstreams

### Workstream A — Platform Task authority
- Complete admission queue, Ledger claim, lease renewal, transition/settlement, Outbox and UNKNOWN reconciliation.
- Publish exact Gateway/Ledger API schemas and worker assertion key lifecycle; keep signing keys server-side.
- Prove tenant isolation and atomicity in Durable Object owner tests.

### Workstream B — Runtime-neutral Executor contract
- Keep the per-worker HTTPS Gateway contract runtime-neutral; do not connect directly to the Ledger.
- Require an authenticated bounded Claim response and current-generation fencing for every write-capable operation.
- Define lease renewal/abort semantics at the client boundary.
- Keep execution runtime selection outside the platform authority layer.

### Workstream C — Brain memory service
- Establish whether a real Backend exists, its runtime entry point, persistence, auth and deployment ownership.
- Replace template-only API/data contracts with source-aligned schemas only after the actual backend is identified.
- Keep BrainEntry idempotency, tenant scope and retention separate from Task/Lease records.

### Workstream D — MCP Hub
- Preserve current memory tool contracts.
- Align semantic search behavior to the actual Backend implementation.
- Do not add Task/Lease tools unless a separate adapter contract and authority boundary are explicitly designed; do not make MCP Hub a Ledger owner.

## AT-002 Artifact authority — approved target, not yet implemented

The approved architecture combines:

- **A — Backend logical authority:** Master Brain Backend owns the tenant-scoped Artifact Registry and its immutable manifest lifecycle, authorization, retention, and signed manifest issuance, subject to runtime and security gates.
- **C — Independent durable storage:** a replaceable storage adapter owns physical artifact bytes, immutable writes, fresh read-back, digest verification, and recovery.

The Backend is not the physical blob store; Storage is not the logical policy authority; Ledger stores only verified manifest references and remains the Task/Lease state owner. The Executor is a replaceable client; MCP Hub remains a memory-tool adapter.

The normative details and hostile acceptance matrix are in `docs/architecture/2026-12-06-at002-artifact-ownership-contract.md`. This target decision does not establish that the Backend runtime or durable storage adapter currently exists.

## Newly confirmed runtime blockers

- The Executor Gateway currently has no provisioned per-worker credential. It fails closed until an operator creates a unique high-entropy secret and configures only its SHA-256 digest and workerId mapping.
- A runtime-side Gateway client and lease-renewal controller are outside this platform-only candidate and are not required for its acceptance.
- No durable result-artifact store/binding has been verified. A result digest alone is insufficient; a Task must not enter VERIFYING until an independent machine verifier can retrieve the exact artifact and verify its integrity.
- The Backend's proposed tenant authorization ADR has unresolved owner decisions. Per-worker Executor credentials must not be used as a substitute for end-user membership or BrainEntry tenant authorization.
- The Chat-gpt Executor Gateway permits SCHEDULED -> RUNNING and RUNNING -> VERIFYING/BLOCKED/FAILED/RETRY_WAIT. COMPLETED remains excluded. The Ledger atomically clears the Executor Lease when VERIFYING is persisted, so the Ledger retains the next state transition and requires a machine-verifiable evidence/policy decision before completion.

## Integration acceptance gates

- Every cross-repository request/response has a versioned schema and exact producer/consumer tests.
- Each mutable state has exactly one owner.
- All cross-tenant access is denied at the owning boundary.
- Claim, renewal, settlement and side effects are idempotent/fenced.
- UNKNOWN remains quarantined until positive evidence exists.
- Restart/recovery cannot reuse stale in-memory capabilities.
- Exact SHAs and CI evidence are recorded for all three repositories.
- No production readiness claim is made from docs, mocks or branch-only CI alone.

## Current decision

The platform contract is runtime-neutral: a tenant-scoped, per-worker Executor may consume Ledger-authorized claims through the Gateway. No specific runtime is selected or required. Merge, deploy, production changes, live Gateway changes, and secret/config changes remain out of scope.
