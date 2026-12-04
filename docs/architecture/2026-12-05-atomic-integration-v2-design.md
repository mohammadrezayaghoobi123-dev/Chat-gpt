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

1. **Brain tenancy:** single-tenant Backend with one platform owner, or multi-tenant Backend with server-derived tenant isolation and database enforcement?
2. **Task admission scope:** platform-global Scheduler authority, or tenant-scoped admission authority?
3. **Signer custody:** which isolated component/operator owns the private signing key, and how is key rotation/revocation governed?
4. **OpenClaw execution:** should OpenClaw be a first-class tenant-scoped executor, or a separately approved single-tenant local executor?
5. **Observation semantics:** which clients must invoke `brain_observe`, and what constitutes an auditable coverage guarantee?

No code path will silently decide these policy questions. Until decided, affected capabilities remain disabled or NOT ESTABLISHED.
