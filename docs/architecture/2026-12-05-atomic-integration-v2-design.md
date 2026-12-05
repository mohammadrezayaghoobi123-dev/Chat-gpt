# Atomic Integration v2 — Cross-Repository Design

- **Date:** 2026-12-05
- **Status:** Design candidate for owner review
- **Baseline repository:** `mohammadrezayaghoobi123-dev/Chat-gpt`
- **Baseline branch:** `main`
- **Baseline commit:** `c17d5385a62d2d1ea3be7ff7577b52be7ffafb8b`
- **Implementation branch:** `integration/atomic-integration-v2-20261205`
- **Production authorization:** NONE
- **Deployment authorization:** NONE
- **Scope:** Cross-repository contracts and safe integration sequence for Chat-gpt Worker/Orchestrator, Master_Brain Backend, Master-Brain-MCP-Hub, and OpenClaw.

## 1. Decision summary

Atomic Integration v2 is a **contract-led, independently verifiable integration program**. It does not physically merge repositories, databases, credentials, or runtime authorities. Each repository remains independently versioned and deployable. Integration occurs through explicit, versioned, authenticated contracts and separately reviewed pull requests.

The first implementation unit is the integration control plane: an evidence-backed contract map, dependency graph, acceptance gates, and repository-specific work packages. Runtime activation is prohibited until the exact source artifact, identity model, signer authority, live resource parity, and staging evidence are established.

The design supersedes any older proposal that assumes PRs can be merged as one stack solely because their CI runs are green. Current-main source and dated runtime evidence take precedence over historical branch summaries.

## 2. Current evidence baseline

The following evidence was inspected at exact Chat-gpt main commit `c17d5385a62d2d1ea3be7ff7577b52be7ffafb8b`:

| Area | Source evidence | Current interpretation |
|---|---|---|
| Cross-repository boundaries | `docs/architecture/2026-12-03-cross-repository-integration-boundary-audit.md` | Four systems have distinct responsibilities; no physical merge |
| Tenant architecture | `docs/architecture/REFERENCE_ARCHITECTURE_MULTI_TENANT_V1.md` | Tenant/project identity and isolation are foundational |
| TenantDirectory | `cloud-engineering-connector/identity/tenant-directory.js` | Membership versions and policy-scope epochs are implemented in source |
| Tenant context | `cloud-engineering-connector/identity/tenant-context.js` | Principal and tenant context are server-derived and immutable |
| Orchestrator | `cloud-engineering-connector/orchestrator-ledger.js` | Ledger owns task/lease/outbox state transitions |
| Reconciliation proof | `cloud-engineering-connector/orchestrator-reconciliation-evidence.js` | Signed bounded claims are verified; factual truth/provenance remains a separate concern |
| Query-plan regression tests | `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-query-plan.test.js` | Candidate, backfill, and existence-query plans have index assertions |
| Outbox receipt tests | `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-outbox-atomic-receipt.test.js` | Event-scoped receipts and local atomic settlement are source/test-supported |
| Connector test commands | `cloud-engineering-connector/package.json` | `npm test` runs Node and Durable Object suites; `npm run check` checks syntax and Wrangler dry-runs |
| Secret history scan | `.github/workflows/secret-history-scan.yml` | Full-history scan is configured for PRs, main pushes, and scheduled runs |
| Runtime parity | `docs/audits/2026-12-02-cloudflare-runtime-binding-parity.md` and 2026-12-03 boundary audit | Live Ledger/TenantDirectory binding parity and source-to-deployment provenance are not established |

The exact external repository refs and selected Backend, MCP Hub, and OpenClaw source/documentation blobs are recorded in `docs/evidence/2026-12-05-atomic-integration-baseline.md`. The OpenClaw recursive tree response was truncated; its inspection is explicitly partial. The baseline is a source snapshot, not proof that all tests were run in this execution. The Cloudflare inventory in the dated audit is read-only historical evidence and must be refreshed before any staging decision.

## 3. System boundaries and authorities

### 3.1 Master_Brain Backend — canonical BrainEntry authority

- Owns BrainEntry persistence and receiver-side idempotency for its documented API.
- Owns any future tenant authorization for BrainEntry records.
- Does not own Orchestrator Task, Lease, or Outbox state.
- The existing legacy `/memory/*` and canonical `/api/brain/*` data families remain separate until a versioned migration and reconciliation proof is approved.
- Multi-tenant BrainEntry isolation is **NOT ESTABLISHED** by the inspected baseline. Descriptive `user_id` or `project` fields and a shared bearer token are not tenant authorization.

### 3.2 Master-Brain-MCP-Hub — MCP edge/client authority

- Calls the Backend through a typed client contract.
- Is not a second Brain database.
- Does not passively observe all stdio conversation traffic. Durable observation requires explicit `brain_observe`, a verified hook, or an explicit client integration.
- Must not receive Ledger signing keys, broad Backend database credentials, or OpenClaw Gateway credentials.

### 3.3 Chat-gpt Worker/Orchestrator — connector and execution-state authority

- Owns the GitHub/Cloudflare connector implementation and the source-level TenantDirectory, OrchestratorLedger, Lease, and Outbox state machines.
- TenantDirectory is the authority for membership and project-policy state.
- OrchestratorLedger is the authority for Task, Lease generation, and Outbox receipt state.
- Worker source/configuration and a declared Durable Object binding do not prove that the corresponding live namespace is provisioned or bound.
- Scheduler-to-Task admission provenance and the independent signer boundary remain **NOT ESTABLISHED** in the dated cross-repository audit. A helper that signs caller-provided fields is not proof of a genuine scheduled-event origin.
- The Worker must not expose a Scheduler signer or private reconciliation key through public HTTP/MCP paths.

### 3.4 OpenClaw — agent execution authority

- Remains a separate Gateway/runtime and execution environment.
- Must use a narrow executor adapter with authenticated, task-bound scope, short-lived capability, Lease-generation fencing, bounded result submission, and explicit idempotent acknowledgement.
- Must not receive a general Backend token, Ledger signing key, TRA private key, or broad Cloudflare credential.
- No end-to-end binding from OpenClaw session identity to Backend principal, TenantDirectory membership, Task ID, Lease generation, or Outbox receipt is established in the inspected baseline.

### 3.5 Independent proof/reconciliation authority

- A coordinator may gather evidence, schedule bounded checks, and report discrepancies.
- It must not be able to self-issue the proof it evaluates or mutate Ledger state directly.
- Any signing authority must be isolated from the public Worker, MCP Hub, Backend, and OpenClaw runtime.
- A valid signature proves origin/integrity under a key policy; it does not prove that evidence is factually true or independent.

## 4. Canonical contract graph

```text
Human / Service / Agent Principal
            |
     Trusted Authenticator
            |
     TenantDirectory
     membership + policy
            |
   versioned authorization decision
            |
   Task Admission Authority  <--- isolated signer / provenance
            |
      OrchestratorLedger
   Task + Lease generation + Outbox
            |
     narrow Executor Adapter
            |
         OpenClaw

MCP Hub  ---- typed BrainEntry API ----> Master_Brain Backend
  |                                           |
  +---- explicit brain_observe call ----------+

Evidence Coordinator ---- read/evaluate ----> signed evidence / audit records
          |                                  (no self-signing, no Ledger writes)
          +---- request bounded checks from isolated authorities
```

This graph intentionally separates Brain memory from execution state. Correlation IDs may connect audit records, but they do not merge ownership or authorization domains.

## 5. Contract requirements

Each inter-system contract must be versioned and specify:

1. Contract name and semantic version.
2. Producer and sole authority for the data/state.
3. Consumer and allowed operations.
4. Authenticated principal/workload identity and issuer.
5. Tenant, project, task, session, and correlation scope where applicable.
6. Canonical request digest and replay/idempotency semantics.
7. Expiry, revocation, and generation-fencing behavior.
8. Stable success and failure codes.
9. Data classification, retention, and redaction rules.
10. Compatibility policy and migration sequence.
11. Contract tests at producer and consumer boundaries.
12. Evidence provenance: exact source ref, test command, run ID, and result.

No v1 contract is silently widened. Breaking changes require a new version and explicit compatibility tests. Correlation identifiers are not authorization claims.

## 6. Atomicity and failure semantics

Atomicity is local to the authority that owns a state transition:

- TenantDirectory commits membership/policy mutation, epoch advancement, and audit evidence in one SQLite transaction.
- OrchestratorLedger commits Task/Lease/receipt state transitions within its own Durable Object transaction.
- Backend commits BrainEntry and its receiver idempotency record within its own database transaction.
- MCP Hub local deduplication is not the Backend's system of record.
- Cross-service operations are **not** described as one ACID transaction.

For cross-service workflows, use durable intent, idempotency keys, explicit acknowledgement, retry/reconciliation, and compensating actions where appropriate. External side effects are at-least-once unless the provider's idempotency contract proves otherwise. Never claim exactly-once delivery from a local SQLite transaction.

Unknown outcomes remain `UNKNOWN`; they are not coerced into success or failure.

## 7. Integration waves and gates

### Wave 0 — evidence and boundary freeze

- Pin exact refs for each repository and runtime snapshot.
- Inventory PR dependencies and changed-file overlap against current bases.
- Preserve distinct system-of-record boundaries.
- Record all unsupported or unavailable observations as UNKNOWN.

**Exit:** current refs, owners, contracts, and evidence gaps are documented; no source/runtime mutation.

### Wave 1 — identity and ownership contract

- Decide the canonical principal issuer and immutable subject key.
- Decide whether Backend BrainEntry is single-tenant or multi-tenant.
- Define server-derived tenant/project context and database-enforced isolation if multi-tenant is selected.
- Decide whether Task admission is platform-global or tenant-scoped.
- Identify the independent signer custodian and scheduled-event provenance mechanism.

**Exit:** approved identity/ownership contract and negative cross-tenant / task-substitution tests.

### Wave 2 — Worker/Orchestrator authority closure

- Bind admission authorization to tenant, project, task ID, canonical payload digest, principal, policy version, expiry, and correlation ID.
- Prove genuine invocation provenance; public callers cannot mint Scheduler assertions.
- Keep Task/Lease/Outbox mutation inside OrchestratorLedger.
- Preserve TenantDirectory membership-version and policy-epoch freshness.
- Verify Candidate Index query plans, bounded backfill cursors, and dense/expired-lease workloads.

**Exit:** adversarial tests for forged origin, task substitution, replay, stale membership, Lease fencing, and query complexity pass on one exact SHA.

### Wave 3 — Brain Backend and MCP contract

- Define a versioned BrainEntry API contract and preserve legacy `/memory/*` separation.
- If multi-tenant is approved, enforce server-derived tenant ownership and database-level isolation.
- Verify receiver idempotency, conflicting idempotency-key reuse, and cross-tenant negative cases.
- Verify MCP client compatibility and explicit observation semantics.

**Exit:** producer/consumer contract tests pass on exact refs in their own repositories; no passive-observation claim.

### Wave 4 — OpenClaw executor boundary

- Define workload identity, task-bound capabilities, Lease generation, result digest, and acknowledgement.
- Reject stale executor generations and cross-tenant/task substitution.
- Keep Gateway credentials separate from Backend, Worker, and signing credentials.
- Prove retry and ambiguous external-delivery behavior.

**Exit:** executor contract and failure tests pass; no broad reverse proxy or shared credential.

### Wave 5 — staging parity and acceptance

- Build immutable release artifacts from exact reviewed commits.
- Reconcile live Worker scripts, namespace IDs, bindings, migrations, secrets-presence metadata, and compatibility dates using read-only inspection first.
- Staging changes require separate explicit authorization; this design does not authorize them.
- Run positive and negative smoke tests against the exact deployed version and record provenance.
- Rehearse rollback and backup/restore before any release decision.

**Exit:** exact source-to-deployment provenance, live resource parity, smoke evidence, and rollback evidence are all present.

### Wave 6 — production governance

Production is a separate decision and requires independent review, approved identity model, staging acceptance, backup/restore evidence, monitoring, rollback rehearsal, and explicit authorization. This design grants no Production permission.

## 8. Adversarial acceptance matrix

| Threat / contradiction | Required falsification test | Fail-closed outcome |
|---|---|---|
| Cross-tenant Brain read/write/replay | Tenant A attempts every operation against Tenant B identifiers using valid A identity | Deny; no cross-tenant data or side effect |
| Forged Scheduler provenance | Public HTTP/MCP caller attempts to mint or reuse admission proof | Reject; no Task mutation |
| Task substitution | Proof for Task A paired with Task B, tenant B, or changed canonical digest | Reject; proof remains unusable |
| Replay | Reuse a consumed assertion/receipt after expiry or from another operation | Reject; no duplicate transition |
| Revocation race | Revoke membership between authorization and execution start | Stale authorization rejected or operation remains explicitly pending |
| Stale executor | Old Lease generation submits result after reclaim | Reject without state mutation |
| Outbox wake-up loss | Commit event then drop/delay wake-up and restart consumer | Durable discovery/retry recovers without lost event |
| Ambiguous provider acknowledgement | Provider accepts, response is lost, retry occurs | Provider idempotency or explicit at-least-once classification |
| Ledger partition mismatch | Equivalent tenant/task maps to inconsistent Durable Object IDs | Deterministic canonical ID or fail closed |
| Memory split-brain | Legacy `/memory/*` write followed by BrainEntry read | No silent equivalence; migration state explicit |
| Observation omission | MCP client omits `brain_observe` | Report not-observed; never infer capture |

## 9. Evidence and decision labels

Every finding and gate uses exactly one decision label:

- **REJECTED:** evidence falsifies the claim or the proposal violates a hard boundary.
- **DISPUTED:** credible evidence conflicts or the source/runtime views disagree.
- **PROVISIONALLY SUPPORTED:** exact source and tests support the claim, but a required independent/runtime proof is absent.
- **UNKNOWN:** evidence is unavailable, incomplete, stale, or not bound to the exact candidate SHA.

A green CI run is valid only for its exact head SHA and workflow configuration. It does not prove a combined dependency stack, deployed runtime parity, external side-effect semantics, or Production readiness.

## 10. Scope and safety invariants

- Repositories remain separate; no bulk PR merge or history rewrite.
- All source changes are made on isolated branches and proposed through reviewable PRs.
- `main` is never force-updated, directly committed to, or merged by this program.
- No secrets or credential values are read, copied, logged, or placed in documentation.
- No Cloudflare Worker, binding, namespace, KV, Durable Object, route, secret, variable, or deployment is changed.
- No live database migration or tenant-data mutation is performed.
- No email is sent.
- No production activation is implied by source tests or dry-runs.
- Each independently testable deliverable is committed separately; failed gates stop dependent waves.
- Rollback for source changes means reverting the isolated branch/PR, not mutating live resources.

## 11. Open owner decisions

These decisions materially affect the contract and must be approved before implementing the corresponding subsystem:

1. **Brain tenancy — RESOLVED by owner on 2026-12-05:** Multi-Tenant Backend with server-derived tenant isolation and database enforcement. See ADR-001 below. Implementation and security proof remain NOT ESTABLISHED until Wave 3 acceptance tests pass.
2. **Task admission scope:** platform-global Scheduler authority, or tenant-scoped admission authority?
3. **Signer custody:** which isolated component/operator owns the private signing key, and how is key rotation/revocation governed?
4. **OpenClaw execution:** should OpenClaw be a first-class tenant-scoped executor, or a separately approved single-tenant local executor?
5. **Observation semantics:** which clients must invoke `brain_observe`, and what constitutes an auditable coverage guarantee?

No code path will silently decide these policy questions. Until decided, affected capabilities remain disabled or NOT ESTABLISHED.


## 12. ADR-001: Brain Backend tenancy model

- **Status:** ACCEPTED — owner decision recorded 2026-12-05
- **Decision:** Multi-Tenant Brain Backend
- **Decision scope:** Target architecture and implementation contract; this is not evidence that the current Backend already enforces tenant isolation.
- **Selected isolation profile:** Hybrid logical multi-tenancy with mandatory application/service-layer enforcement and database-enforced defense in depth where supported by the verified datastore.
- **Physical isolation:** Database-per-tenant is not required for the initial implementation. It remains a future isolation tier selected only after documented regulatory, contractual, threat-model, scale, and operational requirements justify it.

### Context and alternatives

The Backend is the canonical BrainEntry authority and must support independent organizational ownership boundaries. A single-tenant Backend would leave organization separation to an unspecified external layer and would not establish a safe contract for the multi-system integration. The selected Multi-Tenant model makes tenant ownership explicit at the data authority while preserving the separate ownership of TenantDirectory, OrchestratorLedger, MCP Hub, and OpenClaw.

### Normative contract

1. Every BrainEntry is owned by exactly one immutable tenant identifier. Tenant ownership is assigned by trusted server-side logic, not accepted as an authorization fact from caller-controlled request fields.
2. Authentication establishes an issuer and immutable subject. TenantDirectory remains the authority for membership and policy; the Backend must validate a trusted, verifiable authorization context or equivalent service-to-service assertion before tenant-scoped operations.
3. A request with absent, malformed, expired, revoked, or inconsistent identity/tenant context fails closed. No default tenant, caller-selected fallback, or cross-tenant administrative bypass is permitted.
4. Every read, create, update, delete, search, replay, export, and administrative data path is tenant-scoped. This includes secondary indexes, vector/semantic search, cache keys, background jobs, exports, and backup/restore procedures.
5. The Backend remains the sole owner of BrainEntry persistence and receiver-side idempotency. Idempotency records and uniqueness constraints must be scoped so that cross-tenant collisions or key reuse cannot disclose or mutate another tenant's data.
6. Database-level defense in depth must be selected only after the actual database engine and deployment topology are re-verified. Use native row-level security where the verified engine supports it and where connection/session context can be safely established; otherwise implement equivalent database constraints/views or an explicitly reviewed isolation mechanism. Application filtering alone is not accepted as the complete target security posture.
7. MCP Hub remains a typed client. It cannot set or override tenant ownership, hold broad database credentials, or become a second authorization authority.
8. TenantDirectory owns membership and policy. The Backend must not independently invent membership state or treat descriptive `user_id` / `project` metadata as authorization.
9. Cross-tenant access is denied by default. Any future support/administrative access requires a separately versioned, narrowly scoped, audited break-glass contract and is outside this ADR.
10. Legacy `/memory/*` and canonical `/api/brain/*` remain separate until a separately approved migration plan proves compatibility, ownership mapping, rollback, and reconciliation.

### Acceptance and falsification gates

- Positive tests prove a valid member can perform only the authorized operations for its own tenant and policy scope.
- Negative tests cover cross-tenant create/read/update/delete/search/export/replay, identifier substitution, forged tenant context, missing context, expired/revoked membership, stale policy version, and conflicting idempotency-key reuse.
- Isolation tests cover direct repository/data-access paths, API routes, background workers, cache/index/vector paths, and restore/import paths that exist in the actual implementation.
- Concurrency tests cover membership revocation and policy-epoch changes between authorization and commit; behavior must be deny or explicitly pending, never silently authorized using stale state.
- Mutation tests must demonstrate that removing tenant predicates, authorization checks, or database isolation causes the relevant tests to fail.
- Evidence must bind test output to the exact Backend commit SHA, schema version, and test command. Missing test configuration or unavailable external dependencies are UNKNOWN, not PASS.
- Acceptance requires zero cross-tenant disclosures or mutations in the defined test corpus. This is a bounded test claim, not a proof of complete security.

### Consequences and safeguards

- Multi-tenant ownership becomes a mandatory Backend contract, not an optional descriptive field.
- Initial implementation may use shared physical infrastructure, but logical isolation must be enforced at every data boundary with database defense in depth.
- Physical per-tenant databases remain an upgrade path, not an assumed requirement.
- This decision does not authorize schema migration, live tenant-data changes, Cloudflare changes, staging deployment, Production deployment, or PR merge.
- Until the implementation and hostile tests pass, current Backend tenant isolation remains **NOT ESTABLISHED** and any tenant-sensitive integration capability remains blocked.


## ADR-003 — Independent Platform Admission Signer (owner-approved)

The owner selected architecture B on 2026-12-05: a dedicated Platform Admission Signer Worker, separate from the existing Tenant Execution Start signer, with a dedicated Ed25519 key domain and durable issuance registry. This resolves signer custody architecture only; it does not establish that production grant issuance or trusted Scheduler provenance currently exists.

The trust sequence is: (1) authenticated Platform Scheduler assertion bound to a canonical request digest; (2) TenantDirectory signed policy receipt proving the current membership and operation-scoped policy decision; (3) independent Signer verification of both proofs, key status, expiry, replay, and exact scope; (4) short-lived Platform Task Admission Grant; (5) Ledger verification and one-time JTI consumption inside the same SQLite transaction as Task, Admission Receipt, Claim Candidate, and Outbox writes.

The Platform Admission key domain is independent of execution-start signing keys. No private key may be exposed to public Worker routes, MCP Hub, Backend, OpenClaw, repository content, CI logs, or ordinary application configuration. Scheduler provenance cannot be inferred from caller-supplied fields or from a helper's static policy alone. Service Binding is transport isolation, not by itself cryptographic proof of caller identity.

Routine rotation is ACTIVE → VERIFY_ONLY → REVOKED. Emergency compromise revocation must fail closed under an explicitly measured propagation bound; keyset version rollback must be rejected. Issuance must be idempotent for the same admission identity and reject conflicting payload reuse. Cross-Durable-Object ACID and exactly-once external side effects are not claimed.

The design requires hostile tests for forged Scheduler identity, forged/stale Directory receipts, tenant/project/task/resource digest substitution, expiry/future time, replay, concurrent issuance/consumption, signer outage, crash/retry, key rotation/revocation/rollback, and zero-partial-write Ledger rollback. Test-only keys prove verifier behavior only, not production key custody or issuer wiring.

**Status:** architecture approved; implementation/runtime NOT ESTABLISHED. No merge, deployment, live migration, Cloudflare resource change, or Production operation is authorized.

## Updated integration disposition

The integration remains a multi-repository program, not a physical repository merge. Backend owns BrainEntry; TenantDirectory owns membership and project policy; OrchestratorLedger owns Task/Lease/Outbox; MCP Hub is a typed client; OpenClaw is an executor; independent authorities own their respective signatures. Each repository remains an independent release unit.

Open decisions continue to block only their dependent work: OpenClaw executor tenancy/identity and observation coverage; semantic-search product behavior while the Backend route is HTTP 501; and runtime observation/activation criteria. These must not be guessed or silently implemented.


## Scheduler provenance — required isolation refinement

The Platform Admission Signer design requires a dedicated Scheduler Worker deployment with no public `fetch` handler, public route, or webhook-triggered entry path. It may be invoked only by a platform-controlled scheduled Workflow/Cron trigger and must reject invocations lacking platform-generated schedule metadata. Its Ed25519 private workload key is provisioned only to that Scheduler deployment; the independent Platform Admission Signer receives only the corresponding public key set. The public connector Worker must not possess the Scheduler private key or expose an assertion-minting path.

The Scheduler Assertion binds a canonical request digest, fixed operation, exact tenant/project/task/admission scope, issuer, audience, time window, key ID, and JTI. Service Binding is private transport, not caller authentication. Cloudflare Access context does not propagate through Service Bindings, so it is not an acceptable substitute for the signed assertion. The Signer verifies the assertion and TenantDirectory receipt independently.


## Proof verification implementation refinement

The Signer must load the Scheduler and TenantDirectory public-key sets from its own trusted key registry/configuration. Request-supplied public-key sets are never authoritative. Scheduler Assertion and Directory Receipt use separate Ed25519 key domains and are both bound to one canonical request digest. The final Grant carries that request digest plus SHA-256 digests of the two signed proofs; Ledger recomputes the request digest from its canonical Task and idempotency/input context before atomic consumption. The Directory receipt also binds `policyRuleResourceDigest`.

The current isolated source slice adds proof-verification primitives and test fixtures only. It does not yet establish a durable issuance/JTI replay registry, key lifecycle/revocation, production Signer Worker, production Scheduler or Directory issuance path, or runtime key custody.
