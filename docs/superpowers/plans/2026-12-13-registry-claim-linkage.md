# Registry Claim Linkage Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Bind accepted TenantRegistry operations to Task Admission and make the Registry Outbox claim replay-safe across Durable Object eviction.

**Architecture:** TenantDirectory derives the scheduler namespace from its persisted accepted operation. During Task Admission, Scheduler asks Ledger to create/replay a durable Registry claim intent before the Directory Signer reserves the Registry admission. The resulting canonical linkage digest is then bound through Directory authorization, Platform Admission Grant, Ledger Admission Receipt, and the admitted Outbox event. This is separate from the later Execution Start claim.

**Tech Stack:** Cloudflare Durable Objects, SQLite migrations, JavaScript, Vitest/Cloudflare test runtime, existing HMAC worker assertions and TenantDirectory adapters.

**Spec:** `docs/superpowers/specs/2026-12-13-registry-claim-linkage-design.md`

## Global Constraints

- Modify only `feature/scheduler-directory-signer-linkage-20261213` in `Chat-gpt`.
- Do not merge, deploy, alter Main/Production, or read secrets.
- Environment must be explicit `staging|production`; never infer or default.
- Scheduler namespace must come from persisted Directory/Registry evidence, never caller input.
- Keep Registry claim intent separate from `orchestrator_execution_start_attempts`.
- Claim intent is created before Task Admission Grant finalization; never wire it into `claimTask`.
- Preserve exact assertion bytes/JTI on retry; never mint a replacement for a prepared intent.
- Expired Directory lease requires reconciliation; never auto-increment generation.
- No Registry operation means ordinary Task Admission continues; ambiguous or invalid matching evidence is a hard non-success.

## Review Focus

- No accepted operation: return explicit `registryRequired=false` and preserve ordinary Task Admission.
- Multiple operations for one Task: ambiguity must fail closed, not choose newest.
- Cross-tenant/project/task or environment mismatch: reject before claim.
- Crash after Directory claim succeeds but before Ledger observes result: retry same request ID and exact assertion bytes.
- Expired lease or missing/tampered immutable claim event: reconciliation/operator hold; no automatic reclaim.
- Registry digest substitution between Directory Signer, Platform Admission Signer, and Ledger: reject before Task persistence.

---

### Task 1: Task-scoped authoritative Directory discovery — complete

**Files:**
- Modify: `cloud-engineering-connector/identity/tenant-directory.js`
- Modify: `cloud-engineering-connector/identity/tenant-directory-adapter.js`
- Test: `cloud-engineering-connector/cloudflare-test/tenant-directory-registry-operation.test.js`

**Interface:**
- `discoverUniqueActiveRegistryOperation({ tenantId, projectId, taskId, environment, operationType })`
- Adapter: `registryAdmissionStore.discoverUniqueActiveOperation(input)`

**Evidence:**
- Test-only commit first failed because the RPC method did not exist.
- Implemented namespace-free `LIMIT 2` discovery, persisted receipt verification, `READY|LEASED` allowlist, and adapter tenant boundary.
- Cloud Engineering Connector CI run `49133442689` passed on SHA `919b2e90ca57e690abe75e0ebea2deb62ed703c1`.
- Full History Secret Scan run `49133442709` was still running when this plan was revised.
- Gitar approved the change; Sonar duplication and Reliability gates remain unresolved.

### Task 2: Durable Ledger Registry Claim Intent for Task Admission

**Files:**
- Modify: `cloud-engineering-connector/orchestrator-ledger.js`
- Modify: `cloud-engineering-connector/orchestrator-worker-identity.js`
- Test: `cloud-engineering-connector/cloudflare-test/tenant-directory-registry-operation.test.js`

**Interfaces:**
- Add `prepareRegistryClaimForAdmission({ tenantId, projectId, taskId, schedulerAssertion })` on Ledger.
- Scheduler assertion must be agent-scoped to `orchestrator-scheduler`, operation `prepareRegistryClaimForAdmission`, and exact tenant/project/task.
- Ledger reads explicit `TENANT_DIRECTORY_ENVIRONMENT`, then calls the Directory adapter's task-scoped discovery.
- No match returns `{ registryRequired: false }`; invalid/ambiguous evidence returns typed non-success.
- A unique match creates or reloads one durable claim intent and calls Directory with the persisted exact assertion.

**Schema:**
- Add additive Ledger schema migration v30 and integrity checks for `orchestrator_registry_claim_attempts`.
- No foreign key to `orchestrator_tasks`: this intent is prepared before Task creation.
- Persist immutable tenant/project/task/environment/operation type/namespace/operation/outbox/attempt/request digest, stable claim request ID, exact assertion token/JTI, lease duration, request digest, and timestamps.
- One-way states: `PREPARED -> CLAIMED | RECONCILIATION_REQUIRED | REJECTED`; immutable identity/assertion fields; no delete.
- Unique prepared intent per tenant/project/task/operation/outbox attempt.
- Use existing `createAgentWorkerAssertion` / `verifyWorkerAssertion` with operation `claimRegistryOperationOutbox`; persist token/JTI before RPC.

- [ ] Add dedicated no-operation, ambiguous-operation, cross-scope, changed-JTI, expired-lease, concurrent-duplicate, and missing-event tests.
- [x] Observe RED on the focused Ledger test: after the fixture correction, the test reached the missing Ledger method/table.
- [x] Implement additive schema v30, table/trigger/index integrity checks, and the durable prepare/load/transition path.
- [x] Add crash-after-Directory-success eviction test proving the exact same persisted assertion/JTI is replayed.
- [x] Run the full Cloud Engineering Connector suite and observe GREEN on the current implementation.
- [x] Verify exact-head Gitleaks, Gitar, and SonarQube Quality Gate evidence (see current-head record below).

**Task 2 implementation record (2026-12-13):**
- Ledger schema v30: `orchestrator_registry_claim_attempts`, independent of Task FK, immutable intent identity/assertion, one-way terminal transition guard, no-delete trigger, required index and readiness integrity checks.
- `prepareRegistryClaimForAdmission` validates the Scheduler agent assertion, requires explicit `TENANT_DIRECTORY_ENVIRONMENT`, discovers the unique accepted operation, persists the exact claim assertion/JTI before RPC, reuses it on retry, verifies Directory claim response and immutable reservation context, and holds on ambiguous/contradictory/expired evidence.
- A known Directory rejection transitions the intent to `RECONCILIATION_REQUIRED`; a transport exception after possible Directory commit leaves it `PREPARED` for exact replay.
- The post-implementation Sonar finding in the Directory Signer was removed by replacing locale-dependent JWK key sorting with an exact own-key-set check; no canonical JSON ordering was changed.

**Exact-head evidence:**
- SHA `219bbfcbce98fb117e70817026d63901a17cd1c7`
- Cloud Engineering Connector CI run `49154243379`: success (test suite, npm advisory audit, syntax and Wrangler checks).
- Full History Secret Scan run `49154243707`: success.
- Gitar: approved, 6/6 findings closed, no open findings.
- SonarQube Quality Gate: passed; 0 new issues, 0 security hotspots, 0.9% duplication on new code.
- PR #683 remains Draft/Open/Unmerged; staging smoke was skipped; no deployment.

### Task 3: Directory Signer Registry digest preparation and reservation verification

**Files:**
- Modify: `cloud-engineering-connector/platform-admission-directory-signer/worker.js`
- Modify: `cloud-engineering-connector/cloudflare-test/platform-admission-directory-signer-registry.test.js`
- Reuse: `cloud-engineering-connector/identity/registry-admission-reservation-assertion.js`

**Interfaces:**
- Add an internal read-only preparation route that accepts Task Admission scope plus exact Ledger claim operation/outbox/attempt/digest and returns the recomputed `registryLinkageDigest` after validating the live Directory claim context and TenantRegistry acceptance receipt.
- Keep the existing reservation route as the commit step: it re-reads all evidence, verifies Scheduler's signed assertion binds the returned digest, then persists the Directory reservation.
- Extend Directory authorization to accept the Registry admission scope and digest, verify the persisted reservation context/assertion, and bind the digest into the Directory receipt.
- Do not trust a digest supplied by Scheduler without recomputing it from authoritative Directory/Registry evidence.

- [x] Add RED tests for read-only digest preparation, altered Registry outbox scope, expired claim lease, and tampered TenantRegistry acceptance receipt.
- [x] Implement the read-only preparation route and shared authoritative evidence loader; keep the base `/authorize` contract strict.
- [x] Reuse the authoritative evidence loader in reservation, recompute the digest, and reject mismatched persisted reservation metadata.
- [x] Retain and verify persisted Ed25519 reservation assertions on replay; Gitar's persisted-replay/security findings are closed.
- [x] Run the complete Cloud Engineering Connector suite and observe GREEN.

**Task 3 implementation record (2026-12-13):**
- Added `POST /internal/v1/prepare-registry-admission`; it verifies a preflight Scheduler assertion, reads the live TenantDirectory claim context and TenantRegistry acceptance receipt, and returns a recomputed `registryLinkageDigest` without mutating reservation state.
- The preparation request requires the base Task Admission scope and does not accept a caller-supplied linkage digest. The ordinary `/internal/v1/authorize` route remains base-scope-only; the Registry reservation route alone accepts the extended scope. A registry-bound Directory receipt route remains part of Task 4.
- The reservation route and preparation route share `readRegistryAdmissionEvidence`; reservation re-reads the same evidence, checks the Scheduler-bound digest, and verifies persisted reservation assertions on replay.
- Focused tests cover read-only behavior, tampered acceptance receipt, mismatched outbox scope, expired claim lease, persisted reservation replay, altered digest, and cryptographic assertion verification.

**Exact-head evidence:**
- SHA `b59cbe3f4ab6580e352bcc93f3d2accefef9c4cb`
- Cloud Engineering Connector CI run `49155344729`: success (full test suite, npm advisory audit, syntax and Wrangler checks).
- Full History Secret Scan run `49155344674`: success.
- Gitar: approved, 8/8 findings closed, no open findings.
- SonarQube Quality Gate: passed; 0 new issues and 0 security hotspots.
- PR #683 remains Draft/Open/Unmerged; staging smoke was skipped; no deployment.

### Task 4: Propagate Registry linkage through Scheduler, Platform Admission, and Ledger

**Files:**
- Modify: `cloud-engineering-connector/platform-admission-scheduler/worker.js`
- Modify: `cloud-engineering-connector/orchestrator-admission.js`
- Modify: `cloud-engineering-connector/platform-admission-signer/worker.js`
- Modify: `cloud-engineering-connector/orchestrator-ledger.js`
- Tests: Scheduler, Platform Admission Signer, and Ledger admission test suites.

**Interfaces and behavior:**
- Scheduler `processIntent` asks Ledger to prepare/replay Registry claim before Directory Signer reservation.
- If `registryRequired=false`, retain current ordinary Task Admission path.
- If Registry claim is present, obtain the canonical digest from Directory Signer preparation; bind it into Scheduler assertion and reservation request.
- Directory authorization and Platform Admission Grant must both bind the same digest.
- `taskAdmissionRequestDigest` includes the optional digest when present.
- Ledger `createTask` recomputes the digest from the verified Grant, stores it in the immutable Admission Receipt, and includes it in `task.admitted` evidence. A changed/missing digest on replay is a conflict, not a silent downgrade.

- [x] Add end-to-end coverage for ordinary Task Admission and Registry-linked Task Admission.
- [x] Add Scheduler retry/revalidation coverage for an already-issued Registry-linked Grant and fail-closed no-downgrade coverage.
- [x] Add Ledger replay coverage rejecting Registry digest substitution and removal; existing Directory Signer and Platform Admission Signer suites cover digest mismatch at those boundaries.
- [x] Implement Scheduler → Ledger claim → Directory preparation/reservation/authorization → Platform Grant → Ledger Admission Receipt propagation.
- [x] Run focused Ledger, Directory Signer, Platform Admission Signer and Scheduler suites GREEN after the final schema/readiness changes: Ledger Admission 32/32; Directory Signer Registry 23/23; Platform Admission Signer 10/10; Scheduler 11/11; Ledger readiness 10/10; tenant-scope migration 13/13.

**Task 4 implementation record (2026-12-14, in progress):**
- Scheduler now obtains a Ledger claim before any Registry preparation or Task Admission grant. The namespace remains derived from Directory's persisted operation; Scheduler does not supply it.
- Registry admission uses a base-scope preflight assertion, then binds the recomputed digest into the final Scheduler assertion, reservation request, registry-specific Directory authorization, Platform Admission Grant, and Ledger createTask.
- Existing Registry-linked Grants are revalidated against the current Ledger claim and Directory reservation. If a previously Registry-linked intent now returns registryRequired=false, Scheduler stops with TASK_ADMISSION_RECONCILIATION_REQUIRED; it does not downgrade to ordinary admission.
- Scheduler preserves and reuses the exact stored Scheduler assertion and Directory receipt when a Platform Admission Signer commit succeeds but its response is lost. Retry does not reauthorize and create a different receipt; malformed, mismatched, or expired stored proofs enter reconciliation without deleting the evidence. The Scheduler performs consistency/expiry checks only; Platform Admission Signer remains the cryptographic verifier.
- Ledger schema v31 adds nullable registry_linkage_digest to immutable Task Admission Receipts. The digest is included in task.admitted payload, compared on idempotent replay, and the schema CHECK constraint is included in readiness integrity.
- Registry-bound Directory receipts are now capped by the current Registry claim lease expiry, so the signed authorization and downstream Grant cannot outlive the lease they attest. Authorization re-reads the claim and persisted reservation before signing.
- Scheduler focused suite: 11/11 passed, including initial Registry admission, persisted Grant replay/reservation revalidation, and no-downgrade behavior.
- After correcting the stale schemaVersion expectation, Ledger Admission passed 32/32; tenant-scope migration passed 13/13; readiness passed 10/10; the previously failing execution-start/review-lease/clock-highwater/membership-revocation/admission-signer subset passed 41/41.
- Root Node suite passed 319/319. Scheduler Node suite passed 11/11, including the lost-Signer-response replay test. Directory Signer Registry Node suite passed 23/23 after lease-expiry hardening. Ledger Admission passed 32/32; tenant-scope migration 13/13; readiness 10/10; the previously failing execution-start/review-lease/clock-highwater/membership-revocation/admission-signer subset passed 41/41.
- Isolated Platform Admission Signer and Scheduler Vitest configs passed again: 10/10 each. The default full Vitest run hit the 600-second local execution ceiling and reported cross-file failures in suites that pass in isolation. A serial full-suite run also hit the 600-second ceiling before producing a summary; no full-suite pass is claimed.
- Local Wrangler dry-run is blocked by an incomplete installed dependency tree (`cloudflare/resources/cloudforce-one/threat-events/datasets/datasets.js` is missing). This is an environment/toolchain blocker, not a confirmed application-code failure; fresh CI installation must validate deployment bundles.
- Working tree changes are local and uncommitted at this point. PR #683 remains Draft/Open/Unmerged; no deployment or Main/Production mutation.

### Task 5: Full regression and exact-head evidence

- [ ] Run the complete Cloud Engineering Connector test suite.
- [ ] Run typecheck/build/lint/audit scripts defined by the package.
- [ ] Capture exact branch head SHA.
- [ ] Re-run PR CI, Full History Secret Scan, Gitar review, and SonarQube on that exact SHA.
- [ ] Inspect Sonar issue-level Reliability finding and duplication locations; fix them or leave them explicitly unresolved.
- [ ] Keep PR Draft/Open/Unmerged and do not deploy.

## Rulings

- **Ruling 1:** Registry claim belongs before Task Admission Grant finalization, not inside `claimTask`. The Directory Signer reservation is explicitly `task.create` and binds to the Admission ID; putting claim at execution start would be too late to bind the digest into the Grant/Admission Receipt. Cost if wrong: Task Admission could be authorized without the Registry proof it claims to require.
- **Ruling 2:** No accepted Registry operation means `registryRequired=false` and preserves ordinary Task Admission; a present but ambiguous or invalid operation is a hard hold. The current public Scheduler intent has no registry-required flag and ordinary Task Admission must remain compatible. Cost if wrong: treating all Tasks as Registry-required would block unrelated work; treating invalid evidence as absent would permit a downgrade.

## Execution

Execute natively in this session, one task at a time, with focused red-green cycles and a commit per coherent task. Stop on any test setup error, unexpected schema state, branch race, or evidence mismatch; do not weaken assertions to obtain green.

- Grant issuance recovery hardening (2026-12-14): Scheduler now persists a per-intent `grant_issue_request_digest` before calling Platform Admission Signer. The digest binds the Task Admission request digest and both exact signed proof digests. The queue only stores the Grant when the same marker is present under the active processing lease. The marker is retained across uncertain Signer outcomes and cleared only when proofs are explicitly invalidated or the intent completes.
- Expired stored proofs are retryable only when no Grant exists and the durable marker is exactly `NOT_STARTED`; if a Signer attempt may have begun, Scheduler retains the evidence and enters `TASK_ADMISSION_RECONCILIATION_REQUIRED`. This avoids silently reauthorizing or changing proof identities after an uncertain external commit.
- Migration compatibility correction: pre-existing in-flight intents receive a `NULL` marker when the new column is added. `markGrantIssueStarted` accepts `NULL` for an otherwise valid, unexpired proof set so those intents can use the Signer's existing durable idempotency registry; expiry recovery still requires exactly `NOT_STARTED`, so a legacy `NULL` row with expired proofs remains held for reconciliation. A regression test simulates the pre-migration `NULL` state.
- Platform Admission Signer's existing durable issuance registry is the replay authority: an identical idempotency scope, request digest, and proof identities return the previously persisted Grant; altered request/proof identities conflict. This is bounded idempotent replay, not an assertion of cross-service ACID or absolute exactly-once execution.
- Regression evidence for this hardening: Scheduler node tests 12/12; Scheduler Durable Object queue tests 10/10; repository Node tests 320/320; root Vitest 467/467 across 47 files; Platform Admission Signer Vitest 10/10; Scheduler Vitest 10/10. Aggregate local test evidence: 807 tests passed, zero failed. Syntax checks across all files listed in the repository check script and `git diff --check` passed when run directly. Wrangler dry-runs remain unverified locally: the installed `wrangler` dependency tree is incomplete (`cloudflare/resources/cloudforce-one/threat-events/datasets/datasets.js` is missing), and the package-script wrapper also exposes a Windows quoting incompatibility; no deployment was attempted. Exact-head evidence for commit `3e06e10aa14c74f3d79d030da82aa67f1b82a577`: Cloud Engineering Connector CI run `49188442557` succeeded; Full History Secret Scan / Gitleaks run `49188442570` succeeded; Gitar review threads: 0 unresolved after the legacy-NULL correction. SonarQube was not independently re-run on this exact SHA; the earlier gate pass on `8bcddd7` is historical evidence only and is not represented as a current-head pass.
