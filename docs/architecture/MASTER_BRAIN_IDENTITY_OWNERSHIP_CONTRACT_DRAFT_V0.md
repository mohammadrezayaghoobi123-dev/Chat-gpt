# Master Brain Identity and Ownership Contract — Draft v0.1

> **Scope notice — 2026-12-07 (MB-DEC-009):** OpenClaw is preserved as an optional, deferred runtime adapter; no active runtime or reliable access is established. This draft remains a historical, proposed design input for future adapter identity/ownership, not the current active contract and not authorization to connect or activate a runtime. Any adapter must use the tenant-scoped Executor Gateway and shared Task/Identity/Capability/Lease/Result/Audit contracts without Ledger authority. The current platform boundary is described in [Task Admission and Tenant-Scoped Executor Lease Contract Draft v1.0](MASTER_BRAIN_TASK_ADMISSION_EXECUTOR_LEASE_CONTRACT_DRAFT_V1.md).


- **Status:** PROPOSED — NOT APPROVED
- **Authority:** NONE; this document grants no runtime, data, signing, or deployment authority
- **Version:** 0.1.0-draft
- **Date:** 2026-12-03
- **Scope:** Chat-gpt Worker/Orchestrator, Master-Brain-MCP-Hub, Master_Brain Backend, and OpenClaw executor boundary
- **Evidence baseline:** `docs/architecture/2026-12-03-cross-repository-integration-boundary-audit.md`

## 1. Purpose and non-goals

Define a reviewable target contract for identity, ownership, authorization, and correlation before any live cross-service adapter is enabled.

This draft does not:
- establish a shared identity provider or issuer;
- modify any repository outside Chat-gpt;
- change the existing Brain API v1 wire contract;
- claim that Backend tenant isolation exists;
- authorize Task admission, Lease mutation, Outbox delivery, or OpenClaw execution;
- authorize Staging or Production changes.

All fields and flows below are proposals until each owning service approves a versioned contract and demonstrates implementation evidence.

## 2. Evidence-backed current state

| Boundary | Observed contract | Safe interpretation |
|---|---|---|
| MCP Hub → Brain Backend | Shared `BRAIN_API_KEY` must match Backend `API_TOKEN` for protected routes | Service credential possession only; not end-user identity |
| BrainEntry source metadata | Optional `source.user_id`, `source.project`, and `source.session_id` | Descriptive metadata; not authorization or tenant isolation |
| Backend governance repository | Project brief describes a governance repository with no runtime endpoint | Runtime/code authority mismatch must be resolved by Backend owners |
| Worker → Ledger | Source contains signer/assertion and Task/Lease code; live Ledger/TenantDirectory namespaces were absent from the audited Cloudflare inventory | Source existence is not active service authority |
| OpenClaw → project services | No verified session-to-principal, tenant, task, or lease-generation binding | Separate Gateway identity; no inherited Brain or Ledger access |

The current BrainEntry contract does not establish a mandatory tenant owner or database-enforced tenant isolation. Multi-tenant exposure is therefore prohibited until that gap is closed and tested.

## 3. Proposed identity vocabulary

These identifiers are distinct and must not be substituted for one another:

- **Principal:** a human user or a workload/service identity authenticated by a trusted issuer.
- **Tenant:** the security and data-isolation boundary; resolved and authorized by the receiving service.
- **Project:** a resource within a tenant; it is not itself an authorization credential.
- **Session:** a bounded interaction context; it is not a principal.
- **Task:** an immutable unit of admitted work owned by the designated Task system of record.
- **Lease generation:** a monotonically increasing fencing value for one task execution ownership period.
- **Correlation ID:** a non-authorizing trace identifier propagated across service calls.
- **Receipt ID:** a delivery/reconciliation reference; it does not grant authority by itself.

Identifiers should be opaque, non-secret, stable within their owning namespace, and validated at every receiving boundary. User-supplied strings must never be treated as proof of membership.

## 4. Proposed ownership matrix

| Data or authority | Proposed sole owner | Current status |
|---|---|---|
| BrainEntry persistence and BrainEntry idempotency | Master_Brain Backend | Source implementation observed; tenant isolation not established |
| MCP tool validation and Backend client | Master-Brain-MCP-Hub | Source implementation observed; no canonical persistence authority |
| Tenant membership and authorization policy | Designated identity/authorization authority, to be selected | NOT ESTABLISHED |
| Connector policy for GitHub operations | Chat-gpt Worker policy boundary | Source exists; not a substitute for Backend identity |
| Task admission and Task state | Orchestrator Ledger, only after admission authority is independently approved and runtime is verified | NOT ACTIVE / NOT ESTABLISHED |
| Lease generation and fencing | Orchestrator Ledger, only after service activation | Source/test evidence is not runtime proof |
| TRA signing keys and reconciliation policy | Independent governed signer boundary, to be selected | NOT ESTABLISHED |
| Agent execution session | OpenClaw Gateway | Separate runtime; no cross-system identity binding established |
| Dashboard presentation/read model | Chat-gpt dashboard | Read-only; no authority |

No two services may independently write the same system-of-record entity. The dashboard is never an owner of source records or authorization decisions.

## 5. Proposed authenticated request context

The eventual inter-service contract should carry a verifiable context with, at minimum:

| Claim | Purpose | Validation owner |
|---|---|---|
| `iss` | Trusted issuer identifier | Receiver allowlist |
| `sub` | Principal identifier, human or workload | Issuer and receiver |
| `aud` | Intended receiving service | Receiver |
| `iat`, `exp` | Issuance and expiry | Receiver clock/policy |
| `jti` | Unique assertion identifier for replay control | Receiver |
| `tenant_id` | Tenant context, when applicable | Receiver-side membership policy |
| `project_id` | Scoped project context, when applicable | Receiver-side project policy |
| `scope` | Narrow permitted operation set | Receiver authorization policy |
| `authz_version` | Policy/membership version for revocation and stale-claim detection | Authorization authority |
| `correlation_id` | End-to-end trace correlation | Observability layer |

This is a proposed claim set, not a statement that OIDC, JWT, a specific issuer, or any of these claims is deployed today. Token format, issuer, key rotation, revocation/introspection, clock-skew policy, and workload federation remain explicit design decisions.

A valid signature proves only that a configured key signed a particular byte sequence. It does not prove truth, tenant membership, policy approval, or factual correctness of the evidence.

## 6. Authorization invariants

1. Authentication and authorization are separate checks.
2. The receiver derives or independently verifies principal and tenant context; it does not trust a caller-provided `user_id`, `tenant_id`, or project label.
3. Every resource read/write is authorized against its canonical owner and tenant at the receiving service.
4. A service credential is scoped to one workload boundary and is never reused as an end-user identity.
5. Cross-tenant requests fail closed and reveal no existence information beyond the approved disclosure policy.
6. Revocation and membership changes have a defined ordering relative to task admission and execution start.
7. No public Worker, MCP tool, or OpenClaw tool can mint or expose a broad signing capability.
8. Task assertions bind the exact operation, tenant/project scope, immutable Task ID, canonical Task digest, policy decision, expiry, and replay identifier.
9. Lease-sensitive results bind Task ID and lease generation; stale generations are rejected at the Ledger receiver.
10. Correlation IDs are trace-only and never confer authorization.

## 7. Proposed operation flows

### 7.1 Brain memory

1. An authenticated client invokes the MCP Hub tool explicitly; no ambient transcript access is assumed.
2. The Hub validates the tool input and authenticates to the Backend as its own workload.
3. The Backend authenticates the workload and independently authorizes the target data scope.
4. The Backend persists BrainEntry and idempotency state as one receiver-owned operation.
5. The response carries the canonical entry ID, timestamp, and correlation reference.

Before multi-tenant use, the Backend must choose and implement a tenant model, derive tenant ownership from trusted authorization context, enforce isolation in application and database layers, and pass negative cross-tenant tests. The current shared API token is insufficient.

### 7.2 Task admission and execution

1. An authenticated requester submits a canonical Task proposal.
2. The designated admission authority resolves principal, tenant, project, policy, and exact canonical Task digest.
3. An isolated signer issues a short-lived, operation-bound assertion only after independently verifiable admission evidence exists.
4. The Ledger verifies the assertion, replay state, scope, and exact Task digest before creating the Task.
5. The Ledger alone owns Lease generation and fencing.
6. OpenClaw receives only a bounded task envelope and execution credential for the exact task/lease generation.
7. The Ledger validates result submission against the active generation and records an idempotent receipt.

This flow is disabled until signer isolation, admission provenance, tenant authorization, live Ledger bindings, and failure semantics are proven.

### 7.3 Outbox delivery

The Outbox owner commits durable event/receipt state. A Consumer may retry delivery, but provider-level exactly-once behavior is not claimed unless the provider supports a stable idempotency contract and ambiguous acknowledgements are reconciled. Durable discovery/recovery must not depend solely on an ephemeral wake-up.

## 8. Required adversarial acceptance tests

| Test | Attack or failure | Required result |
|---|---|---|
| ID-01 | Caller substitutes another tenant ID | Receiver denies; no cross-tenant read/write |
| ID-02 | Shared service token used as a user identity | Denied; workload identity cannot impersonate a human |
| ID-03 | Expired or revoked assertion replayed | Denied; replay is observable |
| ID-04 | Assertion audience is another service | Denied |
| ID-05 | Project belongs to another tenant | Denied at receiver |
| ID-06 | Task payload/digest changed after signing | Denied |
| ID-07 | Duplicate assertion or idempotency key with changed body | Conflict/denial; no second mutation |
| ID-08 | Revocation races with task start | Deterministic documented ordering; stale authorization cannot silently proceed |
| ID-09 | OpenClaw submits under an old lease generation | Denied by Ledger |
| ID-10 | Correlation ID is forged or reused | No authorization effect; trace collision handled safely |
| ID-11 | Backend legacy memory route and BrainEntry route are mixed | No implicit cross-family read/write or ID equivalence |
| ID-12 | MCP client omits `brain_observe` | Observation gap is visible; no claim of ambient capture |
| ID-13 | Provider accepts Outbox event but ACK is lost | Retry/reconciliation follows explicit provider idempotency or at-least-once semantics |

## 9. Unresolved owner decisions — blockers

- Select the identity issuer and whether human and workload principals share an issuer.
- Decide Backend single-tenant versus multi-tenant operation.
- Name the canonical Tenant membership/authorization owner and revocation source.
- Resolve the Backend governance-documentation versus runtime-code authority mismatch.
- Decide platform-global versus tenant-scoped Task admission.
- Approve canonical identifier formats and resource ownership.
- Define signing-key custody, rotation, revocation, and independent signer governance.
- Define policy versioning and authorization freshness at task start.
- Define OpenClaw executor authentication and credential delivery.
- Define Outbox provider idempotency and ambiguous-ACK reconciliation.
- Define audit retention, privacy minimization, and correlation-ID handling.

No unresolved decision may be filled by dashboard defaults or inferred from source names.

## 10. Approval and activation gates

This draft may become an approved contract only after:
1. Each owning service owner reviews the sections affecting that service.
2. The selected issuer, ownership matrix, tenant model, and revocation semantics are explicitly decided.
3. Each service publishes a versioned contract and compatibility tests.
4. Run the recorded internal hostile-verification protocol: contract consistency, adversarial falsification, security-boundary, concurrency/failure, and evidence-reconciliation passes. These are internal checks and must not be represented as independent external assurance.
5. Staging proves the exact candidate artifact and actual bindings without Production writes.

Until then, the only permitted use of this document is design review. All live integration gates remain NOT ESTABLISHED; Production authorization remains NONE.
