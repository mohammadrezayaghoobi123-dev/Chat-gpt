# Master Brain Atomic Integration Candidate — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build one isolated, testable Chat-gpt integration candidate that preserves Membership Revocation, Completion Evidence, Key Lifecycle, and the complete multi-proof Platform Task Admission chain without changing `main` or Production.

**Architecture:** Use PR #605 HEAD as the candidate base because it contains the latest inspected TenantDirectory v11 and Ledger v25 revocation work. Port the Completion Evidence behavior from #573 and the independent Scheduler → Directory Policy Signer → Platform Admission Signer → Ledger chain from #599 as reviewed components, not as whole-branch merges. Keep all authority boundaries explicit and validate each contract on one immutable candidate SHA.

**Tech Stack:** JavaScript ES modules, Cloudflare Workers, Durable Objects with SQLite, Wrangler, Node.js test runner, Vitest, GitHub Actions.

**Spec:** `docs/architecture/2026-12-05-atomic-integration-v2-design.md` and `docs/specs/2026-12-05-platform-task-admission-design.md` at PR #584 head `606e0676466a033df4ca62a87e282c5a979b184e`. Supporting baseline: `docs/evidence/2026-12-05-atomic-integration-hostile-audit.md` at the same ref.

## Global Constraints

- Candidate base is PR #605 HEAD `548ceebd8eaa0e60177f4b72d786597c76517d61`; `main` is not a write target.
- Do not merge PRs #573, #599, or #605 wholesale; port only individually reviewed behavior and tests.
- Preserve TenantDirectory migrations through v11 and OrchestratorLedger migrations through v26, including membership authorization fences, revocation receipts, and monotonic Admission keyset state.
- Preserve PR #560 coordinated execution-key lifecycle behavior already present in the candidate ancestry; do not duplicate or downgrade it.
- Preserve Completion Evidence signature verification, exact request/content digest binding, immutable review snapshot, and invalid-evidence-before-JTI/state-mutation ordering.
- Preserve the approved platform-global Scheduler authority and independent Platform Admission Signer architecture.
- The Scheduler proof, Directory Policy Receipt, and Platform Admission Grant must be cryptographically distinct, request-bound, expiring, replay-safe, and keyset-versioned.
- Tenant identity must be derived from an authenticated issuer/subject and current TenantDirectory membership; caller-supplied tenant identifiers are selectors, never authorization facts.
- Do not read, print, copy, or commit real secret values. Use synthetic test keys only.
- Do not change Cloudflare resources, bindings, namespaces, secrets, variables, routes, deployments, live databases, or Production.
- Do not force-push, update `main`, or merge any PR.
- Every code change requires a failing test first, then a passing targeted test and full suite on the same candidate SHA.
- Unknown or unavailable evidence remains UNKNOWN; it is not treated as a pass.

## Review Focus

- Forged or replayed Scheduler assertions must not create a Directory receipt, Grant, or Ledger Task.
- A valid Directory receipt for another tenant, project, principal, policy epoch, or request digest must be rejected.
- Revocation or membership-epoch advancement between authorization and Ledger consumption must fail closed.
- Completion Evidence mutation across asynchronous boundaries must not alter the digest or accepted review snapshot.
- Key rotation, verify-only grace expiry, emergency revocation, rollback, and same-version key substitution must not permit stale proof acceptance.

---

### Task 1: Establish immutable candidate evidence

**Files:**
- Create: `docs/evidence/2026-12-07-atomic-integration-candidate-baseline.md`
- Candidate branch: `integration/candidate-20261207`

**Interfaces:**
- Base: PR #605 HEAD `548ceebd8eaa0e60177f4b72d786597c76517d61`.
- Candidate must retain the exact PR #605 parent history and record source PR/commit/blob provenance for every ported component.

- [x] Record the base SHA, PR states, exact source refs, and known file/blob SHAs.
- [x] Record the known divergence: #599 vs #605 and #573 vs #605; state explicitly that compare ahead/behind values are not Git conflict counts.
- [x] Record the no-production/no-main/no-secret constraints.
- [x] Verify the baseline document against the candidate branch head before starting code changes.

### Task 2: Restore Completion Evidence as an atomic review boundary

**Files:**
- Port from #573: `cloud-engineering-connector/orchestrator-completion-evidence.js`
- Modify: `cloud-engineering-connector/orchestrator-ledger.js`
- Modify: `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-review-submission.test.js`

**Interfaces:**
- Verifier: `verifyCompletionEvidence(keySet, issuerPolicy, evidence, expected)`.
- Evidence verifier must bind purpose, audience, tenant, project, task, review request, evidence ID, source, issuer, issue/expiry times, and signature.
- Ledger submission must validate the immutable review-request digest before consuming Reviewer JTI or mutating Ledger state.

- [x] Add/port the failing tests for invalid evidence signature and mismatched content digest from PR #573.
- [ ] Run the targeted test and record the expected RED result before implementation.
- [x] Port the verifier module and its bounded unique-JSON/keyset validation.
- [x] Integrate evidence verification into the PR #605 Ledger review-submission path without removing Reviewer Membership, Authorization Epoch, revocation, or lease-generation checks.
- [x] Restore an immutable serialized snapshot of the review report before any asynchronous boundary; verify all downstream digest checks use that snapshot.
- [x] Verify invalid evidence is rejected before JTI consumption and before any Task, Receipt, Lease, or Outbox mutation.
- [ ] Run the targeted review-submission suite and the complete Worker/DO test suite after the latest security-ordering and signature-test corrections.

### Task 3: Restore the independent Platform Task Admission trust chain

**Files:**
- Port from #599:
  - `cloud-engineering-connector/platform-admission-scheduler/worker.js`
  - `cloud-engineering-connector/platform-admission-scheduler/wrangler.toml`
  - `cloud-engineering-connector/platform-admission-scheduler/wrangler.test.toml`
  - `cloud-engineering-connector/platform-admission-directory-signer/worker.js`
  - `cloud-engineering-connector/platform-admission-directory-signer/wrangler.toml`
  - `cloud-engineering-connector/platform-admission-signer/worker.js`
  - `cloud-engineering-connector/platform-admission-signer/wrangler.toml`
  - `cloud-engineering-connector/platform-admission-scheduler/cloudflare-test/intent-queue.test.js`
  - `cloud-engineering-connector/platform-admission-signer/cloudflare-test/issuance-registry.test.js`
  - `cloud-engineering-connector/test/platform-admission-proof-fixture.js`
  - `cloud-engineering-connector/test/platform-admission-scheduler.test.js`
  - `cloud-engineering-connector/test/platform-admission-scheduler-assertion.test.js`
  - `cloud-engineering-connector/test/platform-admission-directory-signer.test.js`
  - `cloud-engineering-connector/test/platform-admission-signer.test.js`
  - `cloud-engineering-connector/test/platform-admission-issuer.test.js`
  - `cloud-engineering-connector/platform-admission-scheduler/OPERATIONS.md`
- Modify after tests:
  - `cloud-engineering-connector/wrangler.toml`
  - `cloud-engineering-connector/package.json`
  - `cloud-engineering-connector/worker.js`
  - `cloud-engineering-connector/orchestrator-admission.js`
  - `cloud-engineering-connector/orchestrator-ledger.js`
  - `cloud-engineering-connector/vitest.config.js`

**Interfaces:**
- Scheduler exposes only authenticated intake on `fetch`; only `scheduled()` may mint the Scheduler Ed25519 assertion.
- Directory Policy Signer independently validates Scheduler proof and current TenantDirectory policy/membership, then signs a scoped Directory receipt.
- Independent Platform Admission Signer validates both proofs and keyset state, then issues a short-lived Grant.
- Ledger verifies and atomically consumes Grant JTI while inserting Task, immutable Admission Receipt, Claim Candidate, and Outbox state.
- Service names and bindings must match exactly across parent Worker and child Worker Wrangler configurations.

- [x] Add/port failing tests first for forged Scheduler proof, cross-tenant/request substitution, unauthorized Directory policy, revoked/verify-only keys, keyset rollback, issuance idempotency/recovery, and concurrent duplicate issuance.
- [x] Run the targeted Node and Vitest tests and record the expected RED results.
- [x] Port the Scheduler, Directory Policy Signer, Platform Admission Signer, and durable Issuance Registry source as separate components.
- [x] Port the canonical proof/Grant helpers while preserving the PR #605 membership/revocation checks at Ledger consumption.
- [x] Add parent Worker Service Binding `PLATFORM_ADMISSION_SCHEDULER` and preserve `ADMISSION_SIGNER`; validate service names against the child Wrangler `name` values.
- [x] Preserve independent Staging configuration blocks, but do not deploy or mutate any live Staging resources.
- [x] Add test scripts for the Platform Admission Signer and Scheduler suites to the package test command.
- [x] Verify there is no public arbitrary Scheduler route, no Signer private key in the parent Worker, and no caller-supplied trust keyset override.
- [x] Verify Grant JTI, Task, Admission Receipt, Claim Candidate, and Outbox writes roll back together on injected persistence failure.
- [x] Run all Platform Admission tests and the complete Worker/DO test suite.

### Task 4: Reconcile Ledger and TenantDirectory migrations without downgrade

**Files:**
- Modify: `cloud-engineering-connector/orchestrator-ledger.js`
- Modify: `cloud-engineering-connector/identity/tenant-directory.js`
- Tests:
  - `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-membership-revocation.test.js`
  - `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-review-submission.test.js`
  - `cloud-engineering-connector/cloudflare-test/tenant-directory.test.js`
  - `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-tenant-scope-migration.test.js`

**Interfaces:**
- TenantDirectory target schema: v11.
- OrchestratorLedger target schema: v26 (v25 revocation state preserved; v26 adds monotonic Admission keyset state and versioned Receipts).
- Existing migrations must remain monotonic, idempotent, transactional where required, and compatible with persisted v11/v25 state.

- [x] Add failing migration regression tests proving v11/v25 state is retained and no migration marker is skipped or downgraded.
- [x] Verify migration behavior from supported historical schemas and from already-current v11/v25 databases.
- [x] Reconcile overlapping SQL/table/trigger/index definitions introduced by the ported Admission and Evidence code.
- [x] Verify migration rollback behavior on injected SQL failure and confirm no partially committed migration marker or state.
- [x] Run all migration, membership-revocation, admission, and review-submission tests.

### Task 5: Close identity and key-trust configuration contracts

**Files:**
- Modify only if tests require: `cloud-engineering-connector/identity/tenant-context.js`, `cloud-engineering-connector/identity/tenant-directory.js`, `cloud-engineering-connector/orchestrator-admission.js`, and the corresponding tests.
- Create/update: `docs/security/2026-12-07-platform-admission-key-contract.md`

**Interfaces:**
- Principal identity is the authenticated `issuer + subject` pair.
- Tenant membership and authorization epoch are resolved from the shared TenantDirectory authority.
- Trust keysets are configured by authority and are never accepted from an untrusted request body.
- Secret names may be documented; secret values must never be read or recorded.

- [x] Add failing tests for missing identity, untrusted tenant selector, revoked membership, stale authorization epoch, and caller-supplied keyset substitution.
- [x] Verify Scheduler, Directory, Platform Signer, Execution Signer, Reviewer, and Evidence keys remain separate trust domains.
- [x] Document expected secret/binding names, issuer/audience, keyset version, rotation, verify-only, revocation, and failure-closed semantics without secret values.
- [x] Verify all identity and key-policy tests pass.

### Task 6: Candidate-wide CI, hostile review, and evidence freeze

**Files:**
- Modify only if necessary: `cloud-engineering-connector/package.json`, Wrangler test configs, relevant GitHub Actions workflow definitions.
- Create: `docs/evidence/2026-12-07-atomic-integration-candidate-hostile-review.md`

- [x] Run `npm test` from `cloud-engineering-connector` on the exact candidate SHA.
- [x] Run `npm run check` and all Worker-specific Wrangler dry-runs for parent, Scheduler, Directory Signer, and Platform Signer in default and Staging configurations.
- [x] Run Full History Secret Scan on the exact candidate SHA; the PR diff scan is clean, but the full-history scan fails on one unresolved historical `generic-api-key` finding recorded in the hostile-review evidence.
- [ ] Run Gitleaks Allowlist Integrity on the candidate SHA; no workflow result was observed.
- [x] Verify the Cloud Engineering Connector CI and Full History Secret Scan runs reference the reviewed code SHA; the full-history result is a failure, not a pass.
- [x] Perform hostile review against forged origin, proof substitution, replay, key rollback, key revocation, stale membership, concurrency, crash recovery, migration rollback, and partial-write failure.
- [x] Record each finding as REJECTED, DISPUTED, PROVISIONALLY SUPPORTED, or UNKNOWN with file, line, test, and SHA evidence.
- [x] Do not create a non-draft PR, merge, deploy, or claim Production readiness. PR #608 remains Draft; full-history secret clearance and runtime parity remain blockers.

---

## Candidate acceptance gate

The candidate is accepted for review only when all six tasks have evidence on one exact SHA, all required tests pass, secret scans pass, and no Critical/Important hostile finding remains unresolved. Missing runtime resource parity, real secret presence, or deployment evidence remains UNKNOWN and blocks staging/production authorization. This plan grants no deployment, migration, or Production authority.


**Verification correction (2026-12-07):** The prior checked RED/full-suite entries were not backed by a reproducible RED transcript for this exact revision. They are intentionally reopened. The earlier CI result applies only to its recorded SHA; the latest security fixes must pass fresh CI before these gates can be checked again.


## Task 7: Synchronize the latest revocation parent without dropping candidate work

- [x] Revalidate PR #605 exact head and its CI/security gates.
- [x] Build a complete Git tree inventory for the current parent and candidate heads.
- [x] Confirm the only overlapping source path is `cloud-engineering-connector/orchestrator-ledger.js`.
- [x] Apply the 20 candidate patch hunks to the current parent Ledger file using unique exact context matching; abort on any ambiguous or missing hunk.
- [x] Overlay all 44 candidate paths onto the current parent tree, preserving all non-overlapping parent changes.
- [x] Create a two-parent synchronization commit with PR #605 current head as first parent and the prior candidate head as second parent.
- [x] Verify branch ancestry: 71 commits ahead, 0 behind, 44 changed files relative to the current PR #605 base.
- [x] Obtain Cloud Engineering Connector CI and Full History Secret Scan SUCCESS on exact candidate SHA `0c8dd03bd6c127e24321ead52c5272a16508c43c`.
- [ ] Complete Backend/MCP Hub Semantic Search Path B and shared Tenant identity runtime integration; source design and current CI are not completion evidence.
- [ ] Verify Dashboard and OpenClaw contract integration without claiming operational readiness.
- [ ] Complete read-only Cloudflare binding/namespace/deployed-SHA parity checks.

Synchronization commit: `da03977abf9ee889ed4a321379ab3ab22e555456`.
Current PR #605 parent at synchronization: `548ceebd8eaa0e60177f4b72d786597c76517d61`.


### Final verification record

- [x] Candidate CI SUCCESS on `0c8dd03bd6c127e24321ead52c5272a16508c43c` (259 Node tests; 345 Vitest tests across 38 files; 7 Signer DO; 9 Scheduler DO; six Wrangler dry-runs).
- [x] Full History Secret Scan SUCCESS on the same SHA, including two-parent merge-resolution diffs and all fetched refs/reachable commits.
- [x] Gitleaks policy/validator/test blob parity with PR #605 exact head `548ce...`; that parent head's Allowlist Integrity run passed.
- [ ] Re-run CI and Full History Secret Scan after this evidence-only documentation commit.
- [ ] Implement Backend Semantic Search Path B and the verified shared Tenant identity contract across Backend/Hub/Dashboard/OpenClaw.
- [ ] Complete Directory lease-renewal reservation and atomic Ledger permit consumption.
