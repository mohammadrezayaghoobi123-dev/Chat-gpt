# Orchestrator Write Authority — Security Design

**Status:** Design for review; not an approved API/data contract or implementation authorization
**Revision:** 0.1.0
**Prepared:** 2026-12-23
**Target:** Cross-repository Master Brain integration
**Branch:** `docs/orchestrator-write-authority-design-20261223`
**Base:** `c17d5385a62d2d1ea3be7ff7577b52be7ffafb8b`
**Change boundary:** Documentation only. No runtime code, API paths, frozen contracts, database schemas, secrets, Cloudflare configuration, deployed Workers, Main, or Production are changed.

## 1. Decision and scope

The approved architectural direction for this design is:

- An internal Orchestrator Runtime is the sole command path for Task lifecycle mutations.
- Orchestrator Ledger remains the single authoritative store for Task state, version, lease/fencing and idempotency records.
- No Agent, MCP Client, or Executor may directly mutate Orchestrator Ledger.
- Ledger independently authenticates and authorizes the Orchestrator service for every mutation. Hiding a binding or endpoint is defense in depth, not the authorization boundary.
- Verifier independence and the existing Task completion gate remain mandatory.
- Artifact & Release, Brain Store, and Observability & Audit retain their separate bounded-context ownership.

This document defines a security boundary and reviewable design only. It does not authorize implementation, contract changes, migration, merge, or deployment.

## 2. Existing architecture and evidence boundary

This design extends the approved cross-repository reference architecture:
`docs/architecture/REFERENCE_ARCHITECTURE_MULTI_TENANT_V1.md`.

That architecture assigns Task/workflow/lease/fencing/idempotency/Outbox to Orchestration; immutable outputs and attestations to Artifact & Release; structured knowledge to Brain Store; and append-only governance evidence to Observability & Audit. This proposal must not create a second Ledger or move Task state into Brain Store.

The following source observations were made before preparing this design:

- `cloud-engineering-connector/orchestrator-core.js` defines the current Task state machine and independent completion gate.
- `cloud-engineering-connector/orchestrator-ledger.js` contains Task creation, Task transition, claim/lease, Outbox and reconciliation-related operations. Its `transitionTask` path currently verifies a worker assertion with agent role and applies scope, version and lease-fencing checks. This is stronger than an unauthenticated write, but it does not satisfy the newly approved rule that Agents/Executors cannot directly invoke Ledger mutations.
- `cloud-engineering-connector/index.js` exports the Ledger Durable Object class.
- `cloud-engineering-connector/wrangler.toml` declares Orchestrator Ledger bindings in source configuration.
- The connected Cloudflare runtime inventory previously showed a source-to-deployed binding mismatch. A source declaration is not proof that the deployed runtime has the same binding or that the Ledger is active as the authoritative live path.

Evidence is bounded to the inspected repository revisions and connected Cloudflare account. Other repositories, accounts, environments, deployment versions, and callers remain **UNKNOWN** until independently inventoried.

## 3. Trust boundaries and authority model

### 3.1 Allowed command path

`MCP/API/Scheduler → Admission & Identity/Policy → Orchestrator Runtime → Orchestrator Ledger`

Executor and Agent components communicate with the Orchestrator using narrowly scoped task operations. They may submit candidate outputs, progress signals, and evidence references, but they do not receive Ledger mutation credentials or direct Ledger bindings.

The Orchestrator validates the caller, derives trusted tenant/project scope, validates task assignment and lifecycle preconditions, and issues a bounded internal command to the Ledger.

The Ledger independently verifies that the command was issued by the authorized Orchestrator service and that the command is valid for the specific operation and resource.

### 3.2 Explicitly prohibited direct paths

The following principals must not directly invoke Ledger mutation methods or hold credentials that authorize those methods:

- Agents and model workers.
- MCP clients and user-facing clients.
- Executors and execution sandboxes.
- Verifiers and reviewers.
- Arbitrary Workers, webhooks, automation jobs, or plugins.
- User-supplied service identities or self-asserted actor roles.

A caller cannot gain authority by supplying `role=system`, `role=owner`, `workerId=orchestrator`, a tenant/project identifier, or a lease generation in its request body. These are untrusted claims unless bound to a verified principal and policy decision.

### 3.3 Ledger authority

Ledger mutation authorization must be based on a cryptographically authenticated service principal, not a caller-controlled role field. The Ledger must enforce this at the mutation boundary, even if a future route or Worker accidentally exposes a direct invocation path.

The service identity must be distinct from Agent/Executor identities and restricted to the minimum set of operations. It must not be a general-purpose bearer token shared with unrelated services.

## 4. Internal command envelope — conceptual only

The following are logical requirements, not approved field names, JSON schema, HTTP routes, SQL columns, or a frozen contract.

Every Orchestrator-to-Ledger command must be bound to:

- Authenticated Orchestrator service identity and expected audience.
- Explicit operation name and operation-specific authorization.
- Task identity and server-derived tenant/project scope where applicable.
- Expected Task version/state for compare-and-swap semantics.
- Lease identity/generation and fencing constraints where the operation requires them.
- Unique command/idempotency identity and canonical request digest.
- Issued-at, expiry, and bounded clock-skew policy.
- Unique command identifier or nonce with replay protection.
- Correlation/causation identifiers for audit reconstruction.
- Minimal evidence references required by the operation.

The Ledger must reject missing, malformed, expired, wrong-audience, wrong-operation, wrong-scope, replayed, or cryptographically invalid commands. Rejection must not partially mutate durable state.

The final encoding, signature algorithm, key custody, rotation, revocation, and recovery model remain design decisions requiring threat-model review. Do not select or deploy a key scheme by assumption.

**Candidate implementation finding (PR #781, not yet approved for deployment):** the initial shared-HMAC Runtime-to-Ledger design is unsuitable while the Durable Object remains owned by the public MCP Worker, because the DO receives the owner Worker's environment and HMAC uses the same key for signing and verification. The current draft implementation therefore tests Ed25519 v4 capabilities: the private signing JWK is intended to exist only in the private Runtime, while the Ledger owner Worker receives only public verification JWKs. This is a candidate correction for threat-model review, not a final deployment authorization. No signing or verification keys have been provisioned, and no Worker has been deployed. Owner-command proof still uses a separate HMAC path and remains disabled pending independent key custody.


## 5. Operation authority matrix

This matrix is the target authority policy. The complete operation inventory must be discovered from source, tests, bindings, workflows, and runtime callers before implementation.

| Operation class | Authorized command issuer | Agent/Executor direct access |
|---|---|---|
| Task admission / creation | Orchestrator Admission path | Deny |
| Task lifecycle transition | Orchestrator Runtime | Deny |
| Claim / lease issue / renewal / release | Orchestrator Scheduler/Runtime | Deny |
| Fencing generation changes | Ledger under Orchestrator authorization | Deny |
| Outbox enqueue / claim / completion | Orchestrator-controlled internal path | Deny |
| Reconciliation and recovery mutations | Dedicated Orchestrator reconciliation identity/path with bounded scope | Deny |
| Task and lease reads | Scope-authorized read path; minimum necessary fields | No unrestricted cross-tenant read |
| Candidate output submission | Executor → Orchestrator ingress | No Ledger mutation |
| Independent verification result | Verifier → Orchestrator ingress | No Ledger mutation |
| Artifact persistence and immutable versioning | Artifact & Release service | No Ledger mutation |
| Audit append | Authorized audit producer through Audit boundary | No Task-state mutation |

A dedicated scheduler or reconciler identity may be separated from the general Orchestrator identity if the threat model requires it. Such identities must remain Orchestrator-controlled, narrowly scoped, and incapable of bypassing Ledger policy.

## 6. Required invariants

1. **Single source of truth:** Ledger is the only authority for Task state and monotonic Task version.
2. **Single mutation path:** All Task lifecycle mutations pass through Orchestrator Runtime.
3. **Independent enforcement:** Ledger rejects direct Agent/Executor/MCP mutation attempts, regardless of network visibility or caller-supplied role.
4. **Trusted scope:** Tenant and project scope are derived from verified admission/identity context; caller-supplied values are selectors only.
5. **Least privilege:** Each service identity is limited to explicit operations and resource scope.
6. **Lease and fencing:** Mutations that depend on execution ownership must validate current lease owner, generation, expiry, and Task assignment atomically at the Ledger boundary.
7. **Optimistic concurrency:** Expected version/state checks occur atomically with the mutation.
8. **Idempotency:** Same command identity plus same canonical request yields the original logical outcome; same identity with different content yields conflict and no second mutation.
9. **Replay resistance:** Expired or already-consumed commands cannot be replayed to cause a second state change.
10. **Verifier independence:** Executor cannot approve its own output or directly transition a Task to a terminal state.
11. **No false completion:** Existing independent-review and exact-commit requirements remain; artifact-producing Tasks additionally require durable, verified Artifact and evidence references under the approved Task acceptance contract.
12. **Fail closed:** Authorization or evidence uncertainty prevents mutation; uncertainty is not translated into success or rejection without evidence.
13. **Auditable causality:** Every accepted mutation is traceable to principal, operation, scope, command identity, prior/resulting version, and causal evidence.
14. **No shadow authority:** No parallel Task store, hidden state machine, or alternate mutation endpoint may become authoritative.

## 7. Atomicity and failure semantics

- Authentication and policy validation must complete before durable mutation.
- The Ledger must revalidate all state-dependent preconditions inside the same atomic transaction that commits the mutation.
- A lost response after a committed mutation is resolved by replaying the same idempotency identity and retrieving the original receipt, not by issuing a new logical command.
- A lost response before commit must not create a partial state change.
- Concurrent commands against the same Task version must produce at most one accepted transition; other commands receive a version/state conflict.
- A stale lease generation must never mutate Task state, even if the caller is otherwise authenticated.
- Key service outage, policy service outage, or unverifiable identity must fail closed.
- Audit delivery failure must not silently erase the mutation trail. The implementation must define a durable transactional-outbox or equivalent recovery mechanism before claiming audit completeness.
- Reconciliation may repair retryable delivery gaps but may not invent authorization, evidence, ownership, or a successful terminal state.

## 8. Threat model and mandatory negative tests

Tests must exercise both public ingress and direct Ledger invocation attempts. At minimum:

| Threat / test | Required result |
|---|---|
| Agent calls transition directly with valid agent assertion and valid lease | Deny; no durable state change |
| Executor calls claim/renew/release directly | Deny; no durable lease change |
| MCP client calls createTask or Outbox mutation directly | Deny |
| Caller self-asserts Orchestrator role or worker ID | Deny |
| Valid Orchestrator identity, wrong audience or operation | Deny |
| Valid identity, wrong tenant/project/Task binding | Deny without cross-tenant disclosure |
| Expired, malformed, revoked, or replayed command | Deny; no second mutation |
| Same idempotency key with changed request digest | Conflict; original state preserved |
| Two concurrent commands use same expected version | At most one succeeds |
| Stale lease/fencing generation | Deny |
| Orchestrator credential unavailable or invalid | Fail closed |
| Verifier identity equals Executor identity where independence is required | Deny completion |
| Direct route bypasses Orchestrator but reaches Ledger | Ledger rejects |
| Audit/outbox response lost after commit | Idempotent recovery; no duplicate logical event |
| Runtime binding differs from approved inventory | Release gate fails; no implicit fallback |

Every negative test must assert both the response and durable state. Unit tests do not establish live identity configuration, deployed binding parity, or provider behavior.

## 9. Cross-repository implementation sequence

Implementation must follow this dependency order. Each unit is independently reviewable and has its own tests, evidence, and rollback plan.

### A — Caller and authority inventory
- Enumerate every Ledger mutation method, wrapper, import, binding, route, workflow, scheduled job, webhook, and test fixture.
- Search all repositories and deployed environments in scope.
- Classify each caller as Orchestrator, Scheduler, Reconciler, Agent, Executor, Verifier, MCP Client, or unknown.
- Produce a complete operation/caller matrix with exact source revisions.
- Exit gate: no unclassified mutation caller; any missing repository/runtime visibility remains UNKNOWN and blocks enforcement rollout.

### B — Internal command contract
- Define the signed service command, identity issuer/audience, operation allowlist, scope binding, expiry, replay protection, idempotency, and error semantics.
- Define key custody, rotation, revocation, compromise response, and recovery.
- Define version negotiation and compatibility with existing Scheduler/Executor clients.
- Exit gate: reviewed threat model and compatibility plan; no frozen contract is modified before explicit approval.

### C — Ledger-side enforcement
- Add independent Orchestrator-principal verification at every mutation boundary.
- Remove any reliance on caller-controlled actor role or worker ID for privilege.
- Preserve atomic version, lease, fencing, and idempotency checks.
- Ensure all direct Agent/Executor/MCP mutation paths fail closed.
- Exit gate: full positive/negative authorization and concurrency test matrix passes on the exact candidate SHA.

### D — Orchestrator Runtime mediation
- Route Task creation, transition, claim/lease, Outbox, and reconciliation mutations through the Orchestrator.
- Ensure Executor and Agent interfaces submit intents/results, not Ledger commands.
- Ensure retries use stable idempotency identities.
- Exit gate: source and runtime call graph show no bypass; staging evidence confirms the exact deployed bindings and principal configuration.

### E — Verifier and Artifact integration
- Preserve independent reviewer and exact Task commit binding.
- Persist immutable Artifact versions and independently read back bytes/digest.
- Bind evidence to exact Task, Artifact version, tenant/project and verifier identity.
- Exit gate: artifact-producing Task cannot complete without a fully resolvable evidence chain.

### F — Audit and reconciliation
- Record accepted and rejected mutation attempts with privacy-safe, tamper-evident metadata.
- Reconcile command receipts, Ledger state, Artifact and evidence references.
- Recovery must be idempotent and must never infer missing proof.
- Exit gate: crash/retry/replay and audit continuity tests pass.

## 10. Rollout, rollback, and release boundaries

1. Complete caller inventory before enabling enforcement.
2. Implement behind an isolated staging feature gate or non-production deployment path.
3. Run positive and negative authorization tests against the actual staging identity and Ledger binding.
4. Verify source-to-deployed binding parity and principal/key configuration.
5. Inject lost responses, retries, concurrent transitions, stale leases, expired credentials, and provider outages.
6. Reconcile all accepted commands and audit records.
7. Expand only after exact-SHA evidence is reviewed.

Rollback must disable new Orchestrator-mediated writes or revert the isolated staging candidate while preserving Ledger records and idempotency receipts. Do not restore direct Agent/Executor Ledger writes as a rollback shortcut. If a safe rollback cannot preserve authority invariants, stop writes and reconcile rather than bypass security.

Main and Production remain untouched until a separate, evidence-backed release decision and explicit authorization. This design does not authorize merge or deployment.

## 11. Unresolved decisions that block implementation

| Decision | Required evidence |
|---|---|
| Canonical Orchestrator Runtime location and deployed request path | Repository ownership map, source call graph, live route/binding inventory |
| Canonical service identity issuer and audience | Issuer/JWKS or equivalent, trust roots, audience rules, revocation behavior |
| Key custody and rotation | Owner, storage boundary, rotation/revocation/recovery tests |
| Complete Ledger mutation surface | Exhaustive source/test/workflow/runtime caller inventory |
| Scheduler and Reconciler identity split | Threat model and least-privilege operation matrix |
| Existing client compatibility | Consumer inventory, version negotiation and migration/rollback plan |
| Audit atomicity | Transactional outbox or equivalent evidence and crash-recovery tests |
| Runtime binding parity | Exact deployed Worker versions, DO bindings and staging smoke evidence |

Until these are closed with evidence, implementation readiness is **UNKNOWN / NOT READY**.

## 12. Acceptance criteria for a future implementation PR

A future implementation PR may be considered for review only if:

- Every Ledger mutation surface and caller is inventoried.
- No Agent, Executor, MCP Client, Verifier, or untrusted Worker can mutate Ledger directly.
- Ledger independently authenticates and authorizes the Orchestrator service for every mutation.
- Scope, operation, version, lease/fencing, idempotency and replay checks are enforced at the durable mutation boundary.
- Positive, negative, concurrency, crash/retry, and replay tests pass on the exact candidate SHA.
- Existing Task state machine and independent completion requirements remain compatible.
- Source-to-deployed binding and identity parity is proven in staging.
- Artifact, evidence and audit references are resolvable for artifact-producing Tasks.
- CI, secret scanning, dependency checks and targeted integration tests pass on the exact candidate SHA.
- Staging evidence is distinct from unit-test evidence.
- Main and Production remain untouched absent a separate release decision.

---

**Review request:** Please review this design as the proposed security authority boundary. Changes to implementation, API/data contracts, database schema, secrets, Cloudflare runtime, Main, or Production are out of scope until this document is reviewed and separately approved.
