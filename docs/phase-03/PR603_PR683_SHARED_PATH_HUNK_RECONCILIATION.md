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
