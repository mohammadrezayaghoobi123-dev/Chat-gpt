# Execution Start Reservation Implementation Plan

> **For agentic workers:** Use the host's available task-by-task implementation workflow. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Close the Ledger Task Admission P1 by making a current TenantDirectory decision at a durable Start Reservation boundary and requiring a one-time, task/worker/generation-bound permit before Lease assignment.

**Architecture:** TenantDirectory remains the single authority for membership, policy and Start Reservation. The Ledger first prepares a stable request, asks TenantDirectory to commit the reservation, then verifies and consumes a signed Start Permit in its own SQLite transaction while assigning the Lease. The two Durable Objects do not share an ACID transaction; the stable reservation ID and one-time permit/Lease records provide idempotent recovery.

**Tech Stack:** Cloudflare Durable Objects + SQLite, JavaScript ES modules, WebCrypto Ed25519, Workers Service Bindings, Vitest with cloudflare:test, GitHub Actions.

## Superseding scope amendment — 2026-12-06

OpenClaw and all external agent-runtime integration are excluded from this project's current architecture, dependency chain, acceptance criteria, and release gates. This plan covers only the repository's authenticated Executor Gateway, Orchestrator Ledger, TenantDirectory, and isolated signer boundaries. The earlier references to OpenClaw in this historical plan are superseded; no such integration is required or a blocker. Reintroduction requires a separate explicit architecture decision.

## Scheduler source update — 2026-12-06

The earlier dated statements below that no scheduled() entry point exists are historical and superseded by PR #603. The current branch includes a separate platform-admission-scheduler Worker with a scheduled(controller, env) handler, a one-minute Wrangler Cron trigger, and an internal intake route that only enqueues intents. The scheduled processing path creates the scheduler assertion and calls Ledger admission/reconciliation through the internal Durable Object binding. This is source-level provenance evidence only; live Cron dispatch, service bindings, Ledger/TenantDirectory namespaces, and Staging acceptance remain UNKNOWN until separately approved runtime verification.


## Global Constraints

- Owner-approved semantics: revocation before durable Start Reservation blocks execution; after reservation, no absolute external-side-effect cancellation is claimed.
- TenantDirectory alone owns membership/policy decisions and Start Reservation.
- OrchestratorLedger alone owns Task/Lease state and one-time permit consumption.
- Never call another Durable Object while holding a transactionSync transaction.
- Never claim cross-DO ACID or exactly-once external side effects.
- A stable startReservationId is reused after uncertain RPC outcomes.
- No permit may be minted from caller-supplied public keys or caller-supplied unverified claims.
- Legacy v15 receipts without action/resource binding remain non-executable; do not backfill policy metadata.
- No merge, deployment, secret creation, binding mutation, namespace creation, Cron activation, Staging or Production change is part of this plan.
- Keep PR #557 Draft until every source and security gate is closed.

---

### Task 1: Version the Admission scope so execution can be revalidated

**Files:**
- Modify: cloud-engineering-connector/orchestrator-admission.js
- Modify: cloud-engineering-connector/orchestrator-ledger.js
- Modify: cloud-engineering-connector/cloudflare-test/task-admission-test-helper.js
- Test: cloud-engineering-connector/cloudflare-test/orchestrator-ledger-admission.test.js

**Interfaces:**
- Admission Grant claims add exact action and resourceDigest fields.
- Ledger receipt projection stores these fields as nullable/empty for legacy schema rows; newly admitted rows must provide valid values.
- taskAdmissionReceiptFromRow() exposes only the persisted non-secret authorization snapshot to internal code.

- [ ] Add failing tests for exact action/resource binding, altered action/resource rejection, and no fabricated metadata for existing v15 rows.
- [ ] Run the focused Admission test and confirm failure is caused by absent action/resource binding.
- [x] Update canonical claim-key validation, signing, verification and receipt INSERT mapping; keep exact claim-key checks and secret-field rejection.
- [x] Add an additive v16 migration with marker check before one-time effects; new columns have a fail-closed legacy representation and no historical backfill.
- [x] Run focused tests and the migration test; existing v15 data remains unchanged while new admissions persist exact policy scope.
- [x] Run affected idempotency and tenant-scope migration tests.

### Task 2: Add TenantDirectory's immutable reservation authority

**Files:**
- Modify: cloud-engineering-connector/identity/tenant-directory.js
- Modify: cloud-engineering-connector/identity/tenant-directory-adapter.js
- Modify: cloud-engineering-connector/orchestrator-worker-identity.js
- Test: cloud-engineering-connector/cloudflare-test/tenant-directory-execution-start.test.js
- Test: cloud-engineering-connector/cloudflare-test/tenant-directory.test.js

**Interfaces:**
- TenantDirectory.reserveExecutionStart(input) consumes a Tenant/Project/Task-scoped internal Ledger assertion and the stored Admission snapshot.
- The result is a stable reservation record with startReservationId, request digest, admission JTI, Task version/state, executor and expected Lease Generation.
- createTenantDirectoryAdapters(...) exposes a Tenant-scoped executionStartStore.reserveExecutionStart(input) adapter only.

- [ ] Add RED tests for revocation-before-reservation, policy-epoch change-before-reservation, exact replay, request substitution, executor substitution and duplicate Task/Generation.
- [ ] Prove the tests fail because the reservation method/table does not exist, not because of setup or import errors.
- [x] Add a marker-guarded TenantDirectory schema migration; create an append-only reservation table with uniqueness on reservation ID and Task/Lease Generation.
- [x] Implement the reservation method: verify internal Ledger assertion; in one synchronous transaction read current membership and selected rule; compare membership ID/version, policy epoch/rule version/decision/action/resource to the Admission snapshot; insert the immutable reservation.
- [x] Ensure revokeMembership() and reservation insertion serialize on the same Directory transaction boundary; do not change the existing revoke/epoch atomicity.
- [x] Prove revoke-first ordering: membership revocation commits first, then reservation is denied without a reservation row.
- [x] Prove reserve-first ordering: the immutable reservation commits first, then revocation commits, and an exact retry reuses that reservation without creating a second row.
- [x] Verify exact reservation replay returns the same reservation ID and request digest.
- [ ] Verify explicit rollback injection and schema reconstruction for the reservation table.
- [x] Verify current TenantDirectory tests remain green.

### Task 3: Define and verify the signed Start Permit

**Files:**
- Create: cloud-engineering-connector/orchestrator-execution-permit.js
- Create: cloud-engineering-connector/cloudflare-test/orchestrator-execution-permit.test.js
- Reuse selectively: the isolated signer Worker source and tests from the historical hybrid-admission branch, after checking every copied file against current main.
- Modify: cloud-engineering-connector/identity/tenant-directory.js
- Modify: cloud-engineering-connector/wrangler.toml

**Interfaces:**
- verifyExecutionStartPermit(publicKeySet, permit, expected) verifies canonical claims, Ed25519 signature, issuer, audience, JTI, validity window, task digest, receipt JTI, principal, membership/policy snapshot, Task version/state, executor, reservation ID and expected Lease Generation.
- The public key is resolved from the trusted per-tenant signer/Directory metadata; it is never accepted from the permit as the trust root.
- A missing signer binding, missing key, unknown key ID, invalid signature or expired permit fails closed.
- The signer is a separated Worker with encrypted tenant-key envelopes, not an HSM/KMS. No master key or private signing material is added to the application Worker or TenantDirectory.

- [ ] Add RED tests for valid signature, altered claim, malformed canonical payload, wrong issuer/audience, tenant/project/task substitution, wrong executor/generation, expired permit, unknown key and replay identity.
- [ ] Confirm the focused tests fail only because the verifier/module is absent.
- [x] Implement the minimal canonical Ed25519 verifier and trusted key lookup; use the isolated signer boundary without copying the divergent PR #425 implementation wholesale.
- [x] Test signer-unavailable and missing trusted-key behavior as fail-closed; do not create or deploy the secret.
- [x] Run signer and verifier tests on the exact Workers runtime.

### Task 4: Make Ledger Claim a two-phase, idempotent reservation protocol

**Files:**
- Modify: cloud-engineering-connector/orchestrator-ledger.js
- Modify: cloud-engineering-connector/orchestrator-worker-identity.js
- Modify: cloud-engineering-connector/cloudflare-test/task-admission-test-helper.js
- Modify claim fixtures in:
  - cloud-engineering-connector/cloudflare-test/orchestrator-ledger-claim-candidate-lease-lifecycle.test.js
  - cloud-engineering-connector/cloudflare-test/orchestrator-ledger-eviction-recovery.test.js
  - cloud-engineering-connector/cloudflare-test/orchestrator-ledger-lease-renewal-eligibility.test.js
  - cloud-engineering-connector/cloudflare-test/orchestrator-ledger-lease-concurrency-recovery.test.js
  - cloud-engineering-connector/cloudflare-test/orchestrator-ledger-reconciliation-evidence.test.js
  - cloud-engineering-connector/cloudflare-test/orchestrator-ledger-admission.test.js

**Interfaces:**
- `claimTask({ workerId, workerAssertion, claimOperationId, leaseMs, now, taskId?, tenantId, projectId, reconciliationEvidence? })` is the only Lease-start entry point. The caller generates one stable `claimOperationId` per logical claim and reuses it only for acknowledgement retries. The ID is bound into the signed Worker assertion, TenantDirectory reservation digest, Start Permit and immutable Ledger receipt. It obtains the Start Permit only through the authenticated TenantDirectory binding; callers cannot supply a Permit, public key, or trust metadata.
- The Ledger creates a task/worker/generation/claim-operation-scoped internal assertion and calls TenantDirectory before opening its final SQLite transaction.
- The Ledger consumes Permit JTI and reservation ID in the same transaction as Worker assertion consumption and Lease assignment.
- The Lease stores start_reservation_id and execution_permit_jti; only the same `claimOperationId` may replay its committed result. A distinct concurrent operation ID cannot inherit that success or a new Lease generation.

- [x] Add tests for missing/invalid Permit, stale Task/Lease snapshots, changed Lease Generation, competing Worker, cross-Task Permit replay and idempotent post-commit retry. Exact-head tests verify rejection occurs before Lease/Assertion consumption and an exact retry can recover the same reservation.
- [ ] Add a failure-injection test proving a SQLite abort rolls back the consumed permit, assertion and Lease together.
- [x] Implement the preflight / Directory reservation / Ledger finalization sequence. No external Durable Object call occurs inside transactionSync.
- [x] Re-read Task, Receipt and Lease inside the final transaction and compare against the preflight/permit claims before consuming any one-time evidence.
- [x] Adapt existing claim fixtures to obtain a genuine TenantDirectory reservation and test permit; do not weaken Lease or reconciliation assertions.
- [x] Prove reservation reuse after Ledger eviction following a local transaction abort; prove a lost Ledger acknowledgement returns the same committed Lease result.
- [x] Run all affected Lease, Candidate, Reconciliation, Admission and Outbox tests.

### Task 5: Independent hostile integration verification

**Files:**
- Review all changed source/test files.
- Modify: docs/superpowers/specs/2026-12-03-execution-start-revocation-contract.md only if verified implementation facts change.

- [x] Verify both deterministic revocation/reservation orderings using real SQLite-backed TenantDirectory objects and the Ledger's revocation-before-claim integration test.
- [x] Verify no cross-tenant, cross-project, task, digest, executor, generation, permit or reservation substitution.
- [x] Verify exact idempotent retry after commit and eviction/reconstruction after Directory reservation.
- [x] Verify signer outage, refusal of silent replacement after key retirement, and rejection of a Permit signed with a key revoked during the Signer RPC.
- [ ] Verify alarm-driven recovery behavior for durable PREPARED execution-start attempts. Current source inspection found no Ledger `setAlarm`/`alarm()` handler for this attempt lifecycle; recovery is currently via explicit subsequent Claim/Retry.
- [ ] Implement and test authenticated tenant signing-key creation/rotation/verify-only/revocation APIs, including idempotent recovery and overlapping rotations.
- [x] Run Node and Durable Object test suites, npm audit, JavaScript syntax and Wrangler configuration checks from cloud-engineering-connector.
- [x] Run exact-head Full History Secret Scan and inspect the complete run result. Gitleaks reported no leaks; allowlist-necessity proof remains UNKNOWN / NOT RUN.
- [x] Re-read the exact PR head, changed file list, commit history, CI jobs and logs. Keep unknown evidence classified as UNKNOWN.
- [x] Keep PR #557 Draft and all live execution paths disabled until every release gate and separate Staging approval is complete.

## Open operational gates

The user-approved revocation semantics are not an open decision. The remaining gates are evidence and operations: the signer service/binding/key custody is not live-verified; the current live inventory does not establish Ledger/TenantDirectory namespaces; v15 legacy quarantine needs a backup/recovery rehearsal; and Staging/Production have not been approved or changed.
 
## Exact-head implementation and verification update — 2026-12-03

Reviewed candidate HEAD: `6a92ac62828827d33654cbc25298694384d278ab`.

- Cloud Engineering Connector CI: PASS; 31 test files and 250/250 tests passed.
- Full History Secret Scan: PASS for PR diff, fetched refs/reachable commits and two-parent merge-resolution diffs. The independent historical allowlist-necessity proof remains UNKNOWN / NOT RUN; no blanket exception-necessity claim is made.
- Post-deploy Staging smoke: SKIPPED; no deployment occurred.
- Claim-operation identity is now part of the signed assertion, reservation digest, Start Permit claims and Ledger receipt. Same-operation acknowledgement retries may replay; distinct concurrent operations must not inherit another operation's success.
- The Ledger stores consumed Permit and reconciliation timestamps consistently in milliseconds. Schema v17 fences legacy active Leases without fabricating Start Permit receipts.

### Still open — do not mark complete

1. A verified, authorized TenantDirectory execution-key lifecycle API and tests for rotation, verify-only, revocation, and recovery are not implemented. Current fail-closed guards reject retired keys and stale in-flight signatures, but Schema transition constraints and regression tests alone are not a lifecycle workflow.
2. The deterministic revoke-first/reserve-first orderings, signer outage, and in-flight key-retirement interleaving are now separately tested. Alarm recovery and a broader authenticated key-rotation/revocation lifecycle matrix remain incomplete.
3. Full-history allowlist-necessity proof remains UNKNOWN / NOT RUN.
4. Live Cloudflare inventory has no OrchestratorLedger/TenantDirectory namespaces and no Admission Signer Workers. Candidate Wrangler bindings are not live-runtime evidence.
5. The Worker has no scheduled() entry point; Scheduler event provenance is not established.
6. v15/v16 legacy data quarantine still requires a backup/restore and migration-recovery rehearsal before any live binding/namespace change.
7. Staging acceptance and Production approval are absent. No external agent runtime integration is part of the current project scope.

The checked implementation/test tasks above are source/CI milestones only; none is a Staging or Production release approval.


## Stale-reservation fencing and recovery — 2026-12-03 (Schema v19)

The current Ledger implementation adds an append-only fence event when a Directory reservation can no longer be finalized against the Ledger's current Task, Admission Receipt, or Lease snapshot.

- [x] Add a real Durable Object test that mutates the Task after Directory reservation and proves the original generation is fenced, the old logical operation remains stale, and a new claim obtains the next generation.
- [x] Add a real Durable Object test that changes the Lease generation after Directory reservation and proves the stale claim is fenced and the next generation can be claimed.
- [x] Add Ledger schema v19 append-only fence events with unique reservation ID, Task/tenant/project/generation, and claim-operation identity; reject UPDATE and DELETE.
- [x] Include the fence table in Ledger readiness and schema reconstruction checks.
- [x] Calculate the next Lease Generation from the maximum of the current Lease Generation and the latest fenced generation.
- [x] Verify both stale-snapshot recovery tests on exact PR head `2edce8372d06a1c09f5cc90421f808be0bc0c4e4`.
- [x] Verify exact-head CI and Full History Secret Scan.

### Residual crash window — OPEN

The current flow does not persist a Ledger-side claim-attempt intent before calling TenantDirectory. If the Ledger Durable Object is evicted after Directory commits the reservation but before Phase C can write a fence, and the Task changes before the retry, the new snapshot may calculate the already-reserved generation again. Directory's uniqueness boundary correctly rejects the second reservation, but no Ledger fence may exist yet to advance the generation. Add a durable pre-RPC intent and an eviction-after-reservation-plus-Task-change test before claiming crash-complete recovery. The intent must be written before the external RPC, fenced atomically when superseded, and checked by every late finalizer so an older in-flight request cannot commit after a newer attempt supersedes it.


---

## Durable intent, late-response fencing and concurrent replay — 2026-12-03 (Schema v20)

This section supersedes the earlier "Residual crash window" statement above.

### Implemented Ledger intent protocol

Before the external TenantDirectory RPC, OrchestratorLedger now persists a PREPARED execution-start attempt in its own SQLite transaction. The attempt binds the stable reservation ID and request digest to tenant/project/task, claim operation, executor, Lease Generation, and canonical Task, Admission Receipt and Lease snapshot digests.

The attempt table is append-only at the identity level and supports only one-way terminal transitions:

- `PREPARED -> COMMITTED`: in the same Ledger transaction as the Start Receipt, Permit JTI / Worker assertion consumption and Lease assignment.
- `PREPARED -> FENCED`: atomically with an immutable v19 fence event when the Task, Receipt, Lease or expected generation has changed.
- `PREPARED -> REJECTED`: only after a definite authorization-stale result from TenantDirectory.

There is one PREPARED attempt per tenant/project/task/Lease Generation and one logical claim operation per tenant/project. UPDATE/DELETE of attempt identities and DELETE of attempts are blocked by SQLite guards. The next generation is computed from the current Lease and all committed stale-generation fence events.

### Verified adversarial/recovery cases

- [x] Persist the PREPARED intent before the Directory RPC and preserve it across Ledger Durable Object eviction.
- [x] Simulate Directory commit followed by a lost response, mutate the Task, evict Ledger, and recover with generation 2 and a new Directory reservation.
- [x] Verify the original intent becomes FENCED and the recovered intent becomes COMMITTED; the old operation remains stale after recovery.
- [x] Hold an original Directory response after its reservation commits; allow a newer operation to fence the old intent and commit generation 2; release the old response and prove it cannot overwrite the newer Lease or consume its Worker assertion.
- [x] Race two concurrent requests with the same claimOperationId and prove both receive the same committed Lease result (one primary response, one replay), with exactly one Ledger Receipt and one Directory Reservation.
- [x] Preserve the public conflict response for distinct concurrent claim operations; an internal PREPARED collision maps to NO_TASK_AVAILABLE.
- [x] Verify signer outage leaves the same PREPARED intent and immutable Directory reservation recoverable with the same logical operation.
- [x] Re-run schema readiness, legacy migration and tenant/project scope migration tests at schema version 20.

### Exact-head evidence — 2026-12-03

- PR head: `67770b2c28345a4298fb99cdb944650ad1d94021`.
- Cloud Engineering Connector CI run `47096211984`: **SUCCESS**.
  - Node: 220 passed / 0 failed.
  - Vitest: 31 files, 257 passed / 0 failed.
  - npm audit: 0 vulnerabilities reported.
  - JavaScript syntax checks and Wrangler default/Staging dry-runs passed.
  - Post-deploy Staging smoke: SKIPPED; no deployment occurred.
- Full History Secret Scan run `47096212043`: **SUCCESS**; all 12 stages completed, including PR diff, merge-resolution diffs, reachable Git object audit and fetched-ref/reachable-commit scan. The separate historical allowlist-necessity proof remains UNKNOWN / NOT RUN.

### Remaining release gates — OPEN / UNKNOWN

1. Authenticated tenant signing-key rotation, verify-only transition and revocation APIs, including in-flight signing and recovery, remain incomplete. Schema transition constraints are not a complete key lifecycle.
2. The two Directory revocation/reservation orderings have not both been deterministically forced by separate tests. The concurrent race test permits either serialized outcome; it does not prove both orderings independently.
3. Scheduler `ScheduledController` provenance is not established.
4. Retention/archival/cost controls for immutable attempts, reservation/fence records and audit events are not verified.
5. The live Cloudflare account still lacks the source-declared Ledger/Directory namespaces and Admission Signer Workers/bindings. No live resources, Secrets, namespaces or bindings were changed.
6. v15–v20 migration, legacy quarantine, backup/restore and rollback rehearsal have not been performed against live or isolated production-like storage.
7. No Staging deployment/smoke or Production release is approved. The authenticated Executor Gateway is the only in-scope execution boundary.
8. No independent formal review is recorded for PR #557.

Keep PR #557 Open/Draft. Source-level intent/recovery tests and green CI are not Staging acceptance or Production authorization.


## Deterministic revocation ordering and signing-key race guard — 2026-12-03

This update records the verified deterministic TenantDirectory orderings and the signing-key revocation bypass fixes.

### Deterministic authorization ordering
- The revoke-first test commits membership revocation, then calls `reserveExecutionStart`; it verifies `EXECUTION_START_AUTHORIZATION_STALE` and zero reservation rows.
- The reserve-first test commits an immutable reservation, then commits membership revocation, then retries the exact same request. The retry returns the same reservation ID and request digest, issues a fresh short-lived Permit under the still-active signing key, and leaves exactly one reservation row. This is the owner-approved linearization contract; it does not claim that later revocation cancels an already-authorized external side effect.
- The existing concurrent race test remains complementary; it permits either serialized outcome and is not used as a substitute for the two deterministic tests.

### Signing-key revocation defects proven by RED tests
- A tenant with a persisted `revoked` key could previously trigger automatic replacement provisioning during an ordinary claim. The RED test on commit `3460eb62e6a8d00c88fc93f05cacee6bf4f77b3f` showed `permitIssued: true` where the fail-closed contract required no Permit (258 passed / 1 failed).
- The Directory now refuses automatic key provisioning when there is no active key but the tenant has `verify_only` or `revoked` key history. First-time provisioning for a tenant with no prior key history and recovery of a purely `provisioning` key remain available.
- A separate RED test on commit `bb73524a4fbb98356ece9e9c1f27470e0dd6fbd9` proved that a key could be revoked while the Signer RPC was in flight and the stale pre-RPC `active` snapshot was still returned as a Permit (259 passed / 1 failed).
- After the Signer RPC, the Directory now re-reads the exact key row in its local SQLite transaction and requires the same tenant/key, `active` status, Public Key and encrypted envelope before returning the Permit. A key retired during signing produces `EXECUTION_START_SIGNER_UNAVAILABLE` and no Permit.

### Exact-head evidence
- Source/test head: `9b7553b002d4070886d06e956280f468f1c9c0dd`.
- Cloud Engineering Connector CI run `47100809214`: **SUCCESS**.
  - Node: 220 passed / 0 failed.
  - Vitest: 31 files, 260 passed / 0 failed.
  - npm audit: 0 vulnerabilities reported.
  - JavaScript syntax checks and Wrangler default/Staging dry-runs passed.
  - Post-deploy Staging smoke: SKIPPED; no deployment occurred.
- Full History Secret Scan run `47100809340`: **SUCCESS**; all 12 stages completed, including PR diff, two-parent merge-resolution diffs, reachable Git object audit, and fetched-ref/reachable-commit scan.
- Historical Full History allowlist-necessity proof remains **UNKNOWN / NOT RUN**.

### Remaining release gates
1. Authenticated tenant signing-key creation/rotation/verify-only/revocation APIs and their recovery/rotation-idempotency tests remain unimplemented. The current fail-closed guard blocks silent replacement but does not provide key lifecycle management.
2. In-flight signing is checked after the signer response; a full deterministic lifecycle matrix covering rotation, revocation, signer outage, and overlapping rotation operations remains open.
3. Explicit rollback injection and schema reconstruction for Directory reservation/key lifecycle records remain open.
4. Scheduler provenance, retention/archival/cost controls, and migration/backup/restore/rollback rehearsal remain open.
5. The live Cloudflare resources/bindings are still not provisioned or verified. No secret, namespace, binding, Worker, Staging, or Production resource was changed.

**Disposition:** source-level deterministic ordering and key-retirement fail-closed behavior are tested on the exact head; signing-key lifecycle is not release-closed. Keep PR #557 Open/Draft.


## Competing executor and cross-task Permit replay verification — 2026-12-03

### Competing executor boundary
- A Worker with a valid tenant/project/task-scoped Assertion but an identity different from the Task's assigned executor receives `ASSIGNEE_MISMATCH`.
- The regression test verifies the rejection occurs before TenantDirectory reservation, Ledger PREPARED attempt insertion, Start Receipt/Lease writes, or Worker Assertion consumption.
- Test file: `cloudflare-test/orchestrator-ledger-execution-start.test.js`.

### Cross-task Permit replay boundary
- A real Directory Permit successfully used for Task A is deliberately substituted into the Directory response for Task B, while preserving Task B's current reservation metadata.
- Ledger rejects the replayed Permit as `EXECUTION_START_PERMIT_INVALID`; no Task B Lease/Start Receipt is created and its Worker Assertion remains unconsumed.
- The Task B Ledger attempt remains PREPARED and the immutable Directory reservation remains. An exact Retry of the same Task B logical operation obtains a fresh Permit from the same reservation and commits Lease Generation 1; the Permit JTI differs from Task A's.
- This verifies a replayed signed token cannot authorize a different Task/reservation and that an invalid permit response does not consume the logical claim or strand the stable reservation.

### Exact-head evidence
- Source/test head: `7d047a8a5cd842f8227588091a6021eb6525360d`.
- Cloud Engineering Connector CI run `47102139486`: **SUCCESS** — 220 Node tests; 31 Vitest files / 262 tests; npm audit 0 vulnerabilities; syntax and Wrangler default/Staging dry-runs succeeded. Post-deploy Staging smoke was **SKIPPED**.
- Full History Secret Scan run `47102139448`: **SUCCESS** — all 12 stages completed, including PR diff, merge-resolution diffs, reachable Git object audit, and fetched-ref/reachable-commit scan.
- Historical Full History allowlist-necessity proof remains **UNKNOWN / NOT RUN**.

### Remaining open tests and release gates
1. Authenticated tenant signing-key lifecycle APIs (create/rotate/verify-only/revoke), idempotent recovery, overlapping rotation, and key lifecycle rollback remain unimplemented.
2. Alarm-based recovery for durable PREPARED execution-start attempts remains to be verified.
3. Scheduler provenance, retention/archival/cost controls, backup/restore/rollback rehearsal, live Cloudflare namespace/binding provisioning, and separately approved Staging acceptance remain open.
4. No independent formal review is recorded; the historical allowlist-necessity proof remains UNKNOWN / NOT RUN.

**Disposition:** competing executor and cross-task Permit replay boundaries are source-tested; keep PR #557 Open/Draft.


## Current exact-head replay and executor verification — 2026-12-03

### Additional adversarial tests
- A valid but non-assigned Worker is rejected as `ASSIGNEE_MISMATCH` before any Directory reservation, Ledger PREPARED attempt, Lease/Start Receipt write, or Worker Assertion consumption.
- A signed Start Permit from Task A is deliberately substituted into the Directory response for Task B. Ledger rejects it as `EXECUTION_START_PERMIT_INVALID`; no Task B Lease is written and its Worker Assertion remains unconsumed.
- The Task B PREPARED intent and immutable Directory reservation remain recoverable. Retrying the same logical operation obtains a fresh Permit for the same reservation and commits generation 1; the Permit JTI is distinct from Task A's.
- Alarm audit: the Ledger source currently exposes no `setAlarm` or `alarm()` handler for PREPARED execution-start intents. Claim/Retry recovery is tested; automatic Alarm-driven recovery is not implemented or tested.

### Exact-head evidence
- Exact documentation/test head: `f4bb84746c6f4e8b7e41be1956b557587007dab1`.
- Current source/test implementation is unchanged from the tested code head; intervening commits update only the English plan and contract.
- Cloud Engineering Connector CI run `47102512041`: **SUCCESS** — 220 Node tests / 0 failed; 31 Vitest files / 262 tests / 0 failed; npm audit 0 vulnerabilities; syntax checks and Wrangler default/Staging dry-runs passed. Post-deploy Staging smoke: **SKIPPED**.
- Full History Secret Scan run `47102512062`: **SUCCESS** — all 12 stages passed, including PR diff, two-parent merge-resolution diffs, reachable Git object audit, and fetched-ref/reachable-commit scan.
- Historical Full History allowlist-necessity proof remains **UNKNOWN / NOT RUN**.

### Open release gates
1. Authenticated tenant signing-key creation/rotation/verify-only/revocation APIs, idempotent recovery and overlapping rotations remain incomplete; fail-closed guards do not replace the lifecycle API.
2. Alarm-driven recovery of PREPARED execution-start attempts remains unimplemented/unverified.
3. Scheduler provenance, append-only record retention/archival/cost controls, and migration/backup/restore/rollback rehearsal remain open.
4. Live Cloudflare binding/namespace provisioning and separately approved Staging smoke remain open. No live Cloudflare resource or secret was changed.
5. Formal independent review remains absent; historical allowlist-necessity proof remains UNKNOWN / NOT RUN.

**Disposition:** exact-head source CI and Full History scan pass; replay/competing-executor checks are now tested; PR #557 remains Open/Draft and is not release-closed.
