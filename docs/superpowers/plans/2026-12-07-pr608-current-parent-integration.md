# PR #608 Rebuild Against Current PR #605 Parent — Atomic Integration Plan

- Document ID: MB-PLAN-INTEGRATION-008
- Version: 1.0.0-draft
- Snapshot date: 2026-12-07
- Status: Approved for isolated source/test work only; no merge or deployment authority
- Repository: `mohammadrezayaghoobi123-dev/Chat-gpt`

## 1. Immutable starting point

| Role | Ref | Meaning |
|---|---|---|
| Current parent | `8cf79c819fac274dbcc10c9c0c3302b89032dd8f` | PR #605 current exact head |
| Candidate source | `a41ff5ddc838ec29b89312198a7066c3091adc9e` | PR #608 current exact head |
| Common ancestor | `548ceebd8eaa0e60177f4b72d786597c76517d61` | Direct source comparison anchor |
| New work branch | `integration/atomic-reconciliation-from-pr605-20261207` | Created exactly from current parent SHA |

GitHub verified the new branch is identical to the parent: ahead=0, behind=0, files=0. It is not PR #608's old synchronized candidate and does not include any candidate code yet.

## 2. Global constraints

- Keep Main, PR #605, PR #608 and PR #606 untouched.
- Do not force-push; do not merge or deploy; do not mutate Cloudflare, secrets, live Durable Objects, database or API contracts.
- Treat PR #605 as the current parent and source of truth for the Lease-renewal reservation/permit/receipt chain.
- Reapply only reviewed PR #608 capabilities, not the entire PR branch or its commit history.
- Preserve all 15 parent-only paths and their tests. Preserve every meaningful candidate-only test; fixture extraction is acceptable only when assertions and behavioral coverage are demonstrably retained.
- For every implementation unit: add failing tests first, capture RED evidence, implement the smallest fix, run targeted GREEN, then run the full relevant suite on one exact SHA.
- Hostile-review assumptions, security boundaries, migrations, data compatibility, replay, TOCTOU, crash recovery and denial paths before accepting each unit.
- Unknown remains UNKNOWN; CI on separate branches is not proof of integrated behavior.
- All software artifacts remain English. Owner updates remain Persian.

## 3. Source topology

Against merge base `548ceebd...`:

| Set | Count | Disposition |
|---|---:|---|
| Current parent #605 paths | 23 | Preserve all |
| Candidate #608 paths | 44 | Review/port individually |
| Shared paths | 8 | Semantic merge by invariant, never ours/theirs |
| Candidate-only paths | 36 | Port in dependency-ordered units |
| Parent-only paths | 15 | Mandatory preservation / regression gate |

### 3.1 Eight shared paths

1. `cloud-engineering-connector/orchestrator-ledger.js`
2. `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-admission.test.js`
3. `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-clock-highwater.test.js`
4. `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-execution-start.test.js`
5. `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-membership-revocation.test.js`
6. `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-readiness.test.js`
7. `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-review-lease.test.js`
8. `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-tenant-scope-migration.test.js`

### 3.2 Fifteen parent-only paths that must not be lost

- `cloud-engineering-connector/cloudflare-test/orchestrator-lease-renewal-permit.test.js`
- `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-claim-candidate-lease-lifecycle.test.js`
- `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-eviction-recovery.test.js`
- `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-lease-renewal-eligibility.test.js`
- `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-reconciliation-evidence.test.js`
- `cloud-engineering-connector/cloudflare-test/sqlite-migration-helpers.test.js`
- `cloud-engineering-connector/cloudflare-test/tenant-directory-execution-start.test.js`
- `cloud-engineering-connector/cloudflare-test/tenant-directory-lease-renewal-reservation.test.js`
- `cloud-engineering-connector/cloudflare-test/tenant-directory.test.js`
- `cloud-engineering-connector/identity/tenant-directory-adapter.js`
- `cloud-engineering-connector/identity/tenant-directory.js`
- `cloud-engineering-connector/orchestrator-execution-permit.js`
- `cloud-engineering-connector/orchestrator-worker-identity.js`
- `cloud-engineering-connector/sqlite-migration-helpers.js`
- `docs/architecture/2026-12-07-directory-serialized-lease-renewal-design.md`

The parent-only Lease files comprise a single authority chain. Removing or replacing only one component is not an acceptable merge.

### 3.3 Candidate-only port inventory (36 paths)

**Platform Admission, signers and evidence (22 source/config/test/docs paths):**
- `cloud-engineering-connector/orchestrator-admission.js`
- `cloud-engineering-connector/orchestrator-completion-evidence.js`
- `cloud-engineering-connector/platform-admission-directory-signer/worker.js`
- `cloud-engineering-connector/platform-admission-directory-signer/wrangler.toml`
- `cloud-engineering-connector/platform-admission-scheduler/worker.js`
- `cloud-engineering-connector/platform-admission-scheduler/wrangler.toml`
- `cloud-engineering-connector/platform-admission-scheduler/wrangler.test.toml`
- `cloud-engineering-connector/platform-admission-scheduler/OPERATIONS.md`
- `cloud-engineering-connector/platform-admission-scheduler/vitest.config.js`
- `cloud-engineering-connector/platform-admission-scheduler/cloudflare-test/intent-queue.test.js`
- `cloud-engineering-connector/platform-admission-signer/worker.js`
- `cloud-engineering-connector/platform-admission-signer/wrangler.toml`
- `cloud-engineering-connector/platform-admission-signer/vitest.config.js`
- `cloud-engineering-connector/platform-admission-signer/cloudflare-test/issuance-registry.test.js`
- `cloud-engineering-connector/test/orchestrator-admission.test.js`
- `cloud-engineering-connector/test/platform-admission-directory-signer.test.js`
- `cloud-engineering-connector/test/platform-admission-issuer.test.js`
- `cloud-engineering-connector/test/platform-admission-proof-fixture.js`
- `cloud-engineering-connector/test/platform-admission-scheduler-assertion.test.js`
- `cloud-engineering-connector/test/platform-admission-scheduler.test.js`
- `cloud-engineering-connector/test/platform-admission-signer.test.js`
- `docs/security/2026-12-07-platform-admission-key-contract.md`

**Completion Evidence / Ledger review coverage (1):**
- `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-review-submission.test.js`

**Worker, protocol, package and deployment configuration (4):**
- `cloud-engineering-connector/worker.js`
- `cloud-engineering-connector/orchestrator-protocol.js`
- `cloud-engineering-connector/package.json`
- `cloud-engineering-connector/wrangler.toml`

**Test infrastructure (3):**
- `cloud-engineering-connector/cloudflare-test/task-admission-test-helper.js`
- `cloud-engineering-connector/test/cloudflare-workers-stub.js`
- `cloud-engineering-connector/test/worker.test.js`

**Vitest/test-runner configuration (1):**
- `cloud-engineering-connector/vitest.config.js`

**Idempotency fixture refactor (1):**
- `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-idempotency-scope.test.js`

**Evidence/design/plan artifacts (3 additional candidate-only docs, plus the architecture/test design record):**
- `docs/evidence/2026-12-07-atomic-integration-candidate-baseline.md`
- `docs/evidence/2026-12-07-atomic-integration-candidate-hostile-review.md`
- `docs/evidence/2026-12-07-cross-repository-contract-audit.md`
- `docs/superpowers/plans/2026-12-07-master-brain-atomic-integration-candidate.md`

The repository-level Gitleaks policy, full-history orchestration tests, allowlist-integrity tests and validator are **not candidate-only paths** in this merge-base comparison; do not copy them as part of the 36-path port. Re-run the existing policy and scans on the integrated branch instead.

The exact groups above total 36 candidate-only paths. Documentation-only candidate records are historical evidence; they must not be copied as current status without revalidation.

## 4. Dependency-ordered integration sequence

### A0 — baseline and provenance
- Pin exact parent/candidate/common-ancestor SHAs and all 44 candidate changed paths.
- Verify this branch remains based on the exact current parent.
- Freeze source blobs before porting.

### A1 — Ledger schema compatibility (P0; first implementation gate)
- Resolve the version-26 identity collision described in `docs/architecture/2026-12-07-ledger-migration-v26-v27-reconciliation.md`.
- Parent v26 remains Lease-renewal receipts and four guards.
- Admission keyset state receives the next canonical version (planned v27), without losing the candidate-v26 database compatibility path.
- Add RED migration-state tests before implementation.
- Required matrix: pre-v26, parent-v26, candidate-v26, fully integrated, malformed/partial markers. The malformed state must fail closed; known valid legacy shapes must migrate additively without fabricated trust/receipt rows.
- Update `ping().schemaVersion` and every test/assertion only after migration behavior is proven.
- Verify data, columns, indexes, triggers, migration rows, idempotent restart and no downgrade.

### A2 — preserve Lease renewal and TenantDirectory
- Keep the current parent Worker assertion operation/claims, Directory reservation store and handler, reservation replay and revocation ordering, permit verifier, Ledger v26 receipt table/guards, and atomic permit consumption.
- Test reserve-first / revoke-first / exact retry / altered reservation / changed operation ID / stale membership / stale Lease generation / invalid assertion / duplicate permit consumption.
- Reopen any test previously checked as complete if it did not cover the current exact parent behavior.

### A3 — Platform Admission key and authority chain
- Port Scheduler, Directory Policy Signer, Platform Admission Signer, queue, issuance registry, proof helpers, Worker service binding, configs and tests.
- Preserve distinct trust domains, audience, issuer, keyset monotonicity, verify-only grace/revocation, replay and atomic Ledger Grant consumption.
- Preserve the shared-service principal as service-to-service only; do not claim per-human identity.
- Preserve truthful `intent_accepted` / `task_created=false` semantics.
- Do not claim queue fairness/per-Tenant quotas until implemented and tested.

### A4 — Completion Evidence and Review Submission
- Port verifier and the four added review tests.
- Keep immutable report snapshot, anti-enumeration, reviewer membership, signature validation, evidence-before-JTI mutation and exact request digest.
- Add explicit artifact read-back and independent-verifier contracts before claiming independent proof; existing digest equality alone is insufficient.

### A5 — Runtime and test configuration
- Reconcile parent Worker bindings, child Worker service names, root/Staging Wrangler profiles, package scripts, Vitest projects and Worker stubs.
- Check every binding against exact child Wrangler `name`, deployment target, environment separation and test harness.
- Do not deploy or mutate live resources.

### A6 — Security scan policy
- Do not copy candidate allowlists or alter historical scan rules blindly.
- Run PR-diff, all fetched refs/reachable history, merge-resolution coverage and allowlist integrity on the integrated exact SHA.
- Historical metadata findings require source/type proof and narrowly scoped policy; otherwise remain FAILED_CLOSED.

### A7 — final hostile review and freeze
- Run every relevant test, syntax check, Wrangler dry-run and security workflow on one immutable integrated SHA.
- Record skipped Staging smoke separately.
- No Critical/Important finding may be closed without test/evidence.
- Keep Draft and unmerged; no Staging/Production permission is granted.

## 5. Current unresolved architecture gates outside this branch port

- Backend BrainEntry has no authenticated Tenant principal/database-enforced Tenant scope.
- MCP Hub's current runtime client is keyword/hybrid only; README/API docs still advertise semantic; Backend returns HTTP 501 for semantic.
- Completion Evidence read-back and independent byte verifier are not established.
- Shared service bearer does not identify a human actor.
- Global Admission queue has bounded total capacity but no per-Tenant fairness/quota proof.
- No complete end-to-end Task → runtime → artifact → independent verifier → Ledger settlement workflow is established.
- OpenClaw remains optional/deferred under MB-DEC-009.

These remain required capabilities or explicit unknowns; they are not silently removed from the product scope by this branch.

## 6. Change boundary

- Source, regression-test and evidence changes are permitted only on the isolated PR #610 branch based on the exact current PR #605 head.
- Main, PR #605, PR #608, Production, Staging, live databases, Durable Objects, secrets and Cloudflare settings remain outside the change boundary.
- No merge, live migration, deployment or release authority is granted.
- PR #610 must remain Draft until every dependency group is ported, reviewed and tested on one exact integrated SHA.


## 7. Execution status — 2026-12-07

### Completed and verified on PR #610 head `b656271bd709d3762e1f91898b0cd2ab14c16c3e`

- A0: exact parent/candidate provenance pinned; integration branch remains based on current PR #605 head.
- A1: Ledger migration identity collision resolved. Parent Lease-receipt migration remains v26; Admission keyset migration is v27. Recognized legacy candidate-v26 shape is additive; ambiguous/partial states fail closed.
- A1 hostile review: Lease receipt table, scope index and four triggers are checked by definition, not name/count alone. Named-but-malformed index and trigger regression tests pass.
- A5.2: Admission keyset version/fingerprint anti-rollback and same-version fingerprint substitution checks are integrated.
- A5.2 hostile review: verify-only grace is rechecked at the synchronous Ledger Commit boundary. The RED/GREEN evidence is recorded in `docs/evidence/2026-12-07-admission-keyset-commit-boundary-hostile-review.md`.
- Exact-head tests: Vitest 382/382, Node 228/228, JavaScript syntax/Wrangler checks PASS, Full History Secret Scan PASS.
- Staging smoke: SKIPPED, not claimed as passed.

### Still open

- A2: continue adversarial preservation checks for the full Lease-renewal/TenantDirectory authority chain under subsequent porting.
- A3: Scheduler, intent queue, Directory Policy Signer, Platform Admission Signer and their service-boundary/configuration tests.
- A4: Completion Evidence read-back, byte verifier and Review Submission integration.
- A5: root Worker routing, binding/profile reconciliation, package scripts, Vitest projects and Worker stubs.
- A6: candidate security-policy changes require separate diff/allowlist review; the current full-history scan does not authorize copying policy changes.
- A7: final exact-head hostile review and freeze.

The current candidate PR #608 lists 53 changed paths. A path-level comparison against PR #610 shows 15 represented in the integration diff and 38 not yet represented. These are review units, not an instruction to copy them wholesale.
