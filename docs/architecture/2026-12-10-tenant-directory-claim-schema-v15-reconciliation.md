# TenantDirectory Registry Claim Schema v15 Reconciliation Contract

**Status:** Schema v15 reconciliation is implemented on PR #634; additive schema v16 records explicit claim-event provenance and immutable post-quarantine observation snapshots. INT-01A remains unaccepted pending exact-head CI, Sonar, and migration hostile-matrix closure  
**Date:** 2026-12-10  
**Scope:** TenantDirectory Registry Outbox claim evidence and forward-only reconciliation from the incompatible v14 candidates in PR #618 and PR #631  
**Safety:** Source-code and test changes only. No live Durable Object migration, merge, deployment, or staging execution is authorized by this document.

## 1. Decision

Schema v14 is not a stable integration boundary. PR #618 and PR #631 both use migration version 14 while persisting materially different claim contracts. The canonical integration target is therefore **Schema v15**, not a cherry-pick or merge of either v14 implementation.

Schema v15 also records a PRE_QUARANTINE snapshot in the same migration transaction before clearing an unverifiable lease. Schema v16 is a separate additive evidence-hardening migration that adds provenance_status and post-quarantine observation snapshots for legacy v15-quarantined rows that have no recoverable pre-transition image. Neither version may infer compatibility from the migration ledger alone.

The canonical claim policy is **fail closed on lease expiry**. Expiry is an ambiguous delivery outcome, not proof that the prior worker did nothing. A new generation may be issued only after authoritative reconciliation proves the previous generation cannot still deliver or mutate the admitted Task. Until that proof exists, the outbox remains non-dispatchable in `UNKNOWN` or `OPERATOR_HOLD`. This intentionally selects PR #631's conservative expiry posture over PR #618's automatic expired-lease reclaim.

## 2. Source evidence and incompatibility

Inspected sources:

- PR #618 branch `feature/tenant-registry-v1-core-20261208`, HEAD `448777ab6a713f9b83720258a985c82f0daec329`; TenantDirectory source blob `62c38ab966d17392fdbdd259864644ce9ca584de`.
- PR #631 candidate commit `d4d2e4e05c677edfc99714447d3d2d51ddb257ed`; TenantDirectory source blob `fab52812f628d3f1fc0f277dceb8f50a2cd3ae4c`.

| Contract surface | PR #618 v14 | PR #631 v14 | Canonical v15 |
|---|---|---|---|
| Outbox claim identity | request ID + fixed principal | request ID + request digest + assertion JTI | all four fields |
| Durable per-generation evidence | dedicated append-only claim-event table | general Directory audit event + outbox fields | dedicated append-only claim-event table |
| Principal provenance | persisted fixed `orchestrator-ledger` | assertion subject verified but not persisted in matching outbox field | persist exact verified principal; enforce configured service principal |
| Assertion replay fence | not persisted as outbox JTI | JTI persisted and unique | JTI persisted and unique |
| Expired lease | may be reclaimed with next generation | fail closed pending reconciliation | fail closed pending authoritative reconciliation |

The two v14 shapes cannot be treated as interchangeable. Reusing migration number 14 would permit false-positive schema readiness and can leave required columns, indexes, triggers, or audit evidence absent.

## 3. Canonical v15 data contract

### 3.1 Outbox current-claim fields

The outbox row must persist:

- `claim_request_id`: stable idempotency key for one claim generation.
- `claim_request_digest`: SHA-256 digest currently supplied as `input.requestDigest` and bound to the verified Registry operation payload/permit. It is **not** a digest of the complete claim RPC envelope. Do not describe or consume it as the latter until a separate canonical claim-envelope digest is specified, computed, signed, and verified end-to-end.
- `claim_assertion_jti`: unique assertion identifier; never reusable across outboxes or generations.
- `claim_principal`: exact verified service principal; current allowed service principal is `orchestrator-ledger`.
- `claim_generation`: monotonic generation, incremented exactly once for a newly authorized claim.
- `attempt_count`: monotonic attempt count, incremented exactly once with the generation.
- `lease_until`: server-derived expiry; never caller-controlled.

The signed claim scope must bind tenant, project, task, environment, operation ID, outbox ID, attempt number, request digest, claim request ID, principal, and bounded lease duration. The Task execution/review lease generation is a different domain and must never be copied into or compared as Registry claim generation.

### 3.2 Append-only claim event

A dedicated append-only event records, at minimum:

- event ID, outbox ID, operation ID, tenant ID, environment. Project/task scope is currently reachable through the immutable operation row; dedicated `project_id`/`task_id` columns are not present in the current event table implementation and must not be claimed as directly persisted there;
- attempt number, request digest, claim request ID, assertion JTI, verified principal;
- claim generation, lease expiry, event type, creation time;
- evidence provenance/version for migrated historical records.

New v15 claim events require complete provenance. Database triggers must reject updates and deletes, enforce uniqueness by `(outbox_id, claim_generation)`, `(outbox_id, claim_request_id)`, and assertion JTI, and verify that the inserted event exactly matches the current LEASED outbox row and immutable operation/attempt records.

Historical rows whose provenance is incomplete are marked LEGACY_UNVERIFIED by schema v16. Existing v15 events are promoted to VERIFIED_V16 only when the persisted principal, JTI, request digest, and immutable operation/attempt scope all validate; events that fail any condition remain LEGACY_UNVERIFIED. New claim events written after v16 are marked VERIFIED_V16, and the v16 insert guard rejects any new event lacking that classification. Migration must not invent a principal, JTI, digest, or signed assertion.

## 4. Forward-only migration from known v14 shapes

The v15 migration must inspect actual SQLite schema objects and columns; the migration ledger version alone is insufficient.

### 4.1 Accepted source shapes

1. **PR #618 v14 shape:** outbox contains `claim_request_id` and `claim_principal`; dedicated claim-event table exists, with request digest evidence; assertion JTI is not durably bound as required by v15.
2. **PR #631 v14 shape:** outbox contains `claim_request_id`, `claim_request_digest`, and `claim_assertion_jti`; dedicated per-generation claim-event table and persisted principal contract are absent.
3. **Partial/unknown shape:** any mixed, missing, malformed, contradictory, or unrecognized set of columns, indexes, triggers, migration rows, or event-table definitions.

### 4.2 Migration algorithm

The implementation must execute schema inspection and migration under one supported atomic migration boundary and be restart-safe:

1. Read the migration ledger and inspect `PRAGMA table_info`, indexes, and trigger definitions for every affected table.
2. Classify the source as fresh/pre-v14, known PR #618-v14, known PR #631-v14, already canonical v15, or unknown/partial. Reject unknown/partial states without marking v15 applied.
3. Preserve all existing claim rows and audit events. Do not drop or rewrite historical evidence.
4. Normalize the outbox to all v15 fields and create/normalize the dedicated append-only event table and its unique indexes/guards.
5. For PR #618 historical events, preserve existing principal and request-digest evidence; set missing JTI/provenance metadata to an explicit legacy-unverified value, never synthesize it.
6. For PR #631 rows, preserve request digest and JTI. Since persisted principal and append-only per-generation evidence are absent, do not assert that a historical row is fully verified. Preserve the source audit linkage and mark the imported evidence legacy/unverified.
Schema v15 quarantines every pre-v15 LEASED row whose full v15 provenance cannot be proven. Before mutation, it persists an immutable PRE_QUARANTINE snapshot containing the observed source columns, outbox row values, and linked historical claim-event evidence in the same transaction. Schema v16 adds a POST_QUARANTINE_OBSERVATION snapshot for v15-quarantined rows whose original pre-transition state was already cleared before v16 existed. The fidelity distinction is explicit; a post-quarantine observation is never presented as the original lease image.
8. Rebuild/replace transition guards only within the migration transaction; install the complete v15 guards before committing the v15 migration marker.
9. Re-read the schema, indexes, triggers, event evidence, migration ledger, and quarantined-row invariants before committing. Any mismatch aborts the transaction.
10. On restart, recognize a fully completed v15 shape and return idempotently; reject a partial migration rather than attempting an unsafe best-effort repair.

The exact SQLite/Durable Object transaction primitive and DDL ordering must be proven against the actual Cloudflare SQLite runtime before implementation. If the required migration cannot be made atomic in that runtime, stop and split the migration into explicit resumable phases with a durable migration journal and fail-closed admission gate; do not claim atomicity based on local assumptions.

## 5. Runtime claim and expiry rules

- A new claim is permitted only from `READY`, after validating all immutable scope fields, signed assertion, request digest, principal, JTI uniqueness, attempt limit, and server-derived lease bounds.
- Exact replay of the active claim request returns the original persisted lease and does not increment generation or attempt count.
- A different active claim request is rejected.
- Expiry alone never resets `LEASED` to `READY` and never authorizes a new generation.
- An expired lease transitions to a non-dispatchable reconciliation state. A new generation is permitted only after an authoritative, exact-scope reconciliation receipt proves the prior generation was not admitted/dispatched and cannot return later.
- If the system cannot prove non-delivery, preserve `UNKNOWN`/`OPERATOR_HOLD`; do not retry automatically.
- A stale worker returning after a newer generation must be rejected by generation + request ID + JTI + digest fencing.
- Claim/lease state is not ACK, Task completion, terminal receipt, permit issuance, or Scope Lock release.

## 6. Required hostile test matrix

### Migration
- fresh install → canonical v15;
- v13 → canonical v15;
- PR #618-v14 → canonical v15;
- PR #631-v14 → canonical v15;
- migration interrupted at every DDL/data step → restart and deterministic recovery;
- migration ledger says v14 but schema is PR #618 shape;
- migration ledger says v14 but schema is PR #631 shape;
- migration ledger says v15 but schema is partial/incorrect;
- duplicate, orphaned, malformed, and contradictory claim events;
- historical LEASED rows with missing principal, JTI, digest, or event evidence;
- rollback/transaction failure leaves no false v15 marker and no dispatchable ambiguous lease.

### Runtime
- exact active replay;
- competing concurrent claim (exactly one winner);
- duplicate request ID on same and different outboxes;
- duplicate JTI on same and different outboxes;
- digest, principal, environment, attempt, tenant, project, task, operation, and outbox substitution;
- expired lease without reconciliation;
- expired lease with a valid negative-delivery reconciliation receipt;
- stale worker return after a later generation;
- partial claim identity and corrupted counters;
- immutable claim event update/delete attempts;
- timeout, `UNKNOWN`, `NOT_FOUND`, and incomplete evidence never authorize retry/ACK/release.

### Cross-component
- Scheduler and Executor cannot create an independent admission path that bypasses the canonical Registry claim contract;
- Ledger admission binds immutable Registry operation/outbox/attempt/request digest and Registry claim generation;
- Task lease generation is not conflated with Registry claim generation;
- Registry terminal receipt must bind the canonical Registry linkage and active claim generation before any ACK or Scope Lock release.

## 7. Integration gates

The following gates remain closed until the corresponding evidence exists:

1. **INT-01A:** canonical v15 schema, dual-v14 migration, claim runtime and hostile test matrix.
2. **INT-01B:** authoritative Registry-to-Ledger linkage at the canonical Task admission boundary; no inferred linkage from shared task ID.
3. **INT-01C:** Registry-specific terminal receipt bound to immutable completion review and active claim generation.
4. **INT-01D:** TenantDirectory ACK transaction verifies exact current operation/outbox/attempt/claim identity and terminal receipt; exact replay idempotent.
5. **INT-01E:** Scope Lock release only after verified terminal receipt and ACK; never on timeout, expiry, `UNKNOWN`, `NOT_FOUND`, or nonterminal Task evidence.
6. **Scheduler/Executor:** select one canonical admission authority and prove crash recovery across all boundaries before wiring the Registry outbox.

No binding-only fix, cron-only claim call, cherry-pick, branch stacking, or migration-number reuse closes these gates.

## 8. Implementation sequencing and safety

1. Implement v15 migration and schema-introspection tests in an isolated integration branch based on the exact PR #618 source head.
2. Add RED tests for both v14 shapes before migration code.
3. Implement the smallest migration slice and run the complete Cloud Engineering Connector CI plus schema/runtime hostile tests.
4. Run static security scans and inspect exact-head workflow results.
5. Only after v15 migration is verified, reconcile the claim runtime policy and its callers.
6. Keep PRs Draft and unmerged until cross-component admission and receipt contracts are proven.
7. Do not execute migration against live Durable Objects, enable Cron, provision secrets, enroll real tenants, sign/activate permits, deploy, or mutate Main/Production as part of this work.

## 10. Implementation snapshot (2026-12-10)

PR #634 contains v15/v16 implementation work on isolated branch integration/tenant-registry-v15-reconciliation-20261210 (latest code head at this snapshot: 88a5e8e5d7e57f321f506a8ba5b7df5029b9da39):

- Adds a forward-only v15 migration from the audited PR #618 and PR #631 v14 layouts; exact-shape recognition is fail-closed.
- Runs migration DDL, data normalization, active-lease quarantine, integrity checks, and schema marker insertion inside `transactionSync`.
- Preserves historical claim events and does not synthesize missing principal, assertion JTI, or per-generation events.
- Adds outbox claim digest/JTI persistence and binds the same values into newly appended claim events.
- Blocks expiry-only reclaim with `REGISTRY_OUTBOX_RECONCILIATION_REQUIRED`.
- Adds migration, provenance, restart, and runtime tests; legacy schema fixtures and expected-version assertions were updated after the first implementation run exposed failures.

**Known implementation gaps — do not treat INT-01A as accepted yet:**

1. Schema v15 now writes a pre-quarantine snapshot atomically before transitioning unverifiable LEASED rows to OPERATOR_HOLD. Schema v16 additionally captures post-quarantine observations for legacy rows already quarantined by earlier v15 revisions; those observations cannot reconstruct the original lease value or pre-quarantine row image.
2. Exact-head CI for 9a79eb5f56d0a7951d6733a60a51af030f580446 is GREEN: 46/46 test files and 427/427 tests passed; JavaScript syntax and Wrangler dry-run checks for default and staging configurations passed. The Full History Secret Scan also passed. Staging smoke was skipped. SonarQube Cloud Quality Gate remains RED at 5.6% duplicated lines on new code (threshold <=3%). Subsequent v16 implementation commits require fresh exact-head CI and Sonar analysis.
3. Full migration interruption/restart-at-each-step testing and unknown/partial-schema hostile fixtures remain to be demonstrated. Historical v15 events are defaulted to LEGACY_UNVERIFIED; no synthetic evidence is created. The post-quarantine snapshot fidelity limitation is explicit.
4. Registry-to-Ledger immutable admission linkage, Registry-specific terminal receipt, exact ACK transaction, and Scope Lock release protocol remain unimplemented and blocked under INT-01B through INT-01E.

4. Runtime `claim_request_digest` currently represents the verified Registry operation payload digest (`input.requestDigest`), not a digest of the complete claim RPC envelope. Event rows also do not directly persist `project_id`/`task_id`; those are reached through `operation_id`.

This snapshot is an implementation-in-progress record, not a production-readiness declaration.

## 9. Acceptance criteria

This contract is implemented only when:
- both known v14 shapes converge to the same v15 schema without evidence loss;
- ambiguous/partial migrations fail closed and restart safely;
- active leases lacking complete v15 provenance are quarantined;
- all new claim events have immutable complete provenance and are marked VERIFIED_V16;
- expiry and retry follow the single fail-closed reconciliation policy;
- all migration/runtime hostile tests pass on the exact implementation SHA;
- Scheduler, Ledger, Executor, TenantDirectory and TenantRegistry share one proven admission/receipt contract.

Until then, v15/v16 are implementation work in progress, not an accepted cross-component integration or production-ready capability.
