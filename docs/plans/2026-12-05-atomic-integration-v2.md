# Atomic Integration v2 Implementation Plan

> **For agentic workers:** Execute task-by-task in the host's available inline workflow. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Establish a safe, evidence-backed integration program across Chat-gpt Worker/Orchestrator, Master_Brain Backend, Master-Brain-MCP-Hub, and OpenClaw without merging their repositories or activating unproven runtime authority.

**Architecture:** Keep each system's source of truth and credentials separate. Integrate through versioned contracts, server-derived identity, a narrowly scoped execution adapter, independent proof authority, and local atomic state transitions. Every cross-service workflow uses durable intent, idempotency, explicit acknowledgement, and reconciliation rather than an assumed distributed transaction.

**Tech Stack:** JavaScript ES modules, Cloudflare Workers and Durable Objects with SQLite, Node.js 22, Vitest with `cloudflare:test`, GitHub Actions, the Backend repository's existing API/database stack (must be re-inspected at its exact ref), MCP client contracts, and OpenClaw Gateway/runtime contracts.

**Spec:** `docs/architecture/2026-12-05-atomic-integration-v2-design.md`

## Global Constraints

- Chat-gpt baseline: `main` at `c17d5385a62d2d1ea3be7ff7577b52be7ffafb8b`.
- Work only on `integration/atomic-integration-v2-20261205` and subsequent isolated branches.
- Do not merge to `main`, force-update `main`, rebase shared branches, or delete historical branches.
- Keep Chat-gpt, Master_Brain Backend, Master-Brain-MCP-Hub, and OpenClaw as separate repositories and independent release units.
- Do not read, print, copy, or log secret/credential values.
- Do not change Cloudflare resources, bindings, secrets, variables, routes, namespaces, databases, or deployments.
- Do not run live migrations or mutate tenant data.
- No Staging or Production activation is authorized by this plan.
- Do not treat a successful workflow on an old SHA as evidence for a newer SHA.
- Do not treat separate green PR workflows as proof of the combined dependency stack.
- Preserve legacy `/memory/*` and canonical `/api/brain/*` semantics until a separately versioned migration is proven.
- Keep Task, Lease, and Outbox writes within OrchestratorLedger; keep membership and policy writes within TenantDirectory; keep BrainEntry persistence within the Backend.
- Unknown or unavailable evidence remains UNKNOWN, not PASS or FAIL.
- Every behavior change follows a recorded Red → Green → Refactor cycle; if Red was not observed, label the test as tests-after, not TDD.
- Every task stops if the exact base SHA changes unexpectedly or a required upstream contract is unresolved.

---

## OWNER DECISION — ADR-001 (2026-12-05)

**Decision: Multi-Tenant Brain Backend, using hybrid logical isolation with database-enforced defense in depth.** This owner-approved decision closes only the Backend tenancy choice. It does not claim that current code, schema, or runtime already satisfies the contract.

- Tenant ownership is immutable and server-derived from authenticated principal plus verified TenantDirectory membership/policy context.
- Every BrainEntry operation and secondary data path is tenant-scoped; missing, stale, revoked, malformed, or conflicting context fails closed.
- The Backend remains the sole BrainEntry authority; TenantDirectory remains the membership/policy authority; MCP Hub remains a typed client.
- Database-level isolation must match the actual verified datastore. Native RLS is conditional on engine support and safe session-context handling; do not assume PostgreSQL or invent an RLS implementation before inspection.
- Database-per-Tenant is not required initially; it remains a risk-driven future isolation tier.
- Required adversarial tests include cross-tenant CRUD/search/export/replay, forged or missing tenant context, stale/revoked membership, cache/index/vector isolation where present, idempotency conflicts, and authorization/commit races.
- **Implementation status: NOT ESTABLISHED.** The current baseline explicitly does not prove Backend tenant isolation. Wave 3 remains blocked until exact-source implementation, negative tests, mutation tests, and independent hostile review pass.
- No migration, live data change, Cloudflare change, deployment, merge, or Production operation is authorized by this decision.

## Task 0: Freeze and verify the integration baseline

**Files:**
- Read: `docs/architecture/2026-12-03-cross-repository-integration-boundary-audit.md`
- Read: `docs/audits/2026-12-02-cloudflare-runtime-binding-parity.md`
- Read: `docs/architecture/REFERENCE_ARCHITECTURE_MULTI_TENANT_V1.md`
- Read: `cloud-engineering-connector/package.json`
- Read: `.github/workflows/connector-ci.yml`
- Read: `.github/workflows/secret-history-scan.yml`
- Maintain: `docs/evidence/2026-12-05-atomic-integration-baseline.md` (created from exact refs in this execution; refresh before implementation candidates)

**Interfaces:**
- Input: exact Git refs, source file blob SHAs, workflow run IDs, PR head/base SHAs, and read-only runtime inventory.
- Output: a timestamped evidence manifest with source/runtime provenance and UNKNOWN fields.
- No secrets or secret values are inputs or outputs.

- [ ] **Step 1: Capture exact source refs**
  - Record the Chat-gpt main SHA and exact blobs for Worker, TenantDirectory, tenant context, Ledger, reconciliation verifier, Wrangler config, and the query-plan/outbox test suites.
  - Baseline refs observed in this execution: `Master_Brain` main `489d086d38f46165084c7b6c5bf918be83f9fa0a`; `Master-Brain-MCP-Hub` main `07c0a5c392a50fbd1b4adde93be033f406e76243`; `openclaw` main `2f5bb506ef61ab6e327df88133bfc68d95e0c90a`. The selected source/documentation blobs are pinned in the evidence snapshot. Refresh each ref before implementation because these values are not permanent.
  - OpenClaw's recursive tree response was truncated; this snapshot is a targeted documentation inspection, not a full source audit. Record inaccessible repositories or APIs as UNKNOWN; do not infer their current state from old audit documents.

- [ ] **Step 2: Inventory PR dependencies**
  - Page all open PRs in each accessible repository.
  - Record head/base refs and SHAs, draft status, changed paths, reviews, mergeability, workflow run IDs, and direct dependency edges.
  - Build overlap sets for files changed by more than one candidate.
  - Mark stale-base, closed-unmerged, missing-CI, and unknown-mergeability branches separately.

- [ ] **Step 3: Verify workflow evidence**
  - For each candidate head SHA, enumerate its workflow runs and jobs.
  - Require CI and Full History Secret Scan to reference the exact head SHA.
  - Do not accept dry-run as deployment evidence or separate green PRs as combined-stack evidence.

- [ ] **Step 4: Refresh runtime parity without mutation**
  - Read only Worker metadata, active version allocation, binding names/identifiers, and deployment metadata.
  - Do not request secret values.
  - Record source-to-version provenance and live namespace presence independently.
  - Expected: no deployment or configuration changes; every unavailable observation is UNKNOWN.

- [ ] **Step 5: Review baseline manifest**
  - Confirm the evidence manifest distinguishes source-supported, test-supported, runtime-observed, and unverified claims.
  - Stop if the main SHA moved during collection; restart from the new exact SHA rather than mixing snapshots.

## Task 1: Define canonical identity, ownership, and versioned contracts

**Files:**
- Create: `docs/contracts/atomic-integration-v2-contract-catalog.md`
- Create: `docs/contracts/atomic-integration-v2-identity-ownership.md`
- Read: current TenantDirectory and tenant-context implementations in Chat-gpt.
- Read: current BrainEntry API/client contracts in the exact Backend and MCP Hub refs.
- Read: current Gateway authentication/executor surface in the exact OpenClaw ref.

**Interfaces:**
- Principal: immutable `(issuer, subject)` or an explicitly approved non-OIDC principal tuple.
- Tenant context: server-derived `tenantId`, `principalId`, `membershipId`, `membershipVersion`.
- Project decision: tenant/project/action/resource digest, policy scope epoch, policy rule version, decision ID.
- Task admission: tenant/project/task ID, canonical task digest, principal/workload identity, policy version, expiry, revocation semantics, correlation ID.
- Lease: task ID, tenant/project scope, worker identity, monotonically increasing generation, expiry.
- Outbox receipt: event ID/type, idempotency key, task scope, Lease generation, payload digest, schema version.
- BrainEntry: API version, source identity, idempotency key, canonical request digest, tenant ownership policy.
- Executor result: task ID, Lease generation, result digest, operation-scoped acknowledgement.

- [ ] **Step 1: Resolve the five owner decisions**
  - Backend tenancy is resolved by ADR-001: Multi-Tenant with hybrid logical isolation and database defense in depth. Task admission scope is OWNER-SELECTED PLATFORM-GLOBAL Scheduler authority (2026-12-05). Signer custody is resolved by ADR-003: an independent Platform Admission Signer with a dedicated Ed25519 key domain, separate from the existing Tenant Execution Start signer. The signer must independently verify Scheduler provenance and a signed TenantDirectory policy receipt before issuing a short-lived operation-scoped grant. This does not authorize an ambient/broad Scheduler credential or caller-asserted Scheduler identity. OpenClaw executor tenancy and required observation coverage remain unresolved owner decisions and their dependent work stays blocked.
  - Until each decision is approved, mark its dependent subsystem BLOCKED/UNKNOWN and do not implement a guessed policy.

- [ ] **Step 2: Define one producer and one authority per state family**
  - BrainEntry persistence: Backend only.
  - Membership and project policy: TenantDirectory only.
  - Task, Lease, and Outbox state: OrchestratorLedger only.
  - MCP Hub: typed client/edge only.
  - OpenClaw: executor only; no authority to mint admission or reconciliation proof.
  - Evidence coordinator: gather/verify only; no self-signing and no direct Ledger mutation.

- [ ] **Step 3: Define contract schemas and error taxonomy**
  - Specify version, producer, consumer, principal, scope, canonical digest, replay rules, expiry, revocation, idempotency, success/error codes, redaction, and compatibility.
  - Define exact fail-closed behavior for missing tenant context, stale membership, revoked authorization, stale Lease generation, replay, invalid proof, and ambiguous external acknowledgement.
  - Do not widen v1 contracts silently.

- [ ] **Step 4: Contract review**
  - Run schema consistency checks and producer/consumer compatibility tests in each repository.
  - Expected: no field is interpreted as authorization merely because it is a descriptive metadata field.
  - Expected: all cross-repository IDs and error codes have one canonical definition or an explicit versioned mapping.

## ADR-002 — Platform-global Task Admission authority (owner selection, 2026-12-05)

**Decision:** The Scheduler authority is platform-global. It may coordinate admission across tenants, but it does not receive unrestricted data-plane access and it does not make tenant/project isolation optional.

**Security interpretation and mandatory invariants:**
- Platform-global describes the authority's control-plane scope, not an unrestricted bearer credential or a blanket authorization to read/write tenant data.
- Every admission proof is operation-scoped and binds the exact tenant, project, task ID, canonical task digest, operation/resource digest, issuer identity, key ID, policy decision/version, issue/expiry time, and correlation/idempotency context.
- The Scheduler's identity and provenance must be established by an independently verifiable trust boundary. Caller-supplied headers, body claims, MCP metadata, or OpenClaw self-identification cannot establish Scheduler authority.
- Signing keys are held by a separately isolated signer/authority. They must not be embedded in the public Worker, MCP surface, OpenClaw, repository, CI logs, or ordinary environment configuration. Signer custody, key rotation, revocation, recovery, and compromise response remain a required owner decision before implementation.
- The Ledger is the sole atomic consumer of admission proofs: validate scope, freshness, issuer/key status, policy binding, replay/idempotency identity, and consume the proof in the same transaction that creates the Task/Lease/Outbox state. Failure at any check must leave no partial state.
- Platform-global Scheduler authority does not bypass TenantDirectory membership/policy checks, tenant ownership, per-tenant quotas, project boundaries, revocation fences, or audit evidence.
- A proof authorizes only the bound operation and payload digest. It cannot be reused for another tenant, project, task, operation, resource, task body, or Lease generation.
- No cross-service ACID or exactly-once external side-effect guarantee is implied. External execution remains fenced and reconciled through operation-scoped idempotency and durable receipts.
- Required hostile tests: forged Scheduler origin; compromised/unknown issuer; revoked/rotated key; cross-tenant/project/task substitution; operation/resource digest substitution; policy epoch/version drift; expired/future-dated proof; replay and conflicting idempotency key; concurrent duplicate admission; crash between validation and commit; revocation racing task start; stale Lease generation; signer outage and recovery.
- Acceptance requires positive and negative tests at exact candidate SHAs, independent hostile review, and explicit proof that invalid/replayed proofs cause zero Ledger mutation.

**Status:** Authority scope selected by owner. Signer custody, executor tenancy, observation coverage, implementation, and runtime behavior remain UNKNOWN/BLOCKED until independently resolved and tested. This ADR does not authorize merge, migration, deployment, Cloudflare changes, or Production activity.

## Hostile implementation finding — Task Admission issuer gap (2026-12-05)

**Disposition: BLOCKED / NOT IMPLEMENTED as an end-to-end issuance path.**

The current candidate evidence must not be interpreted as proof that the selected Platform-global Task Admission authority exists in executable form:

- PR #557 head `b32a6f4a0385a75dc323265b1957dd6fb82b4559` adds `admission-signer/worker.js`, but its exposed operations are tenant execution-key provisioning and signing of TenantDirectory-bound execution-start permits. The signer endpoints are `/internal/v1/tenant-keys` and `/internal/v1/sign`; the signing request requires a TenantDirectory assertion and is bound to tenant/project/task/start-reservation/request digest.
- The PR #557 `identity/tenant-directory.js` uses that signer for execution-start permits. Its inspected source imports `createTenantDirectorySignerAssertion`; it does not import or call `createTaskAdmissionGrant`.
- The PR #557 `cloudflare-test/orchestrator-ledger-admission.test.js` creates an Ed25519 keypair inside test fixtures and calls `createTaskAdmissionGrant` directly. This proves verifier behavior in tests, not a production grant-issuance authority.
- The Ledger consumes `ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS` and verifies grants whose issuer claim is `tenant-directory`. No production issuer call path for those Task Admission grants was established in the inspected source.
- Therefore, the separate Admission Signer currently evidenced by PR #557 is an execution-start permit signer, not yet the Platform-global Task Admission grant issuer selected by ADR-002. Do not conflate these capabilities or infer that the production grant minting path is complete.
- PR #557 exact-head CI and Full History Secret Scan are green, but there are no submitted reviews or inline review threads. PR #557 and #426 remain diverged (265 ahead / 76 behind) with extensive overlapping files; neither is selected or integrated.

### Required target trust flow before implementation

1. TenantDirectory remains the policy authority and produces an independently verifiable, short-lived, operation-scoped authorization decision/receipt after checking membership and policy epochs.
2. The Platform-global Scheduler is the control-plane coordinator. It authenticates as a fixed workload identity and binds the canonical task, tenant/project scope, action/resource, idempotency and input digests, policy decision, and execution context.
3. A dedicated Platform Admission Signer, isolated from the public Worker and OpenClaw, verifies both the Scheduler workload provenance and the TenantDirectory authorization receipt before issuing the short-lived Platform-global Task Admission grant. The private admission-signing key is held only by this signer; consumers receive a versioned public-key set with explicit key status and rotation/revocation metadata.
4. OrchestratorLedger verifies the exact grant and consumes its JTI/replay identity in the same SQLite transaction as Task, Admission Receipt, Claim Candidate, and Outbox writes. Invalid, stale, substituted, revoked, or replayed grants cause zero partial mutation.
5. The existing tenant execution-start signer remains a distinct capability unless a separately reviewed design proves safe key and protocol separation. Task Admission and execution-start signing must not share implicit authorization semantics.

### Additional hostile acceptance tests

- Scheduler workload identity is forged, expired, revoked, or from an unauthorized service.
- Valid TenantDirectory receipt is replayed, expired, policy-epoch stale, or substituted across tenant/project/task/action/resource.
- Valid Scheduler assertion is paired with an invalid or mismatched Directory receipt.
- Signer receives direct public/MCP/OpenClaw invocation or an unsupported signing operation.
- Active/verify-only/revoked key states and key rotation overlap are tested; revoked keys cannot mint or verify new grants outside the documented historical-verification policy.
- Duplicate JTI, idempotency conflict, concurrent issuance, signer outage, retry, and signer recovery have deterministic outcomes.
- The grant is bound to the exact canonical Task digest and cannot be reused after task mutation.
- No private signing key is exposed in Worker, TenantDirectory, MCP Hub, OpenClaw, logs, artifacts, or repository files.

**Owner decision still required:** approve this split-authority custody model (TenantDirectory policy receipt + Platform-global Scheduler identity + isolated Platform Admission Signer) before implementation. This is the narrowest design that preserves the selected global Scheduler control-plane authority without allowing a global credential to bypass tenant policy.

## Task 2: Close Chat-gpt Task Admission provenance and proof binding

**Files:**
- Inspect/modify as required: `cloud-engineering-connector/orchestrator-worker-identity.js`
- Inspect/modify as required: `cloud-engineering-connector/orchestrator-owner-assertion.js`
- Inspect/modify as required: `cloud-engineering-connector/orchestrator-ledger.js`
- Inspect/modify as required: `cloud-engineering-connector/worker.js`
- Test: `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-*.test.js`
- Test: `cloud-engineering-connector/test/worker.test.js`

**Interfaces:**
- Admission verifier consumes a proof issued only by the approved isolated signer.
- The proof binds exact tenant, project, task ID, canonical task digest, operation, issuer, key ID, issued/expiry time, policy decision/version, and correlation ID.
- Ledger remains the only component that atomically creates Task/Lease/Outbox state.
- Public HTTP/MCP request handlers cannot access a Scheduler private key or create an assertion from caller-supplied claims.

- [ ] **Step 1: Add forged-origin and task-substitution tests**
  - Attempt to call the public Worker/MCP surface with caller-supplied scheduler identity, operation, tenant, project, task ID, digest, or timestamps.
  - Pair a valid test proof for Task A with Task B, another tenant/project, a changed canonical digest, and a different operation.
  - Expected: every unauthorized or substituted request is rejected before Ledger mutation.

- [ ] **Step 2: Verify RED**
  - Run the focused Node and Durable Object tests using the repository's existing test scripts.
  - Expected: each new test fails because the targeted authority boundary is missing; setup/import errors do not count as RED.

- [ ] **Step 3: Implement the minimum isolated authority boundary**
  - Do not add a signer private key to Worker environment or Wrangler configuration.
  - Introduce only the approved verifier/issuer interface after signer custody and provenance are decided.
  - Bind the proof to the canonical task digest and the full operation scope.
  - Consume proof/replay identity atomically with Task creation in Ledger.
  - Keep all public request paths unable to self-issue admission proof.

- [ ] **Step 4: Verify GREEN and regressions**
  - Re-run the exact focused command.
  - Run existing Task Admission, assertion replay, TenantDirectory freshness, Ledger concurrency, and Outbox receipt tests.
  - Expected: invalid origin, payload substitution, cross-tenant substitution, replay, and expired proof all fail closed; valid proof is consumed once.

## Task 3: Prove Orchestrator boundedness, fencing, and recovery

**Files:**
- Inspect/modify: `cloud-engineering-connector/orchestrator-ledger.js`
- Test: `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-query-plan.test.js`
- Test: `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-lease-concurrency-recovery.test.js`
- Test: `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-reconciliation-evidence.test.js`
- Test: `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-outbox-atomic-receipt.test.js`

**Interfaces:**
- Candidate selection is scoped by tenant, project, state, executor, and deterministic cursor/order.
- Backfill/reconciliation batches have explicit maximum row count and resumable cursor.
- Lease mutations require the current generation and cannot be performed by a stale owner.
- Outbox receipt binds event identity and Lease generation; external delivery semantics remain explicit.

- [ ] **Step 1: Add adversarial workload tests**
  - Dense eligible/ineligible candidate sets; many active leases; many expired leases; mixed tenant/project; equal timestamps; cursor boundary; restart between batches.
  - Assert the intended index is selected and no temporary sort/full scan is used for bounded hot-path queries where the plan contract requires it.
  - Assert examined-row/batch bounds using deterministic instrumentation or fixture counters; do not infer bounded work from `LIMIT 1`.
  - Race at least two claimants for the same task and multiple tasks in one scope.
  - Reclaim a Lease, then attempt renew/release/transition/result with the old generation.
  - Drop or delay Outbox wake-up and simulate provider acceptance with lost acknowledgement.

- [ ] **Step 2: Verify RED**
  - Run the focused Vitest Durable Object test files.
  - Expected: new assertions expose any unbounded query, stale-generation acceptance, duplicate local settlement, or unrecoverable wake-up loss.

- [ ] **Step 3: Implement only proven defects**
  - Preserve existing index and cursor contracts when already correct.
  - Add or change indexes only when EXPLAIN QUERY PLAN and workload tests demonstrate the need.
  - Keep state changes and evidence in the same Durable Object transaction.
  - Do not claim exactly-once external delivery without provider-side idempotency evidence.

- [ ] **Step 4: Verify GREEN**
  - Re-run the focused tests and all affected Ledger Durable Object suites.
  - Expected: query-plan assertions, deterministic batch bounds, concurrency, generation fencing, reconciliation, and recovery all pass.

## Task 4: Establish Backend BrainEntry tenant boundary and MCP compatibility

**Repository boundaries:**
- Backend: `Master_Brain` repository; exact current ref and paths must be discovered in Task 0.
- MCP Hub: `Master-Brain-MCP-Hub` repository; exact current ref and paths must be discovered in Task 0.
- Chat-gpt remains a consumer of versioned contracts; it does not own Backend persistence.

**Interfaces:**
- BrainEntry v1 retains its existing semantics.
- Any tenant-aware BrainEntry contract is explicitly versioned and derives tenant ownership from trusted server identity.
- Receiver idempotency binds the key to a canonical request digest and rejects conflicting key reuse.
- MCP Hub invokes explicit observation and exposes a truthful not-observed state when the call/hook is absent.

- [ ] **Step 1: Add Backend cross-tenant tests**
  - Tenant A attempts create/read/update/delete/replay against Tenant B record identifiers.
  - Reuse an idempotency key with identical and conflicting canonical request digests.
  - Expected: cross-tenant requests deny; identical retry returns the original response; conflicting reuse rejects without mutation.

- [ ] **Step 2: Verify RED**
  - Run the Backend's actual test command from its current package manifest.
  - Expected: new tenant-isolation assertions fail only where the current contract is absent.

- [ ] **Step 3: Implement the owner-approved ADR-001 Multi-Tenant contract**
  - Single-tenant is not an available implementation alternative under the accepted ADR-001. Do not downgrade the approved target without a new explicit owner decision and superseding ADR.
  - Derive tenant from authenticated principal plus verified TenantDirectory membership/policy context; enforce tenant ownership in every query/mutation and every secondary data path; add database-level isolation or equivalent constraints only after verifying the actual datastore and connection model.
  - Preserve legacy `/memory/*` and canonical `/api/brain/*` separation until a separate migration is approved.

- [ ] **Step 4: Verify MCP consumer compatibility**
  - Test supported BrainEntry versions, idempotency conflict behavior, explicit `brain_observe`, omitted observation, and safe error mapping.
  - Expected: Hub remains a client and does not create a second canonical memory store.

## Cross-repository candidate status refresh — 2026-12-05

This fresh read supersedes older PR status snapshots elsewhere in this plan. A green candidate workflow is not an integration/release approval.

| Repository | Candidate | Exact head | Base / dependency | Exact-head CI observation | Disposition |
|---|---:|---|---|---|---|
| Chat-gpt | #557 | `b32a6f4a0385a75dc323265b1957dd6fb82b4559` | `main@c17d5385...` | Connector CI #47102891169 SUCCESS; secret scan #47102891035 SUCCESS | DISPUTED; no submitted review; conflicts with #426 |
| Chat-gpt | #426 | `7763485ade7818ce747e7438d7a9d685a043da55` | `main@919b19ca...` (stale vs current main) | prior exact-head CI exists; branch diverged from #557 | BLOCKED; 265/76 divergence, 11 shared implementation paths |
| Chat-gpt | #575 | `5525cd44979b67fc42a3a74575f8a8181c4cd954` | base SHA `6be14d4210c0d4fc18a0b987b4ce4b259c813008` | not revalidated in this refresh | UNKNOWN pending exact-head workflow check |
| Chat-gpt | #578 | `241be44d34dd8cb503e35a680ab0983f60719500` | base SHA `a9e952a7e5d35bec822798dba658c65487f68ff3` | no exact-head CI established in prior check | BLOCKED; stale/misaligned dependency and no exact-head CI |
| Backend | #2 | `fa99a5e662d8c6d903296af4ee670beb4131df6a` | `main@489d086d...` | Runtime CI and Quality Gate SUCCESS; Root CI and org-policy PR runs #47393252570/#47393252340 FAIL-CLOSED | OPEN/DRAFT; release gates intentionally fail closed; no task/lease/tenant isolation established |
| Backend | #19 | `5befeb7d08cc9c268e8025b8ff49d2c649268453` | stacked on #2 head `fa99a5e...` | Runtime CI #47403681842 SUCCESS; CI #47403690974 SUCCESS; org-policy #47403690912 SUCCESS; Quality Gate #47403691013 SUCCESS | OPEN/DRAFT; does not remove #2 dependency or prove tenancy/task lifecycle |
| MCP Hub | #54 | `7ec71e1538de83d657a9ef645892ec45c33a55f2` | `main@07c0a5c...` | Backend integration #47404370507/#47404379794 SUCCESS; Hub CI #47404379765 SUCCESS | OPEN/DRAFT; proves BrainClient integration against pinned Backend #19 only |
| MCP Hub | #55 | `82d6c64aeccdf892e1d52b852bfdacf22c027f75` | `main@07c0a5c...` | Hub CI #47398170971 and integration #47398171036 SUCCESS | OPEN/DRAFT; semantic search mismatch remains DISPUTED; Backend returns HTTP 501 |
| OpenClaw | #4 | `6a27c358fd6ccffdaa274b0760eb99085835b588` | `main@2f5bb506...` | no exact-head workflow run or combined status returned | BLOCKED / UNKNOWN; 13,052 changed files, 633,507 additions, 246,178 deletions; upstream sync not accepted |
| OpenClaw | #5 | `7043062c4542f13678d69e2a11ebf3d9bc5343a7` | stacked on #4 head `6a27c358...` | no exact-head workflow run or combined status returned | BLOCKED / UNKNOWN; test-only change cannot be accepted before its base sync is verified |

### Cross-repository conclusions

- Backend PR #19 depends on Backend PR #2. Hub #54 tests the #19 candidate SHA; it does not make the Backend dependency independently releasable.
- Hub #55's successful CI does not implement semantic retrieval. The capability remains unsupported at Backend HTTP 501; silent fallback is not permitted.
- OpenClaw #4/#5 have no exact-head CI evidence in this refresh. Do not treat upstream release identity or a mergeable PR flag as fork verification.
- Chat-gpt PR #557 is the stronger of the two conflicting Task Admission candidates for its current isolated signer/execution-start stack, but it does not establish a production Platform-global Task Admission grant issuer. It remains unselected pending a reconciled canonical design and independent review.
- No cross-repository SHA set is currently accepted as one release candidate. Overall integration: INCOMPLETE / NOT RELEASE-READY.

## Corrected implementation baseline — exact source inspection, 2026-12-05

This section corrects an over-broad reading in the earlier Task Admission gap note. PR #557 already contains substantial, tested source-level atomicity; the work below must extend and integrate it, not reimplement it.

### Existing source capabilities confirmed at PR #557 head `b32a6f4a0385a75dc323265b1957dd6fb82b4559`

1. **Task Admission verifier and Ledger-local atomic create are implemented.**
   - `orchestrator-admission.js` exports `createTaskAdmissionGrant` (line 408) and `verifyTaskAdmissionGrant` (line 483), using Ed25519 and a strict canonical claim set. The signing helper requires a private-key set and active key ID.
   - `orchestrator-ledger.js` `createTask()` (line 1429) rejects missing grants, verifies the grant against `ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS`, validates the Scheduler worker assertion, rechecks expiry against the effective Ledger clock inside the synchronous transaction, and atomically persists Task, immutable Admission Receipt, Claim Candidate, Outbox event, and assertion consumption.
   - The Cloudflare test `orchestrator-ledger-admission.test.js` exercises missing grant, claim substitution, replay, idempotency, and atomic persistence. Its fixture directly calls `createTaskAdmissionGrant` with test-generated private keys; that is test evidence, not production issuer evidence.

2. **Execution-start is already a two-DO durable protocol, not a single transaction.**
   - `orchestrator-ledger.js` implements durable PREPARED execution-start intent, stale-snapshot fencing, and final Ledger-local atomic consumption of permit/worker assertion with Lease and Start Receipt.
   - `identity/tenant-directory.js` has immutable tenant-bound execution signing-key records, provisioning guards, execution-start reservations, and post-signer-RPC key-state revalidation.
   - `admission-signer/worker.js` provisions encrypted tenant execution-key envelopes and signs Start Permits after verifying TenantDirectory assertions.
   - This is a saga/two-phase protocol across independent Durable Objects. It must not be described as cross-DO ACID or exactly-once external execution.

3. **The remaining Task Admission gap is narrower and specific: production grant issuance and trusted Scheduler provenance.**
   - The inspected production Worker and `orchestrator-core.js` do not expose a production Scheduler path that calls `createTaskAdmissionGrant` or invokes an isolated issuer.
   - The only located grant-mint call is the Cloudflare test fixture. The Ledger's verifier is present; the production minting authority/invocation chain is not established by these inspected files.
   - `createScheduledWorkerAssertion` in `orchestrator-worker-identity.js` is a local HMAC minting helper constrained by a static subject/role/operation policy. It does not, by itself, prove that the caller originated from Cloudflare's trusted ScheduledController event path.
   - Therefore the unresolved work is not “implement Task Admission from scratch”; it is to add and test a production issuer path with independent Scheduler workload provenance, TenantDirectory policy evidence, isolated private-key custody, and versioned public-key lifecycle.

### Required implementation contracts — no implicit distributed transaction

**A. Task admission issuance**
- Input is a canonical, bounded Task envelope plus authenticated principal, idempotency key and input digest.
- Scheduler identity must come from an independently verified workload identity, never request JSON, MCP metadata, user-controlled headers or self-asserted Worker ID.
- TenantDirectory returns a short-lived, signed policy decision bound to tenant/project/principal/action/resource/task digest, membership ID/version, policy epoch/rule/decision ID, idempotency digest, input hash and expiry.
- An isolated Platform Admission Signer validates both the Scheduler assertion and TenantDirectory decision before signing the Ledger grant. The private key never enters the public Worker, OpenClaw, MCP, repository or CI.
- Ledger remains the sole atomic consumer: verify signature, key state, scope, time and JTI; then consume JTI and write Task, Admission Receipt, Claim Candidate and Outbox in one SQLite transaction. Invalid input must produce zero writes.

**B. Cross-DO execution-start**
- Preserve the existing durable intent and reservation protocol.
- Make the linearization points explicit: Directory transaction commits authorization reservation; Ledger transaction commits Lease + Start Receipt + permit/assertion consumption.
- On uncertain acknowledgement, retry the same stable operation/reservation identity; never mint a second logical claim.
- Add deterministic crash-window tests at every RPC/transaction boundary. A Directory reservation without a Ledger Lease is recoverable state, not permission to execute.
- Do not claim cross-DO atomicity. Use durable state machine, idempotent commands, fencing generations, and reconciliation.

**C. Key lifecycle**
- Distinguish Platform Task Admission keys from tenant Execution Start keys. No shared key, issuer, audience or authorization semantics by accident.
- Add authenticated create/rotate/activate/verify-only/revoke operations, monotonic key versions, overlapping verification windows, idempotent recovery and explicit compromise handling.
- Key-state transition and grant issuance must serialize so a revoked/retired key cannot issue after revocation linearizes.
- Public key sets expose key ID, algorithm, purpose, status and validity metadata; never private material.

### Required hostile acceptance matrix

| Boundary | Required adversarial case | Required invariant |
|---|---|---|
| Scheduler identity | forged subject, replayed assertion, wrong service, expired identity | no policy decision, no grant, no Ledger writes |
| Directory decision | stale membership/policy epoch, cross-tenant/project substitution, altered resource digest | signer refuses issuance |
| Signer | public/MCP/OpenClaw invocation, wrong assertion audience, key compromise/revocation race | no unauthorized signature; private key remains isolated |
| Grant | changed Task digest, JTI replay, wrong issuer/audience/key purpose, expiry/future issue time | zero partial Ledger mutation |
| Ledger | concurrent duplicate, idempotency conflict, injected SQL failure at each write | exactly one receipt/candidate/outbox set or zero |
| Cross-DO claim | signer outage, Directory commit + lost response, Ledger abort, DO eviction/restart | same durable intent/reservation recovers; no second generation/side effect |
| Revocation | revoke-first and reserve-first orderings, key revoked during signer RPC | linearizable result; no post-revocation permit |
| Executor | unassigned executor, stale lease, permit replay across task/generation | no lease or execution authorization |
| Recovery | retry storms, clock rollback, stale snapshot, partial outbox delivery | monotonic fencing and deterministic idempotent recovery |

### Integration completion definition

A repository set is not integrated merely because each PR is green. The release candidate must pin immutable SHAs for Backend, Hub, Orchestrator and OpenClaw and prove:
- producer/consumer schema compatibility and version negotiation;
- authenticated identity propagation without trusting caller-supplied tenant/user IDs;
- tenant isolation at both application and database boundaries;
- Task Admission grant issuance and consumption;
- execution-start reservation, Lease fencing, revocation and recovery;
- Outbox delivery as at-least-once with idempotent consumer receipts (never exactly-once external side effects);
- OpenClaw executor scope, lease ownership and result/evidence submission;
- end-to-end negative tests and independent review on the exact candidate SHA.

**Current disposition:** Ledger Task Admission verification and Ledger-local atomic Task creation are provisionally supported by source/tests on #557 head. The existing execution-start saga is substantially implemented and tested on #557 head, with remaining lifecycle/observability/recovery gates tracked separately. Production Task Admission issuer and trusted Scheduler provenance remain NOT ESTABLISHED. No code, main branch, live resource, migration or deployment was changed by this correction.

## Task 5: Define and verify the OpenClaw executor adapter

**Repository boundary:**
- OpenClaw repository/runtime is separate; exact current ref and paths must be discovered in Task 0.

**Interfaces:**
- Input: authenticated short-lived executor capability bound to tenant, project, task ID, operation, and Lease generation.
- Output: bounded result envelope with canonical digest and idempotent acknowledgement.
- OpenClaw receives no Backend bearer token, Ledger signing key, TRA private key, or broad Cloudflare credential.

- [ ] **Step 1: Add executor contract tests**
  - Missing/invalid identity, wrong tenant/project/task, expired capability, stale Lease generation, replayed result, oversized result, and ambiguous acknowledgement.
  - Expected: reject unauthorized/stale operations without state mutation; repeated valid acknowledgement is idempotent.

- [ ] **Step 2: Verify RED and implement**
  - Use the OpenClaw repository's current test harness after exact ref discovery.
  - Implement only the narrow adapter; do not create a generic cloud reverse proxy.

- [ ] **Step 3: Verify retry and external effect semantics**
  - Simulate provider accepted/request acknowledgement lost/retry.
  - Expected: provider idempotency is used where available; otherwise behavior is documented as at-least-once with reconciliation.

## Task 6: Staging parity and release evidence (authorization required separately)

**Files:**
- Read: `cloud-engineering-connector/wrangler.toml`
- Read: `.github/workflows/connector-staging-release.yml`
- Read: `.github/workflows/connector-ci.yml`
- Read: runtime inventory and deployment metadata through read-only Cloudflare access.

**Interfaces:**
- Release manifest binds repository, commit SHA, build artifact digest, Worker version ID, compatibility date, binding/namespace IDs, migration marker, and smoke-test run IDs.
- Smoke results are bound to the exact deployed Worker version.
- Rollback manifest identifies the exact previous known-good version and compatible schema state.

- [ ] **Step 1: Complete read-only parity comparison**
  - Compare source configuration to live binding names/IDs and actual namespace inventory.
  - Verify secret presence/permission metadata only; never read values.
  - Expected: mismatch remains a release blocker.

- [ ] **Step 2: Prepare staging acceptance plan**
  - Define bounded health, authentication-denial, tenant-isolation, Ledger, and rollback probes.
  - Use synthetic tenants and non-production data only.
  - No deploy or migration is performed by this task.

- [ ] **Step 3: Obtain separate staging authorization**
  - Do not proceed to deployment without explicit approval for the exact artifact, environment, migrations, and rollback target.

- [ ] **Step 4: Verify deployed provenance**
  - After separately authorized staging deployment, bind the exact version ID to source SHA and artifact digest.
  - Run smoke tests against that version and record complete output.
  - Expected: source-to-version provenance and smoke evidence are independently reproducible.

## Task 7: Integrated adversarial verification and PR gate

**Files:**
- Review all changed files in each participating repository.
- Read: `.github/workflows/connector-ci.yml`, `.github/workflows/secret-history-scan.yml`, and each participating repository's current workflows.

**Interfaces:**
- Verification manifest maps each claim to repository, exact commit SHA, changed paths, test command, workflow run ID, conclusion, and reviewer disposition.
- A combined integration candidate is an explicit set of exact repository SHAs; it is not a moving branch name.

- [ ] **Step 1: Build the integration candidate manifest**
  - Pin one exact SHA per repository and one exact contract version per boundary.
  - Record dependencies and file overlap; reject candidates with unresolved parent PRs or stale-base assumptions.

- [ ] **Step 2: Run producer and consumer tests**
  - Run every repository's focused suite and cross-repository contract tests against the pinned versions.
  - Expected: all required tests pass on the exact candidate set.

- [ ] **Step 3: Run security and governance checks**
  - Run Full History Secret Scan on each repository candidate.
  - Verify branch protection/rulesets and required checks through authorized read-only endpoints.
  - Expected: no secret values are exposed and missing governance evidence is reported, not assumed.

- [ ] **Step 4: Hostile review**
  - Review counter-hypotheses, replay, race, stale state, schema drift, missing evidence, and rollback failure.
  - Classify each claim as REJECTED, DISPUTED, PROVISIONALLY SUPPORTED, or UNKNOWN.

- [ ] **Step 5: Create reviewable PRs**
  - Create one focused PR per independently testable repository deliverable.
  - Keep PRs Draft until required evidence and independent review are complete.
  - Do not merge to main or deploy.

## Required verification commands in Chat-gpt

Run from `cloud-engineering-connector/` after dependencies are installed:

- `npm ci --ignore-scripts --no-audit --no-fund`
- `npm run test:node`
- `npm run test:do`
- `npm test`
- `npm audit --audit-level=moderate`
- `npm run check`

The `check` script includes JavaScript syntax checks and Wrangler dry-runs for Production and Staging configurations. A successful dry-run is configuration/build evidence only; it is not a deployment or live binding proof.

Run Full History Secret Scan using the repository workflow on the exact candidate commit. Do not copy secret-bearing diagnostics into reports.

## Self-review checklist

- [ ] All four repository boundaries have one owner and one authority per state family.
- [ ] No physical repository merge or shared credential is proposed.
- [ ] Backend tenant mode follows accepted ADR-001 (Multi-Tenant); its implementation remains unproven until Wave 3 acceptance.
- [ ] Task admission scope, signer custody, OpenClaw tenancy, and observation coverage remain explicit owner decisions.
- [ ] Task Admission proof binds the full task scope and canonical digest.
- [ ] TenantDirectory freshness and OrchestratorLedger generation fencing remain independent and complementary.
- [ ] Candidate query boundedness is measured; `LIMIT 1` is not accepted as a scan bound.
- [ ] Outbox semantics do not claim cross-service ACID or exactly-once external effects.
- [ ] Staging and Production remain separately authorized.
- [ ] CI evidence is pinned to exact SHAs and combined candidates.
- [ ] No placeholder, unverified path, or implied success is present.

## Unresolved owner decisions

1. Backend BrainEntry tenancy: RESOLVED — Multi-Tenant under ADR-001; implementation remains NOT ESTABLISHED until Wave 3 evidence passes.
2. Task admission authority: RESOLVED — platform-global Scheduler authority. The implementation must still enforce per-operation tenant/project/task/resource scope and independent proof provenance.
3. Independent signer custody and rotation/revocation owner?
4. OpenClaw executor tenancy: tenant-scoped or separately approved local executor?
5. Required `brain_observe` coverage and how omission is surfaced?

Implementation tasks depending on these decisions remain blocked until the owner records the selected contract.


## Cross-repository integration execution contract — mandatory

This section makes integration a deliverable, not a documentation-only objective. It does not authorize writes to the Backend, MCP Hub, or OpenClaw repositories; each repository needs its own isolated branch and explicit execution scope before source changes there.

### Canonical integration units

| Unit | Producer / authority | Consumer | Required acceptance evidence | Current disposition |
|---|---|---|---|---|
| Identity and tenant policy | Chat-gpt TenantDirectory | Worker, Backend authorization adapter, executor adapter | issuer/subject binding; tenant/project scoping; membership version and policy epoch freshness; forged/stale/revoked-context denial | BLOCKED on admission and signer decisions; Backend implementation NOT ESTABLISHED |
| BrainEntry v1 | Master_Brain Backend | MCP Hub and approved clients | versioned schema; server-derived tenant ownership; CRUD/search/export isolation; receiver idempotency and conflicting-key rejection | BLOCKED pending Backend implementation and tests |
| MCP observation | MCP Hub | Backend BrainEntry API | explicit `brain_observe`; truthful not-observed outcome; retry and dedup semantics | PARTIAL; passive observation is not supported |
| Task Admission | Chat-gpt isolated admission authority + Ledger | authorized scheduler/executor | origin provenance; full task digest/scope binding; replay protection; atomic consumption; exact-SHA adversarial tests | DISPUTED: PR #557 and #426 overlap; owner decisions required |
| Task / Lease / Outbox | Chat-gpt OrchestratorLedger | executor adapter and reconciliation | single state authority; generation fencing; bounded candidate scans; durable receipt/retry; no distributed-ACID or exactly-once overclaim | PROVISIONALLY SUPPORTED in source/tests; fresh full-suite run required |
| OpenClaw execution | OpenClaw Gateway behind narrow adapter | Chat-gpt Ledger | workload identity; short-lived task capability; Lease-generation fencing; bounded result; idempotent acknowledgement | UNKNOWN; upstream sync and executor contract not accepted |
| Revocation | TenantDirectory + Ledger enforcement | admission and executor paths | revoke-vs-start race tests; crash recovery; authenticated finalization; exact-head CI | BLOCKED: current PR dependency/base mismatch |
| Evidence and reconciliation | independent verifier/coordinator | audit/release decision | evidence provenance, independent authority, contradiction/falsification tests, no self-asserted truth | PARTIAL; no complete cross-system proof |
| Release manifest | one exact SHA per repository | integration/release gate | contract versions, artifact digests, test run IDs, dependency graph, rollback target | NOT CREATED |

### Mandatory integration order

1. Freeze exact current refs and changed-file/dependency topology for all four repositories.
2. Resolve owner decisions that determine authority boundaries before changing admission, signer, or executor code.
3. Reconcile overlapping Task Admission candidates into one behaviorally specified implementation; do not cherry-pick or merge competing implementations by branch chronology.
4. Implement and prove Backend Multi-Tenant BrainEntry under ADR-001 in its own isolated repository branch; keep migrations and live data changes separately gated.
5. Align MCP Hub's advertised capabilities with actual Backend behavior. Semantic search must remain explicitly unavailable/fail-fast until implemented and tested; no silent keyword fallback.
6. Establish the OpenClaw executor adapter as a separate narrow integration unit; validate upstream synchronization independently.
7. Close revocation fencing and crash-recovery gaps before enabling task execution.
8. Assemble an immutable candidate manifest containing exact repository SHAs and contract versions; run producer, consumer, negative-security, and cross-repository tests against that exact set.
9. Conduct hostile review of counter-evidence, race/replay, tenant substitution, stale state, ambiguous acknowledgement, partial failure, and rollback.
10. Keep each repository's deliverable in its own PR. A cross-repository release candidate is accepted only when every required dependency is pinned and independently verified.

### Integration completion criteria

Integration is not complete merely because files exist, PRs are mergeable, or individual CI workflows are green. Completion requires all of the following:

- Every contract has one named state authority and a versioned producer/consumer schema.
- Every dependency edge references an exact immutable commit SHA; no moving branch names are accepted as release evidence.
- All changed-file overlaps and stacked-PR dependencies are resolved or explicitly excluded.
- Positive and negative tests pass for each producer and consumer at the exact candidate SHAs.
- Tenant isolation, admission provenance, signer custody, revocation races, Lease fencing, observation omission, and idempotency conflicts have adversarial coverage.
- No capability is advertised when the receiving system returns unsupported/unavailable.
- Evidence is classified as REJECTED, DISPUTED, PROVISIONALLY SUPPORTED, or UNKNOWN; unknown is never promoted to pass.
- A rollback plan exists for each independently deployed component; cross-service side effects have reconciliation semantics.
- Independent review is recorded; self-review and CI alone are not labeled independent.
- Staging and Production remain separate authorization gates.

### Current stop conditions

- Do not select Task Admission implementation until the owner decides its scope and signer custody.
- Do not enable OpenClaw execution until executor tenancy and capability semantics are approved.
- Do not claim Backend isolation until ADR-001 negative tests and database enforcement are proven on exact refs.
- Do not claim semantic retrieval while Backend returns HTTP 501.
- Do not integrate revocation from a stale or untested dependency head.
- Do not merge, deploy, migrate, or change live resources under this plan.


## ADR-003 — Independent Platform Admission Signer (owner approval, 2026-12-05)

**Decision:** Use a dedicated Platform Admission Signer Worker, separate from the existing Tenant Execution Start signer. It owns a distinct Ed25519 key domain and a durable issuance registry. The existing execution-start signer and its keys/protocol remain separate and unchanged.

**Trust chain:** authenticated Platform Scheduler assertion → TenantDirectory signed operation-scoped policy receipt → independent Platform Admission Signer verification of both proofs → short-lived Platform Task Admission Grant → OrchestratorLedger verification and one-time atomic consumption.

**Mandatory invariants:**
- Scheduler provenance must be independently verifiable; caller-supplied headers, request body, MCP metadata, and OpenClaw identity claims are not Scheduler proof.
- TenantDirectory remains the sole membership/project-policy authority and signs a receipt bound to principal, tenant, project, membership/version, policy epoch/rule/decision, action, resource digest, task digest, issue/expiry time, audience, issuer, key ID, and JTI.
- The Platform Admission Signer verifies Scheduler assertion and Directory receipt, checks exact canonical request binding, key status, expiry, replay, and idempotent issuance before signing.
- Platform Admission keys are never placed in the public Worker, MCP Hub, Backend, OpenClaw, repository, CI logs, or ordinary application configuration. Secret values must never be fetched or printed during this work.
- The Ledger is the sole Grant consumer. Grant verification and JTI consumption occur in the same Ledger-local SQLite transaction as Task, Admission Receipt, Claim Candidate, and Outbox writes.
- No cross-Durable-Object ACID or exactly-once external side-effect guarantee is claimed. Durable intent, idempotency, acknowledgement, and reconciliation are required.
- Routine rotation uses ACTIVE → VERIFY_ONLY → REVOKED; emergency compromise revocation must fail closed under a measured maximum revocation propagation bound. Keyset rollback must be rejected using a monotonic version/fence.
- Issuance recovery must make repeated requests with the same admission identity deterministic and must reject conflicting payload reuse.

**Acceptance evidence:** exact-head red/green tests for forged Scheduler identity, forged/stale Directory receipt, scope/digest substitution, expiry/future time, replay, concurrent issuance, signer outage, crash/retry at each issuance state, key rotation/revocation/rollback, concurrent Ledger consumption, and complete SQLite rollback. Tests must exercise real production seams; fixtures may use test-only keys but must not be described as production issuance evidence.

**Disposition:** owner-approved architecture; implementation and runtime status remain NOT ESTABLISHED until source, exact-SHA CI, hostile review, and separate runtime evidence are complete. No merge, live migration, Cloudflare change, deployment, or Production operation is authorized.

## Cross-repository integration work packages and release gates

### Wave A — Authority and contract closure
- [ ] Freeze exact source refs and blob SHAs for all four repositories; enumerate all open PRs, changed paths, reviews, dependency edges, exact-head workflow runs, and overlapping files.
- [ ] Reconcile PR #557 and PR #426 behavior against ADR-002/ADR-003. Do not select either branch wholesale; port only individually accepted behavior onto an isolated branch from the verified base.
- [ ] Define canonical schemas and stable error codes for Principal, Tenant Context, Policy Receipt, Scheduler Assertion, Task Admission Grant, Task, Lease, Outbox Receipt, BrainEntry, MCP tool results, and OpenClaw executor acknowledgements.
- [ ] Preserve the selected owner decisions: Backend multi-tenancy hybrid isolation; Platform-global Scheduler control-plane authority; independent Platform Admission Signer. Keep unresolved executor tenancy, semantic-search product behavior, and observation coverage blocked until their decisions are explicit.

### Wave B — Platform Task Admission implementation
- [ ] Add independent Signer Worker, key registry, issuance registry, and internal authenticated invocation contract on an isolated Chat-gpt branch.
- [ ] Add signed TenantDirectory Policy Receipt issuance at the policy authority boundary without changing existing execution-start signing keys or semantics.
- [ ] Add trusted Scheduler provenance and bind assertion to canonical request digest; prove the origin mechanism rather than treating a static helper policy as proof.
- [ ] Preserve and extend Ledger-local atomic consumption. Verify all zero-partial-write invariants under replay, concurrency, injected SQL failure, and clock/key/policy changes.
- [ ] Keep live namespace/binding/key provisioning, migrations, and deployment out of scope.

### Wave C — Backend tenant isolation
- [ ] Inspect the actual Backend runtime entry point, datastore engine, schema, auth middleware, and all BrainEntry/legacy-memory/query/export/delete paths at exact candidate refs.
- [ ] Derive tenant ownership only from authenticated server-side identity plus verified TenantDirectory context; descriptive user/project metadata and shared API tokens are insufficient.
- [ ] Implement hybrid logical isolation with datastore-enforced defense in depth only where the actual engine supports it safely; do not assume PostgreSQL/RLS from stale docs.
- [ ] Add negative tests for cross-tenant CRUD, search, export, delete, idempotency replay, cache/index/vector paths, stale/revoked membership, and authorization/commit races.
- [ ] Keep legacy /memory/* and canonical /api/brain/* data families separate unless a separately approved, versioned migration and rollback proof exists.

### Wave D — MCP Hub contract integrity
- [ ] Verify every Hub tool and BrainClient method against the exact Backend contract and error taxonomy.
- [ ] Keep the Hub a typed edge/client, not a second memory authority; verify auth redaction, idempotency, dedup durability, and explicit observation behavior.
- [ ] Semantic search remains NOT ESTABLISHED while Backend returns HTTP 501; do not silently fall back or advertise successful semantic retrieval. Implement only after an explicit product decision selects capability narrowing, real semantic implementation, or explicit unsupported behavior.
- [ ] Test the exact Hub SHA against the exact Backend SHA in an immutable integration checkout.

### Wave E — OpenClaw executor boundary and update safety
- [ ] Inspect upstream synchronization ancestry, fork-only changes, package/runtime version, update admission/preflight/recovery protocols, plugin boundaries, and local gateway integration at exact refs.
- [ ] Preserve OpenClaw as an executor, not a Task Admission or reconciliation authority. No broad Backend/Ledger credentials are allowed in OpenClaw.
- [ ] Define task-bound executor capability, Lease-generation fencing, bounded result digest, and idempotent acknowledgement only after executor tenancy and identity semantics receive explicit owner approval.
- [ ] Test update interruption, rollback, schema compatibility, process restart, and local configuration preservation without touching the user's installed gateway.

### Wave F — Cross-repository proof and release candidate
- [ ] Pin immutable candidate SHAs for Backend, Hub, Chat-gpt, and OpenClaw; build a dependency DAG and verify each consumer against the exact producer SHA.
- [ ] Run contract, security, integration, recovery, performance/cost, and secret-history checks on exact candidate SHAs.
- [ ] Record source-supported, test-supported, runtime-observed, and unknown claims separately. CI green is not runtime acceptance or independent review.
- [ ] Produce a hostile-review report with finding IDs, severity, exploit preconditions, counter-evidence, remediation commit, regression test, and residual risk.
- [ ] Final disposition is GO only when all mandatory gates are evidenced; otherwise remain NO-GO with exact blockers. No merge/deploy/live operation is implied.


## Cross-repository source audit findings — 2026-12-05

The exact-ref audit is recorded in `docs/evidence/2026-12-05-cross-repository-source-contract-audit.md`. It establishes the following implementation blockers from source, not assumptions:

- **BRAIN-TENANT-01:** Backend PR #19 still authenticates a shared `API_TOKEN`; inspected BrainEntry create/recent/search/stats/delete routes do not show server-derived tenant identity or tenant-scoped predicates. The actual database schema/RLS/session setup remains unverified, so database-enforced isolation is UNKNOWN rather than presumed absent or present. No migration/backfill is authorized.
- **HUB-SEMANTIC-01:** MCP Hub exposes semantic/keyword/hybrid search, while Backend explicitly returns HTTP 501 for semantic mode. Product behavior remains owner-unresolved; no silent fallback is permitted.
- **OPENCLAW-UPSTREAM-01:** OpenClaw PR #4 is a large upstream sync (13,052 changed files; file-list API only returned a 3,000-path sample) and PR #4/#5 have no exact-head workflow runs. PR #4 package metadata reports 2026.12.1, state schema 41, agent schema 43, and Node `>=24.16.0 <25 || >=26.1.0`. Keep both candidates blocked until exact CI and update/migration compatibility are proven.
- Backend PR #2 exact-head Root CI and org-policy runs fail on Production Checklist enforcement; Backend PR #19 exact-head CI/org-policy/Quality Gate runs succeeded but remain stacked on #2. The dependency is not cleared by the #19 green checks.
- MCP Hub PR #54 exact-head Hub CI and pinned Backend integration succeeded; this is contract evidence only, not tenant isolation or semantic-search evidence.

The cross-repository program remains NO-GO until each dependency is repaired and verified on immutable producer/consumer SHAs. The unresolved semantic-search and OpenClaw executor-tenancy decisions remain hard gates for their dependent implementation only.


## Implementation evidence — Platform Admission Signer and Ledger trust enforcement

- Follow-up Draft PR: [#596](https://github.com/mohammadrezayaghoobi123-dev/Chat-gpt/pull/596)
- Exact head: `7b0b138f9df879787a3848d57b0feedd67fa335e`; base is the unmerged Task Admission candidate branch `fix/ledger-task-admission-atomic-v15-20261203` at `b32a6f4a0385a75dc323265b1957dd6fb82b4559`.
- Test-first red evidence includes `47496784520` (Grant construction accepted missing Scheduler/Directory proofs) and subsequent signer/registry/ledger anti-rollback red cycles recorded in the PR history.
- Exact-head Cloud Engineering Connector CI run `47502730743`: SUCCESS. Node tests: 237 passed; existing Cloudflare Vitest suite: 267 passed across 31 files; isolated SQLite Durable Object suite: 7 passed. JavaScript syntax checks and Wrangler dry-runs for the isolated Signer and existing Worker configurations passed.
- Exact-head Full History Secret Scan run `47502730752`: IN PROGRESS at the last inspection; not yet accepted as a pass.
- Source changes: isolated `platform-admission-signer/worker.js`, separate Wrangler configuration with `workers_dev = false` and no public route, SQLite Durable Object issuance registry, atomic idempotency/JTI/admission indexes, bounded replay retention and alarm pruning, monotonic keyset versions plus fingerprints, bounded `verify_only` grace, and revoked-key rejection. Request-supplied keysets are not trusted.
- Grant claims now bind `signerKeysetVersion`. Ledger validates key status and version, rejects revoked/expired verify-only keys and newer-than-trusted grants, persists anti-rollback state in schema v21, and records the signer version in the immutable Admission Receipt. Task, Receipt, Claim Candidate, Outbox, assertion consumption, and keyset-state update remain in the Ledger transaction.
- Remaining blockers: production Scheduler Assertion issuance, production TenantDirectory Receipt issuance, private Service Binding from Scheduler to Signer, coordinated runtime key provisioning/status distribution to Ledger, cross-repository Backend/MCP/OpenClaw contracts, independent hostile review, and runtime evidence.
- PR #596 remains Draft and stacked on unmerged PR #557. No merge, live migration, Cloudflare binding/secret change, deployment, or Production operation occurred. This is not a mainline integration or release candidate.
