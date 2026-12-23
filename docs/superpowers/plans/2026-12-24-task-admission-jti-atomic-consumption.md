# Task Admission JTI Atomic Consumption Implementation Plan

> **For agentic workers:** Execute task-by-task in the isolated branch. Every behavior change follows a recorded RED → GREEN cycle.

**Goal:** Bind verified Task Admission evidence into the Runtime-signed capability and atomically consume its JTI with the Task, immutable receipt, and audit-chain event in OrchestratorLedger.

**Architecture:** Keep the existing Orchestrator capability token version v4, which is already the deployed source-level format, and extend its strict claim shape only for `createTask` with a bounded `admissionEvidence` object. The private Runtime derives this object only from a verified Admission grant and the successful current TenantDirectory decision. Ledger verifies the signed object, independently recomputes Task and idempotency digests, and commits the Admission receipt, Task, and hash-chained audit event in one `transactionSync`; exact same-grant retries return the original Task without duplicating writes.

**Tech Stack:** Cloudflare Workers / Durable Objects, JavaScript ES modules, Durable Object SQLite, Vitest, GitHub Actions.

## Global Constraints

- Work only on branch `feat/admission-jti-atomic-ledger-v4-20261224`, based on Chat-gpt PR #781 candidate head `3595c820a6969ccc5f30251548821309724883b7`.
- Do not merge, deploy, publish, provision secrets/keys, change live Cloudflare resources, or alter Main/Production.
- Preserve the existing Runtime caller assertion and Orchestrator capability trust boundaries; Admission JTI and Orchestrator assertion JTI are distinct replay domains.
- Do not persist the raw Admission bearer token or private key.
- Existing Tasks without a receipt remain legacy/unverified; never fabricate historical Admission evidence.
- The TenantDirectory recheck and Ledger commit remain separate Durable Object operations; do not claim cross-DO atomicity or strict immediate revocation.
- Preserve all existing non-`createTask` v4 claim shapes and behavior.
- Schema migration must be additive, atomic, rerunnable, and must not rewrite existing Task or audit history.
- No receipt retention/pruning is introduced.
- Every production behavior change must have a test observed failing first; no weakening or deleting assertions to obtain green.

## Task 1: Signed Admission evidence at the Runtime boundary

**Files:**
- Modify: `cloud-engineering-connector/orchestrator-runtime/worker.js`
- Modify: `cloud-engineering-connector/orchestrator-worker-identity.js`
- Modify: `cloud-engineering-connector/cloudflare-test/orchestrator-runtime-worker.test.js`
- Add: focused worker-identity contract tests if no existing test covers exact createTask claim shape.

**Interfaces:**
- Consumes: `verifyTaskAdmissionGrant`, `decodeTaskAdmissionGrantClaims`, `taskAdmissionGrantDigest`, TenantDirectory `authorizeProjectAction`.
- Produces: createTask-only signed `admissionEvidence` claims; verifier returns the validated evidence object.
- The evidence includes issuer/key ID/JTI/admission ID/grant SHA-256, principal and tenant/project/Task scope, Task/idempotency/input digests, membership/policy snapshot, current recheck decision ID/time, and grant issue/expiry times.

- [ ] **Step 1: Add focused failing tests.** Assert a successful Runtime createTask call sends no raw grant or principal to Ledger, but its signed capability contains the exact verified Admission evidence; assert createTask capabilities without evidence and with altered evidence are rejected; assert non-createTask v4 capabilities retain their existing shape.
- [ ] **Step 2: Verify RED.** Run `npm run test:do -- cloudflare-test/orchestrator-runtime-worker.test.js` and the focused worker-identity test. Expected: new evidence assertions fail because Runtime currently strips the grant without replacing it and signer/verifier do not bind Admission evidence.
- [ ] **Step 3: Implement minimum behavior.** Validate an exact bounded evidence schema only for createTask; derive values from verified grant claims, exact token digest, and the successful TenantDirectory recheck. Include it in the v4 signed createTask claim shape; reject missing/extra/malformed evidence. Preserve other operations unchanged.
- [ ] **Step 4: Verify GREEN.** Re-run the same focused commands. Expected: all new evidence-boundary tests pass and old non-createTask assertion tests remain green.
- [ ] **Step 5: Run affected integration check.** Run `npm run test:do -- cloudflare-test/orchestrator-runtime-worker.test.js`.
- [ ] **Step 6: Commit.** `feat(orchestrator): bind verified Admission evidence to createTask capability`.

## Task 2: Atomic Ledger receipt, Task, and audit event

**Files:**
- Modify: `cloud-engineering-connector/orchestrator-ledger.js`
- Add: `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-admission-receipt.test.js`
- Modify: `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-test-helpers.js` only if a shared test helper is required.

**Interfaces:**
- Consumes: verified v4 createTask assertion with `admissionEvidence`; existing `transactionSync`, `consumeWorkerAssertion`, `sha256Canonical`, Task/idempotency normalization.
- Produces: schema v15 append-only `orchestrator_task_admission_receipts`; exact replay result; one `TASK_ADMISSION_ACCEPTED` audit-chain event for each newly admitted Task.
- Unique replay key: `(issuer, admission_jti)`; one receipt per Task. Store canonical evidence and its SHA-256, never the raw token.

- [ ] **Step 1: Add focused failing Durable Object tests.** Cover first create (one Task/receipt/audit event), same JTI exact retry with a fresh Orchestrator assertion JTI, altered binding rejection, a different JTI against an existing Task, and receipt/Task integrity mismatch.
- [ ] **Step 2: Verify RED.** Run `npm run test:do -- cloudflare-test/orchestrator-ledger-admission-receipt.test.js`. Expected: current Ledger rejects the new evidence-bearing capability or creates no Admission receipt/audit evidence.
- [ ] **Step 3: Implement minimum behavior.** Add idempotent schema v15 migration and update `ping()` schema/table readiness. Add immutable UPDATE/DELETE guards. In `createTask`, verify Task and idempotency digests against signed evidence; enforce grant expiry against the monotonic Ledger time; consume Orchestrator assertion JTI and Admission JTI in the same transaction. Exact same-grant retry requires exact evidence and matching Task; mismatches fail closed. Insert Task, receipt, and hash-chained audit event in one transaction. Retry audit-head contention outside the synchronous transaction with a bounded retry count. Any SQL error rolls back all writes.
- [ ] **Step 4: Verify GREEN.** Re-run the focused Durable Object tests. Expected: receipt/Task/audit state is consistent and exact retries create no duplicates.
- [ ] **Step 5: Run affected integration checks.** Run `npm run test:do -- cloudflare-test/orchestrator-ledger-admission-receipt.test.js cloudflare-test/orchestrator-ledger-idempotency-scope.test.js cloudflare-test/orchestrator-ledger-audit-chain-scope.test.js`.
- [ ] **Step 6: Commit.** `feat(ledger): atomically consume Task Admission grants`.

## Task 3: Adversarial rollback, concurrency, migration, and full verification

**Files:**
- Modify: `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-admission-receipt.test.js`
- Modify: `cloud-engineering-connector/cloudflare-test/orchestrator-runtime-worker.test.js` if an integration edge case is missing.

**Interfaces:**
- Consumes: Task 1 signed evidence contract and Task 2 schema/transaction behavior.
- Produces: durable acceptance evidence for race, rollback, replay, legacy classification, isolation, and integrity boundaries.

- [ ] **Step 1: Add failing adversarial tests.** Test two concurrent requests with the same Admission JTI; injected SQL failures after Task insert, after receipt insert, and during audit append; retry after committed transaction/lost response; expired-at-transaction grant; tenant/project and digest substitution; legacy Task without receipt; issuer-scoped JTI collision; immutable receipt UPDATE/DELETE rejection.
- [ ] **Step 2: Verify RED.** Run the focused Durable Object test. Expected: current implementation lacks one-time Admission JTI semantics and transactionally linked receipt/audit state.
- [ ] **Step 3: Implement only required fixes.** Correct any race, rollback, uniqueness, scope, or evidence-integrity defects exposed by the tests. Do not add retention, cross-DO coordination, public ingress wiring, or unrelated features.
- [ ] **Step 4: Verify GREEN.** Re-run the focused adversarial suite and inspect persisted SQL rows after each injected failure.
- [ ] **Step 5: Full verification.** Run `npm test`, `npm run check`, and the repository's configured secret/dependency/quality CI. Expected: all tests, syntax checks, dry-run checks, security scans and applicable PR gates succeed; no live deployment smoke is claimed.
- [ ] **Step 6: Commit.** `test(ledger): prove Admission replay and atomic rollback`.

## Review Focus

- Same Admission JTI with a fresh caller/Orchestrator assertion JTI.
- A different Admission JTI presented for an already-created Task.
- A receipt without its Task, or a Task without a receipt after the new code path.
- Failure after each persisted write and audit-head contention.
- Expiry at Ledger transaction time, not merely Runtime verification time.
- Strict claim-shape validation for createTask without breaking other v4 operations.
- Legacy Tasks must remain unverified and must not be retroactively blessed.
- Cross-Durable-Object revocation race remains an explicit non-claim.

## Completion and safety gate

The branch is implementation-complete only after all three tasks pass fresh CI at the exact final head and the diff confirms no changes outside the isolated branch. Keep the resulting PR Draft/Open/Unmerged. Do not deploy or merge. Report the exact commit SHA, CI run IDs, test counts, migration version, and any remaining unknowns.
