# Phase 03 — PR #603 / PR #683 Shared-Path Hunk Reconciliation

**SHA provenance:** Unless a SHA is explicitly listed as current in `LIVE_BRANCH_TOPOLOGY_AND_GATE_RECONCILIATION.md`, every PR/commit SHA in this document is a historical evidence snapshot captured on or before 2026-12-17. Do not treat it as a current branch tip or use it as a base-selection input.

**Disposition:** PARTIALLY VERIFIED — all 14 direct shared paths inventoried at patch/hunk level; semantic integration is not approved.
**Audit date:** 2026-12-17
**PR #603 HEAD:** `8e1776aac0cf2fc9649f43b51614e304b355bfe2`
**PR #683 HEAD:** `8440c484f0e7f3ed599561228c6209e50be4477d`
**Phase 02 stack candidate:** PR #708 HEAD `3118b67d325a53ed6beffa014c361ec7c3faa884`
**Phase 03 base at audit:** `3118b67d325a53ed6beffa014c361ec7c3faa884`
**Method:** exact GitHub PR changed-file inventories and complete PR patch retrieval for both candidates; direct path intersection; per-file hunk-header and added/deleted-line counts; targeted added/removed-line inspection for high-risk overlaps.

## 1. Scope and interpretation

The direct intersection is **14 paths** (not 41). PR #603 has 53 changed paths; PR #683 has 60. The PRs have different base branches and are independent OPEN/DRAFT candidates. Their patch line counts are each measured against their own base and are **not** a direct PR603-vs-PR683 diff. A shared path does not mean the code is interchangeable or that either patch can be applied wholesale.

The earlier 41-path figure is a separate cross-branch inventory and must not be conflated with this 14-path direct intersection.

## 2. Fourteen-path hunk inventory and engineering disposition

| # | Shared path | PR #603 hunks (+/-) | PR #683 hunks (+/-) | Source-level change and reconciliation ruling |
|---:|---|---:|---:|---|
| 1 | `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-admission.test.js` | 4 (45/8) | 6 (763/4) | #603 adds immutable Task-field/idempotent-replay drift coverage and fixture setup; #683 adds the larger Registry-linked Task Admission proof suite, keyset policy and proof fixtures. Preserve both negative replay-drift and Registry proof coverage; #683 is the Registry-aware admission baseline, not a replacement for #603 assertions. |
| 2 | `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-clock-highwater.test.js` | 1 (1/1) | 4 (7/1) | #603 changes the expected Ledger schema marker 21→24. #683 advances its own branch marker 28→31 and adds Scheduler assertion/Directory receipt replay evidence to clock-boundary cases. Schema numbers are branch-lineage-specific; do not transplant one expected version into the other branch. |
| 3 | `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-execution-start.test.js` | 14 (633/23) | 1 (1/1) | #603 adds substantial execution-start reservation, lease, membership/revocation, abort and replay test coverage. #683 only advances its expected Ledger schema marker 28→31 in this file. #683 does not supersede #603's execution-start tests; preserve them if the code lineages are ever composed and rebase their fixtures against the final schema. |
| 4 | `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-readiness.test.js` | 1 (20/1) | 4 (5/5) | #603 adds v24 readiness checks for required columns, migrations and immutable Task snapshot fields. #683 advances Ledger readiness expectations to v31 and TenantDirectory lifecycle expectations. Compose assertions against the actual final schema and migration set; no schema number may be inferred from either PR in isolation. |
| 5 | `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-tenant-scope-migration.test.js` | 8 (98/8) | 8 (8/8) | #603 adds v24 migration behavior including stale/non-claimable candidate cleanup. #683 updates migration test expectations from v28 to v31. The migration behaviors and version assertions need a single ordered migration lineage; do not merge by textual version substitution alone. |
| 6 | `cloud-engineering-connector/orchestrator-ledger.js` | 33 (426/60) | 18 (818/11) | #603 adds execution-start reservation/claim-candidate and lease/membership integrity paths. #683 adds Registry admission linkage, immutable admission receipt fields, keyset policy/proof validation and additional admission transitions. These are complementary but high-risk state-machine changes. Require a function-level merge map, SQL transaction/invariant review, and combined regression suite before integration. |
| 7 | `cloud-engineering-connector/orchestrator-worker-identity.js` | 2 (7/7) | 1 (1/1) | #603 changes canonical key ordering and adds operation-specific claim key sets/operations. #683 expands the allowed agent operation set for Registry/lease/membership operations. Preserve canonical ordering and exact operation/claim allowlists; test unknown operation, extra claim, wrong principal, and cross-tenant scope. |
| 8 | `cloud-engineering-connector/package.json` | 1 (1/1) | 1 (4/2) | #603 adjusts the `check` script; #683 expands the test command with dedicated Platform Admission Signer and Scheduler Vitest suites and updates check configuration. Retain the complete test graph and verify lockfile/package scripts against the final dependency tree. |
| 9 | `cloud-engineering-connector/platform-admission-scheduler/cloudflare-test/intent-queue.test.js` | 1 (152/0) | 1 (377/0) | #603 adds expired-lease protections for processing/reconciliation writes. #683 adds a broad durable queue test file for admission completion evidence and queue semantics. The suites are additive in intent; the combined queue contract must retain lease-expiry fencing and reject stale token writes. |
| 10 | `cloud-engineering-connector/platform-admission-scheduler/worker.js` | 12 (66/25) | 1 (1311/0) | #603 hardens lease-token/expiry predicates and moves uncertain expired Grant outcomes to UNKNOWN rather than replaying automatically. #683 introduces the full Scheduler/AdmissionIntentQueue worker implementation and Registry-linked admission flow. #683 is the larger implementation baseline, but its final queue/worker must be explicitly checked for every #603 lease-expiry and UNKNOWN-state invariant; tests must cover lost response, expired lease, stale token and no unsafe replay. |
| 11 | `cloud-engineering-connector/platform-admission-signer/cloudflare-test/issuance-registry.test.js` | 1 (2/2) | 1 (262/0) | #603 changes expiry test timing to avoid a near-boundary one-second fixture. #683 adds a durable issuance-registry test suite. Keep robust non-boundary expiry fixtures and add exact boundary, replay and idempotency cases; this test-only overlap does not establish signer behavior equivalence. |
| 12 | `cloud-engineering-connector/test/platform-admission-scheduler.test.js` | 5 (82/6) | 1 (1003/0) | #603 adds UNKNOWN-intent reconciliation and evidence-state tests. #683 adds broad Scheduler admission, Registry linkage and proof propagation tests. Preserve both UNKNOWN recovery semantics and Registry admission coverage; a passing isolated suite is not proof of their combined interaction. |
| 13 | `cloud-engineering-connector/test/worker.test.js` | 1 (1/1) | 3 (135/3) | #603 adjusts an HTTP Accept-header fixture. #683 adds task-submit tool exposure, principal scoping and worker-facing admission tests. Verify protocol/header behavior and ensure task_submit remains admission-only; no test may imply that intent acceptance proves Task execution. |
| 14 | `cloud-engineering-connector/worker.js` | 2 (3/1) | 7 (150/2) | #603 wires the Platform Executor Gateway route and request normalization. #683 adds authenticated `task_submit` and tenant-control handling. These are separate tool/route responsibilities. Preserve both only through an explicit dispatch composition and test route authorization, tool allowlists, rate limits, tenant scope and the admission-only response contract. |

## 2A. Function-level composition map — exact source snapshots

**Source snapshots (read-only):**
- PR #603 HEAD `8e1776aac0cf2fc9649f43b51614e304b355bfe2`, base `30f67e0d8fc0e48d398fa46fbc3b6a5e70e78b27`.
- PR #683 HEAD `8440c484f0e7f3ed599561228c6209e50be4477d`, base `d6997b6c728af3c21d1c2b41928575d64ecc8122`.
- Current validated Phase 02 candidate stack is #708 → #711 → #712, not either #603/#683 branch.
- File blob IDs below identify the exact source snapshots inspected; they are not current production artifacts.

| Surface | PR #603 exact symbols / blob | PR #683 exact symbols / blob | Composition rule |
|---|---|---|---|
| Ledger execution-start and lease fencing | `recordExecutionStartFenceInTransaction`, `fencePreparedExecutionStartAttemptInTransaction`, `transitionExecutionStartAttemptInTransaction`, `syncClaimCandidateInTransaction`, `reconcileClaimCandidatesInBoundedBatch`, `pruneConsumedReconciliationEvidenceInTransaction`; class methods `claimTask`, `renewLease`, `releaseLease`. Blob `47b94988bd86515ea5f1caf6bf4db6739a689078`. | The same execution-start helper family exists in the later branch with different line offsets and surrounding state machine; adds `consumeReviewerAssertion`, `completionReviewReceiptFromRow`, `hasRegistryTerminalizationBinding`, and `prepareRegistryClaimForAdmission`; reworks `claimTask`, `advanceAgentRound`, and `releaseLease`. Blob `07ec71bafba419826dc1a02163016538e85532f5`. | Treat #683 as the Registry-aware candidate baseline. Preserve #603's exact lease-generation, preflight snapshot, stale-attempt fencing and bounded reconciliation invariants by porting assertions/tests into #683's final methods. Do not copy entire methods or schema numbers across branches. |
| Scheduler queue and Registry/Directory flow | `validateIntent`, `createPlatformSchedulerAssertion`, `verifyIntake`, `queueStub`, `processIntent`; queue lease-token/expiry and UNKNOWN recovery. Blob `a7450221bebc22707f9b1d86877bf06663f9859f`. | `validateLedgerAdmissionResult`, `buildAdmissionExpected`, `prepareRegistryClaimForAdmission`, `registryAdmissionFromClaim`, `postDirectoryAdmissionRoute`, `validateRegistryPreparation`, `validateRegistryReservation`, `validateDirectoryAuthorization`, `verifyStoredAdmissionProofs`, `processIntent`. Blob `a1a0f81492fb0b70fa69e59700f60d1cbdc4f758`. | #683 is the expanded admission workflow. Its queue must retain #603's expired-lease and stale-token protections, including the rule that uncertain Grant/Directory outcomes become UNKNOWN and are reconciled rather than blindly replayed. |
| Worker request surface | Adds the Platform Executor Gateway route to `worker.js`; worker blob `4669acddee86127895b6db1bbdaf1dfbf1a8a2d7`. | Adds authenticated `task_submit` via `submitTask` and tenant-directory control via `handleTenantDirectoryControl`; worker blob `d42fb8ab836db6611bb3006374db2303f5907034`. | Keep admission and executor control as distinct routes with distinct authorization scopes. `task_submit` is admission-only; it must never be reported as execution or external-effect proof. |
| Platform Executor Gateway | `authenticateExecutor`, `requireScope`, `requireLease`, `projectExecutorTask`, `projectExecutorState`, `projectExecutorTransition`, `projectExecutorClaim`, `projectExecutorLeaseRenewal`, `projectExecutorLeaseRelease`, `validateEvidence`, `workerAssertion`, `handlePlatformExecutorRequest`. Blob `c92d17e1f5bfc24d63c27b8a446dd1dcfeae5617`. | No `platform-executor-gateway.js` file in the exact #683 changed-file set. | #603 Gateway is a scoped Ledger control API, not a Task runtime. It does not execute code, observe external effects, independently read Artifact bytes, or verify its own result. Keep its VERIFYING/Artifact-verification fail-closed behavior. |
| Schema/migration lineage | The #603 branch's inspected tests target Ledger schema v24. | The #683 branch's inspected tests target Ledger schema v31 and Registry/Directory lifecycle migrations. | Establish one ordered migration chain from the selected base. Never reconcile by textual schema-version replacement; run migration replay, rollback, readiness and old-row preservation tests on one composed tree. |

### Mandatory composition proof before either runtime patch can be accepted

1. Select #683's Registry-aware Scheduler/Directory flow as the candidate integration direction, then compare every #603 lease/fencing invariant against the final #683 Ledger and queue functions.
2. Add joint tests for: expired queue lease plus Registry admission; stale lease token after claim generation advances; Directory reservation response loss; Grant issue response loss; same idempotency key with changed immutable Task snapshot; and retry after UNKNOWN without repeating a possibly committed external side effect.
3. Compose the #603 Gateway route with #683's authenticated worker route only after route-level principal, tenant scope, tool allowlist, rate-limit and capability matrices are explicit. Do not make Gateway a hidden execution path.
4. Run all Node, Durable Object, Signer, Scheduler, Gateway and migration suites on one exact candidate SHA; record the resulting combined tree and workflow run IDs.
5. Keep Artifact Authority, independent Effect Verifier, Terminal Receipt and Directory ACK gates blocked. Neither branch supplies those missing operational authorities.

## 3. Cross-cutting findings

1. **Schema lineage conflict:** #603's inspected Ledger expectations target v24; #683's target v31. The numbers represent different branch histories, not two compatible migrations. A single final migration sequence and readiness contract is required.
2. **Different architectural layers:** #603 contains Executor Gateway integration and execution-start/lease behavior. #683 contains Registry-aware Task Admission, Scheduler, Signer, Directory and immutable admission linkage. Neither PR is a drop-in replacement for the other.
3. **Authority boundary:** `task_submit` proves authenticated asynchronous intent admission only. It must not be represented as Task execution or external-effect proof.
4. **Fail-closed Registry terminalization:** PR #708 currently guards unresolved Registry admission with `DIRECTORY_TERMINAL_ACK_UNIMPLEMENTED`. No shared-path patch justifies bypassing that guard or releasing a Scope Lock.
5. **No integration claim:** This matrix reviews the two PR patches; it does not prove a combined tree, combined CI, production configuration, or deployed behavior.

## 4. Required follow-up before any integration claim

- Build a function-level composition map for `orchestrator-ledger.js`, `platform-admission-scheduler/worker.js`, `orchestrator-worker-identity.js`, and `worker.js`.
- Establish one ordered Ledger/Directory migration lineage with exact schema versions and migration replay/rollback tests.
- Run the full combined Node + Durable Object + Signer + Scheduler suites on one exact candidate SHA.
- Add adversarial cross-feature tests: expired/stale lease + Registry admission, idempotent replay + immutable Task snapshot, signer response loss + UNKNOWN queue recovery, and route authorization + task_submit.
- Keep Registry terminalization fail-closed until a separately authenticated Directory Terminal ACK producer, durable store and independent verifier exist.

## 5. Acceptance

**Hunk inventory:** VERIFIED for all 14 direct shared paths and both exact PR patch snapshots.  
**Semantic integration review:** PARTIALLY VERIFIED; high-risk state-machine composition is not executed.  
**Combined implementation and CI:** UNKNOWN / NOT PRESENT in these two separate draft branches.  
**PR #603 / #683 disposition:** neither is accepted as a wholesale replacement or integrated candidate by this document.


## 6. Supplemental hostile-review findings — migration identity collision and test composition

**Observation date:** 2026-12-17. This section supplements the exact historical PR #603/#683 source snapshots in §§1–3; it does not claim that either branch is the live deployed database lineage.

### 6.1 Migration-ID collision is a hard upgrade blocker

The two branch lineages assign different semantic migrations to the same integer primary-key namespace, including versions 21–24. The #603 v24 migration may return early when a v24 marker already exists, which can skip its one-time stale Claim Candidate cleanup when the marker originated from #683. Conversely, idempotent DDL does not make the shared migration ledger accurately describe both histories. Versions 21–23 also carry divergent meanings.

**Required repair:** before any runtime composition, define immutable collision-free migration identities (or a reviewed linear renumbering plan), inventory both lineages and any deployed markers read-only, and add cross-lineage upgrade tests for both application orders. Tests must cover pre-existing v21/v22/v23/v24 markers from each lineage, stale and claimable Candidates, completion-review tables/receipts, second-boot idempotency, row preservation, and fail-closed handling of unknown identity. Never rewrite an existing marker's meaning in place.

**Deployment rule:** actual deployed Durable Object database provenance is not established by source inspection. Treat it as UNKNOWN and block migration/deployment until read-only lineage evidence exists.

### 6.2 Selected source-level composition rulings

- Ledger authority and Registry-bound admission: retain #683 semantics; do not transplant #603 Ledger wholesale.
- Execution Permit and Worker Identity: retain #683's bounded verify-only key lifecycle, lease-renewal permit schema, canonical claim ordering and Registry-specific operations.
- #603 Gateway: candidate selected-hunk integration only. It is a scoped Ledger control API, not an external Task runtime, Artifact verifier, or independent effect observer. Preserve its fail-closed VERIFYING behavior.
- Worker route composition: keep task_submit admission-only and distinct from Executor control. No implicit route or caller-supplied environment fallback.
- Lease/JTI/reservation consumption must be enforced atomically by the Ledger in the same transaction as the Lease mutation; stateless signature verification alone is not replay protection.
- All remaining 41-path inventory rows and all callers/cross-service contracts not explicitly inspected remain UNINSPECTED. The 14 direct shared-path hunk inventory is a different, narrower comparison and must not be conflated with the 41-path cross-branch audit.

### 6.3 Exact-head security scan, separate from runtime integration

The consolidated PR #715 HEAD d73cbd3bd9fdb0a9d0210e25688094844b6ecbe5 passed Full History Secret Scan run 49941727484: Git object audit reported 10,250 reachable commits and 238 merges; the merge-resolution scan covered all 237 eligible two-parent merges (covered=238, unsupported=0, unscanned=0; one octopus merge was conservatively scanned first-parent); Gitleaks v8.30.1 reported 9,905 commits scanned (~33.27 MB) and found no leaks in the scanned set. The Git object audit reported 10,250 reachable commits and 238 merge commits, implying 10,012 non-merge commits; the 107-commit difference from the reported Gitleaks count is unexplained by the safe summary evidence. The workflow run succeeded, but full-history coverage is NOT QUALIFIED until the count/scope discrepancy is reconciled. Allowlist necessity remains UNKNOWN / NOT RUN because the independent full-coordinate oracle and reviewed 16-scan legacy matrix are not implemented.

This scan is security evidence only. It does not qualify migration safety, combined runtime behavior, deployed bindings, external Task effects, Artifact Authority, or independent verification.

**Disposition:** PR #603/#683 composition remains BLOCKED; Phase 03 remains NOT ACCEPTED; Phase 04 remains NO-GO. No runtime source, migration, Wrangler binding, credential, Main/default branch, Production or deployed resource was changed by this supplemental review.
