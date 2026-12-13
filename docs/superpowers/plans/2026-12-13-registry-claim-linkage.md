# Registry Claim Linkage Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Link Ledger execution-start claims to exactly one active, authoritative TenantDirectory Registry operation and make the Registry Outbox claim replay-safe across Durable Object eviction.

**Architecture:** TenantDirectory derives the scheduler namespace from its own persisted accepted operation and returns it only when the Task scope has exactly one valid active operation. Ledger uses explicit deployment environment, persists a separate immutable Registry claim intent and exact signed assertion before calling Directory, then verifies and records the Directory's claim event before continuing the existing Execution Start reservation flow.

**Tech Stack:** Cloudflare Durable Objects, SQLite migrations, JavaScript, Vitest/Cloudflare test runtime, existing HMAC worker assertions and TenantDirectory adapters.

**Spec:** `docs/superpowers/specs/2026-12-13-registry-claim-linkage-design.md`

## Global Constraints

- Modify only `feature/scheduler-directory-signer-linkage-20261213` in `Chat-gpt`.
- Do not merge, deploy, alter Main/Production, or read secrets.
- Environment must be explicit `staging|production`; never infer or default.
- Scheduler namespace must come from persisted Directory/Registry evidence, never caller input.
- Keep Registry claim intent separate from `orchestrator_execution_start_attempts`.
- Preserve exact assertion bytes/JTI on retry; never mint a replacement for a prepared intent.
- Expired Directory lease requires reconciliation; never auto-increment generation.
- Preserve all existing Task Admission and Execution Start contracts.

## Review Focus

- No matching operation: claim must stop before any Directory mutation.
- Multiple matching operations: ambiguity must fail closed, not choose newest.
- Cross-tenant/project/task or environment mismatch: reject before claim.
- Crash after Directory claim succeeds but before Ledger observes result: retry same request ID and exact assertion bytes.
- Expired lease or missing/tampered immutable claim event: reconciliation/operator hold; no automatic reclaim.

---

### Task 1: Task-scoped authoritative Directory discovery

**Files:**
- Modify: `cloud-engineering-connector/identity/tenant-directory.js`
- Modify: `cloud-engineering-connector/identity/tenant-directory-adapter.js`
- Test: `cloud-engineering-connector/cloudflare-test/tenant-directory-registry-operation.test.js`

**Interfaces:**
- Add `discoverUniqueActiveRegistryOperation({ tenantId, projectId, taskId, environment, operationType })`.
- It must query by the five supplied authoritative scope values, use `LIMIT 2`, and derive `schedulerNamespace` only from the matching persisted root.
- Return the same verified scope/receipt fields as existing discovery; return not-found for zero rows and ambiguous for two rows. Require outbox state `READY|LEASED` and valid immutable acceptance evidence.
- Add adapter method `registryAdmissionStore.discoverUniqueActiveOperation(input)`; validate the bound tenant exactly as other adapter methods do.

- [ ] Write tests for one match returning the persisted namespace without accepting a namespace input, zero matches, two matches, wrong tenant DO name, and terminal/invalid receipt.
- [ ] Run focused Directory test and record expected RED.
- [ ] Implement the method and adapter with no fallback or ordering-based winner.
- [ ] Run focused Directory test and record GREEN.

### Task 2: Durable Ledger Registry Claim Intent

**Files:**
- Modify: `cloud-engineering-connector/orchestrator-ledger.js`
- Test: new `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-registry-claim.test.js`
- Reuse: `cloud-engineering-connector/orchestrator-worker-identity.js` existing `createAgentWorkerAssertion` / `verifyWorkerAssertion`.

**Interfaces:**
- Add additive Ledger schema migration v30 and integrity checks for `orchestrator_registry_claim_attempts`.
- Persist immutable fields: stable `claim_intent_id`, tenant/project/task, environment, operation type, scheduler namespace, operation/outbox IDs, attempt number, Registry request digest, stable claim request ID, exact assertion token, assertion JTI, lease duration, request digest, and timestamps.
- One-way state transitions: `PREPARED -> CLAIMED | RECONCILIATION_REQUIRED | REJECTED`; immutable identity/assertion fields; no delete.
- Unique prepared intent per tenant/project/task/operation/outbox attempt; prevent multiple active claim intents for one execution-start generation.
- Assertion is minted once using the existing `createAgentWorkerAssertion` with operation `claimRegistryOperationOutbox`, principal `orchestrator-ledger`, role `agent`, exact scope, environment, claim request ID, request digest, and lease duration. Persist token and extracted JTI before the RPC.

- [ ] Write tests that prove a PREPARED intent survives eviction and that the stored token/JTI is byte-identical on reload.
- [ ] Run focused Ledger test and record expected RED.
- [ ] Implement migration, table guards, and narrow intent prepare/load/transition helpers.
- [ ] Run focused Ledger test and record GREEN.

### Task 3: Wire Registry claim into Ledger execution start

**Files:**
- Modify: `cloud-engineering-connector/orchestrator-ledger.js`
- Test: `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-registry-claim.test.js`
- Reuse: `cloud-engineering-connector/identity/tenant-directory-adapter.js`

**Interfaces:**
- At the existing `claimTask` boundary, after immutable Task/Admission/Lease preflight and before `reserveExecutionStart`, read `TENANT_DIRECTORY_ENVIRONMENT`; reject missing/unsupported values.
- Discover exactly one active `execution_start` Registry operation by tenant/project/task/environment. The returned `schedulerNamespace` and operation/outbox/attempt/digest are authoritative.
- Persist or reload the stable Registry claim intent before calling `claimOutbox`.
- Call Directory with exact original assertion, `claimRequestId`, request digest, environment, attempt, operation/outbox IDs, and bounded lease.
- Verify Directory result against intent including claim generation, JTI, lease expiry, principal, event ID and scope. On replay, independently read the immutable claim context/event and require exact equality.
- Continue to the existing Execution Start reservation only after Registry claim is confirmed. No matching Registry operation is an explicit fail-closed result, not an implicit legacy bypass.

- [ ] Add positive-path and no-operation fail-closed tests.
- [ ] Add crash-after-Directory-success test: evict Ledger before response persistence, retry, and prove Directory returns exact replay with unchanged generation/JTI.
- [ ] Add changed-JTI, cross-scope, expired-lease, duplicate-concurrent, missing-event and ambiguous-operation tests.
- [ ] Run focused tests and record RED before implementation.
- [ ] Implement only the minimum Ledger orchestration needed for these tests.
- [ ] Run focused tests and record GREEN.

### Task 4: Full regression and exact-head evidence

**Files:** No new production files.

- [ ] Run the complete Cloud Engineering Connector test suite.
- [ ] Run typecheck/build/lint/audit scripts defined by the package.
- [ ] Push/commit only to this PR branch and capture exact head SHA.
- [ ] Re-run PR CI, Full History Secret Scan, Gitar review, and SonarQube on that exact SHA.
- [ ] Inspect Sonar issue-level Reliability finding; fix it or leave it explicitly unresolved.
- [ ] Keep PR Draft/Open/Unmerged and do not deploy.

## Execution

Execute natively in this session, one task at a time, with a focused red-green cycle and a commit per coherent task. Stop on any test setup error, unexpected schema state, branch race, or evidence mismatch; do not weaken assertions to obtain green.
