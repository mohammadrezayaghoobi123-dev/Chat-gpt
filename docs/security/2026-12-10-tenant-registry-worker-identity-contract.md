# TenantRegistry Worker Identity and Outbox Lease Ownership Contract

**Status:** Implemented service-ownership contract; terminal protocol remains gated  
**Date:** 2026-12-10  
**Applies to:** PR #618, TenantDirectory Registry operation outbox  
**Implementation source reviewed:** `3a5e81fedfb5eab73ac731a292fbf05a336d97d0`

## 1. Engineering decision

**Model B is selected for the current TenantDirectory Registry Outbox implementation only:** one logical service claimant, identified by the fixed service principal `orchestrator-ledger`, with one active fenced claim per outbox row.

This is not per-process, per-instance, or per-Worker identity. The value `orchestrator-ledger` is persisted as `claim_principal`, never as `worker_id`. Multiple processes operating under this service principal are not distinguishable by this contract. The design therefore makes no claim that it can attribute a claim to a unique process or runtime Worker.

Model A (authenticated per-worker ownership) is deferred. It becomes necessary if independent workers must have distinct ownership, revocation, audit attribution, or concurrency rights. It must not be approximated by copying an untrusted `workerId` into a service-signed assertion.

The decision is evidence-based: the current branch has a Ledger service assertion and existing Ledger worker-bound task/lease checks, but no independently authoritative Worker registry, per-worker signer key provenance, or Directory-side worker delegation proof. Model B is the narrowest implementable contract supported by the observed trust boundary.

## 2. Trust boundary and signed claim scope

The TenantDirectory accepts only a Ledger service assertion with:

- `sub = orchestrator-ledger`
- `role = agent`
- `op = claimRegistryOperationOutbox`
- tenant, project, task, environment, operation ID, outbox ID, attempt number, request digest, claim request ID, and bounded lease duration bound into the signed claim set.

The claim assertion verifier requires the complete exact claim-key set. TenantDirectory derives project/task scope from its immutable accepted operation and attempt records, then verifies that the assertion matches those records. It does not trust a caller-supplied worker identity.

The service assertion proves authority of the Ledger service credential under the configured HMAC key ring. It does not prove which process or Worker instance invoked the service. That limitation is explicit and intentional for Model B.

## 3. Durable state and migration

Schema v14 adds:

- `claim_request_id` — exact idempotency identity for the claim request.
- `claim_principal` — fixed service principal `orchestrator-ledger`; not a Worker ID.
- `tenant_directory_registry_operation_claim_events` — append-only evidence for each new claim generation.

The migration is forward-only and restart-safe. If a v14 migration is replayed after its version marker is absent, existing claim columns are detected rather than added twice. Existing `LEASED` rows with no authenticated claim provenance are moved to `OPERATOR_HOLD`, their lease is cleared, and `CLAIM_OWNER_UNVERIFIED` is recorded. Such rows are never silently adopted by the new service claimant. The scope lock remains held.

## 4. Claim and lease invariants

- Claims are tenant-namespace, environment, operation, outbox, attempt, request-digest, claim-request, and service-principal bound.
- The accepted root and attempt are immutable and re-read before commit.
- First claim is allowed only from `READY` when `next_attempt_at` is due.
- A different claim request cannot take over an unexpired `LEASED` row.
- Exact replay of the same active claim request returns its existing generation and lease expiry without incrementing counters or appending another event.
- Expired reclaim requires a different claim request ID, a trusted time check, and one atomic generation increment.
- The compare-and-set includes the prior generation and attempt count. Exactly one changed row is required, followed by a persisted-state re-read.
- The claim row mutation and append-only claim event are committed in the same `transactionSync` transaction.
- `UNKNOWN`, `OPERATOR_HOLD`, and `ACKNOWLEDGED` are not claimable. Ambiguous delivery must not be treated as proof that downstream work did not happen.
- Lease expiry does not authorize ACK, terminal receipt creation, retry of a new logical operation, or scope-lock release.

The current implementation intentionally has no claim renewal, downstream dispatch, terminal receipt, ACK, or scope-lock release API. A future terminal protocol must bind evidence to the exact operation, attempt, request digest, service principal, and current claim generation. Stale generations must fail closed.

## 5. RED→GREEN tests and evidence

The Cloudflare Durable Object suite covers:

| Test | Required behavior |
|---|---|
| Initial claim of READY row | One LEASED row, generation 1, attempt count 1, one immutable claim event |
| Exact active replay | Same generation/expiry; no duplicate event or counter increment |
| Competing claim while active | Rejected without changing owner, generation, or attempt count |
| Expired reclaim | New claim request, generation +1, attempt count +1 |
| Tenant/digest/operation/outbox/claim-request/signature substitution | Rejected with no partial claim writes |
| Claim audit event | Append-only evidence committed with the claim |

The worker-assertion unit tests also verify environment and attempt-number binding and reject substituted or missing scope.

At implementation source SHA `3a5e81fedfb5eab73ac731a292fbf05a336d97d0`, Cloud Engineering Connector CI passed 45 test files / 423 tests, JavaScript syntax checks, and Wrangler configuration checks. Gitleaks Allowlist Integrity passed. The Full History Secret Scan passed on implementation source SHA `3a5e81f`. The exact documentation-only branch HEAD `5938b669c4851acee9c1ee4214d77818a7f1d6e8` was subsequently verified to have Cloud Engineering Connector CI, Gitleaks Allowlist Integrity, and Full History Secret Scan all completed successfully. The implementation test evidence remains 45/45 test files and 423/423 tests on source SHA `3a5e81f`; the latest HEAD changes documentation only. Gitleaks allowlist necessity review remains `UNKNOWN / NOT RUN`.

## 6. Deferred Model A requirements

If the architecture later requires independent Worker ownership, a separate design and migration must establish:

- authoritative Worker enrollment and stable principal identifiers;
- worker-specific signing-key provenance or a trusted delegated assertion chain;
- tenant/project/task authorization and assignment checks at the Ledger trust boundary;
- revocation, disablement, rotation, and identity-reuse semantics;
- Directory-side verified actor identity derived only from signed claims;
- per-worker ownership and stale-worker rejection tests.

A service assertion must never be reinterpreted as a per-worker assertion.

## 7. Release gates and non-goals

This implementation does not authorize:

- ACK or terminal receipt persistence;
- Registry scope-lock release;
- automatic retry from `UNKNOWN` or `OPERATOR_HOLD`;
- Scheduler/Executor integration or a claim that the end-to-end admission path is unified;
- staging execution, merge, or production deployment.

PR #618 remains Draft until cross-component contracts are reconciled with PR #603 and the Registry permit, outbox, terminal receipt, and Scheduler/Executor paths form one verified end-to-end protocol.


## 8. Ledger terminal-receipt integration gap (hostile review, 2026-12-10)

The current Ledger API is not a Registry terminal-receipt authority.

Observed on the TenantRegistry implementation branch:

- `OrchestratorLedger.getTerminalTaskReceipt({ taskId, tenantId, projectId })` accepts only Task scope. Its durable Task admission receipt is keyed by admission/task/tenant/project and does not persist the Registry `operationId`, Registry `outboxId`, Registry `attemptNumber`, Registry `requestDigest`, `claimRequestId`, `claimPrincipal`, or Registry `claimGeneration`.
- Its task lease/review `leaseGeneration` is a different fencing domain and must not be reinterpreted as the Registry Outbox claim generation.
- `TenantDirectory.getRegistryOperationReceipt({ operationId, tenantId, environment, requestDigest })` currently returns `terminal: false` and `sourceLedgerReceiptDigest: null`. This is the correct fail-closed behavior while the cross-system binding is absent.
- The Registry root does bind a `taskId`, but a shared task ID alone is insufficient to prove that a Ledger terminal state belongs to the exact Registry outbox attempt and active claim generation.

**Required next contract (not yet implemented):**

1. At the single canonical admission boundary, persist an immutable Registry-to-Ledger linkage containing tenant, project, task, environment, operation ID, outbox ID, attempt number, request digest, and the Registry acceptance/admission receipt digest. The mapping must be created atomically with the authoritative Ledger admission record; it must not be inferred later from caller input.
2. When a Registry outbox claim is made, the claim fence must be made visible to the Ledger through an authenticated, exact-scope request. The Ledger must durably bind claim request ID, fixed claim principal, and claim generation to that same linkage. Reclaim must supersede the prior generation without allowing an older generation to produce a terminal receipt.
3. A Registry-specific terminal receipt must be generated from the Ledger's authoritative terminal Task state and immutable completion-review evidence, and bind every linkage and claim field above. The receipt must have a canonical digest and an immutable unique identity.
4. TenantDirectory must verify the receipt against its current operation, outbox, attempt, and active claim row inside one transaction before transitioning to ACKNOWLEDGED. Duplicate exact receipt replay may be idempotent; any mismatch, stale generation, UNKNOWN, timeout, NOT_FOUND, nonterminal state, or incomplete completion proof must leave the row non-ACKNOWLEDGED and the Scope Lock held.
5. The receipt must distinguish Task execution/review lease generations from Registry claim generations by field name and validation domain. No implicit field aliasing is permitted.

**Required RED→GREEN hostile test matrix before implementation is accepted:**

- exact operation/outbox/attempt/digest/claim request/principal/generation match;
- wrong operation ID, outbox ID, tenant, project, environment, attempt, or request digest;
- stale claim generation after successful reclaim;
- reused claim request ID and duplicate receipt identity;
- Task terminal state without valid immutable admission linkage;
- COMPLETED Task with missing, inconsistent, or non-independent completion-review proof;
- nonterminal Task, UNKNOWN, timeout, and NOT_FOUND;
- exact receipt replay versus conflicting receipt replay;
- concurrent ACK attempts and concurrent reclaim/receipt races.

**Gate:** do not add ACK, terminal persistence, or Scope Lock release until the canonical admission mapping and claim-fence handoff are implemented and the complete matrix passes. The existing Task-level terminal receipt is not sufficient evidence.


## 9. Scheduler/Executor admission-path reconciliation (PR #603, exact inspected head)

The current PR #603 Scheduler is a separate admission pipeline, not a consumer of the TenantDirectory Registry Outbox:

- Inspected PR #603 head: `8e1776aac0cf2fc9649f43b51614e304b355bfe2`.
- The canonical Ledger Durable Object name is aligned on the inspected PR #603 and PR #618 sources: `platform-task-admission-global-v1`. `tenant-registry.js` uses this same constant for its terminal Task receipt read. The earlier global-versus-tenant namespace mismatch finding is superseded and is not an active blocker.
- `cloud-engineering-connector/platform-admission-scheduler/wrangler.toml` binds `ADMISSION_INTENT_QUEUE`, `DIRECTORY_POLICY_SIGNER`, `PLATFORM_ADMISSION_SIGNER`, and `ORCHESTRATOR_LEDGER`. It does not bind `TENANT_DIRECTORY`.
- `cloud-engineering-connector/platform-admission-scheduler/worker.js` scheduled handler claims `AdmissionIntentQueue.claimBatch(...)`, then processes those intents. Its UNKNOWN reconciliation path calls `OrchestratorLedger.reconcileTaskAdmission(...)`.
- The processing path creates a signed `orchestrator-scheduler` assertion and calls `OrchestratorLedger.createTask(...)`. The inspected Scheduler source does not call `TenantDirectory.claimRegistryOperationOutbox(...)`, nor does it pass a Registry operation/outbox/attempt/claim fence into Ledger admission.
- TenantDirectory's Registry acceptance path independently persists `tenant_directory_registry_operations` and `tenant_directory_registry_operation_outbox` records. A shared `taskId` does not establish that the Scheduler-created Ledger Task is the Task authorized by a specific Registry operation.

**Conclusion:** PR #603's Platform Admission Intent Queue and PR #618's TenantDirectory Registry Outbox remain two separate delivery/admission protocols. The fact that both eventually refer to an OrchestratorLedger Task does not prove a single canonical flow, exactly-once handoff, or terminal-receipt attribution.

**Do not fix this by merely adding a `TENANT_DIRECTORY` binding or calling the claim method from the cron loop.** That would create a second, non-atomic handoff unless the admission root, Registry acceptance receipt, operation/outbox identity, and Ledger admission receipt are bound together at one authoritative transaction boundary.

**Required integration decision before source changes:**

1. Select one canonical admission authority and identify which existing queue/outbox is authoritative; explicitly classify the other as an adapter, projection, or deprecated path.
2. Define an immutable cross-system linkage schema and the exact signed claims used to create it. At minimum bind tenant, project, task, environment, operation ID, acceptance/admission receipt digest, outbox ID, attempt number, and request digest.
3. Define crash recovery for every boundary: Registry accepted / Ledger not admitted; Ledger admitted / Scheduler did not persist outcome; Registry claim expired / Ledger still processing; claim reclaimed / old worker returns; duplicate intent or operation replay.
4. Only after the contract is selected, add RED tests at the public Scheduler, Ledger, and TenantDirectory seams, then implement the smallest atomic source slice. No queue consumption, ACK, or Scope Lock release should be enabled by configuration alone.

The PR #603 source inspection is architectural evidence only; it is not an end-to-end execution test. No Scheduler, Ledger, or TenantDirectory runtime state was mutated.


## 10. PR #631 INT-01A compatibility audit — schema-v14 collision (2026-12-10)

A source-pinned comparison of PR #618 and PR #631 found that PR #631 is not a drop-in implementation of the PR #618 claim contract, despite its description stating that it is based on the exact PR #618 head.

**Inspected immutable source references:**

- PR #618 branch: `feature/tenant-registry-v1-core-20261208`; TenantDirectory file blob `62c38ab966d17392fdbdd259864644ce9ca584de`; branch HEAD at audit start `fef9096570304c0f8ce08f8ec0d0e71fed4636f4`.
- PR #631 implementation: commit `d4d2e4e05c677edfc99714447d3d2d51ddb257ed`; TenantDirectory file blob `fab52812f628d3f1fc0f277dceb8f50a2cd3ae4c`.

**The schema-v14 contracts differ materially:**

| Concern | PR #618 | PR #631 |
|---|---|---|
| Outbox claim columns | `claim_request_id`, `claim_principal` | `claim_request_id`, `claim_request_digest`, `claim_assertion_jti` |
| Claim audit | `tenant_directory_registry_operation_claim_events` append-only table, request digest, principal and generation | No equivalent claim-event table in the inspected implementation; claim evidence is written to the general Directory audit log |
| Claim principal | Fixed persisted `orchestrator-ledger` principal | Verified assertion subject is checked, but no matching `claim_principal` outbox column is persisted |
| Expired lease | Allows a new request to reclaim with generation/attempt increment under its current claim contract | Explicitly returns `OUTBOX_CLAIM_EXPIRED_REQUIRES_RECONCILIATION`; no automatic reclaim |
| Request provenance | Request digest is bound into immutable claim-event evidence | Request digest and assertion JTI are stored on the outbox row |

Both implementations use migration version **14** for incompatible storage and transition-guard assumptions. They cannot safely be combined by cherry-pick, merge, or branch stacking without a deliberate schema reconciliation. A database already marked version 14 by one implementation may be incorrectly treated as complete by the other, while required columns, triggers, indexes, or audit tables are absent. This is a migration compatibility blocker, not a cosmetic naming difference.

**Decision / containment:**

1. Treat PR #631 as a separate candidate implementation of INT-01A, not as integrated or already compatible with PR #618.
2. Do not merge/cherry-pick PR #631 into PR #618, and do not deploy either v14 migration, until one canonical v14 contract is selected.
3. Reconcile the schema once, with an explicit forward-only migration strategy that detects both possible v14 shapes, preserves existing claim evidence, rejects partial/corrupt states, and never silently downgrades or adopts an unverified lease.
4. Preserve the stronger required invariants from both candidates: exact request digest, assertion JTI replay protection, fixed service principal, append-only per-generation evidence, exact active replay, competing-claim exclusion, stale-generation fencing, and fail-closed ambiguous expiry. Whether expiry is reclaimable must be one explicit policy, not branch-dependent behavior.
5. Add migration tests for: fresh install; v13→canonical v14; existing PR #618-v14 shape→canonical shape; existing PR #631-v14 shape→canonical shape; interrupted migration/restart; malformed/partial v14; duplicate claim request/JTI; and legacy LEASED rows without verifiable ownership. Add behavioral tests for concurrent claim, exact replay, expiry policy, and immutable audit evidence.

**Verification status at this audit:**

- PR #618 exact inspected HEAD `fef9096570304c0f8ce08f8ec0d0e71fed4636f4`: Cloud Engineering Connector CI, Gitleaks Allowlist Integrity, and Full History Secret Scan all returned `success` for that commit.
- PR #631 implementation HEAD `d4d2e4e05c677edfc99714447d3d2d51ddb257ed`: Cloud Engineering Connector CI and Full History Secret Scan returned `success`; the PR body reports 45/45 test files and 421/421 tests. Its success does not prove compatibility with PR #618 or establish that the two schema-v14 implementations can coexist.
- These are branch-local checks only. They do not authorize merge, migration execution, staging, or deployment.

**Gate:** do not begin INT-01B ACK implementation on top of either divergent v14 shape. First converge INT-01A on one canonical schema and run the cross-shape migration/hostile test matrix. ACK remains a delivery-state transition only; it must not imply Task completion or release the Registry Scope Lock.


## 11. Superseding integration evidence — 2026-12-12

This addendum supersedes the **current-state conclusion** in Section 9. Section 9 remains a historically accurate description of the older PR #603 source revision it inspected; it must not be used as a statement about the current integration branch.

**Current source inspected:** TenantRegistry Task Scope Seal branch at `9eea256b6e34d862e666b1cb407f61a1047c82e6`.

The current code now contains a Registry-to-Platform-Admission bridge:

- Platform Admission Scheduler still owns the `AdmissionIntentQueue` and is the selected Task-intake path.
- Scheduler calls the global Ledger's `resolveTaskRegistryAdmissionContext` before issuing admission proofs.
- Ledger's resolver discovers the matching TenantRegistry admission and calls `claimPendingRegistryAdmissions`.
- Ledger validates the Directory operation receipt, persists an immutable claim intent, issues the scoped `orchestrator-ledger` assertion for the Registry Outbox claim, verifies the Directory claim context, and persists the exact Registry linkage receipt plus Ledger audit evidence.
- Scheduler validates the Registry-bound context, obtains the Directory reservation and policy proof, obtains the independent Platform Admission Grant, and calls Ledger `createTask`.
- The Task-scope seal distinguishes a truly unbound task from a Registry-bound task and prevents late Registry-root attachment.

**Updated architecture classification:**

1. Platform Task Admission option B remains canonical: the independent Platform Admission Signer issues the Platform Grant; OrchestratorLedger remains the sole Task Admission consumer.
2. The Platform Admission Intent Queue is the Scheduler's task-intake queue.
3. TenantRegistry's permit-admission Outbox is the Registry-originated operation source and immutable claim-provenance system; it is not a second Task Admission authority.
4. OrchestratorLedger is the bridge that binds the Registry operation/outbox/attempt/claim evidence to the Task admission. This bridge is visible in source but does not, by itself, prove exactly-once cross-Worker delivery or crash-safe end-to-end behavior.

**Terminal ACK remains unimplemented.** The actual reconciliation caller is TenantRegistry: `tenant-registry.js` calls the global Ledger `getTerminalTaskReceipt`, verifies the exact v2 canonical digest, then reads the tenant-sharded TenantDirectory operation receipt and requires `ACKNOWLEDGED` plus a matching `sourceLedgerReceiptDigest`. The current Directory receipt path still returns a null source Ledger digest; no ACK evidence writer was found. The v17 Outbox reservation fence blocks every update to a reserved Outbox row. In addition, the only `tenant_directory_registry_operation_events` insert found is the revision-1 `registry.operation.accepted` event. The current `getRegistryOperationReceipt` reader hard-requires the latest event to remain revision 1 / ACCEPTED, while TenantRegistry terminal reconciliation requires revision 2 / COMPLETED. Therefore a revision-2 ACK event cannot be added safely without a v18 migration that preserves revision 1, appends and verifies revision 2, and updates the reader to validate the complete append-only event chain plus the ACK evidence row.

**Trusted Reconciliation Authority A+B+C remains the controlling decision:**

- An independent Authority issues short-lived signed evidence.
- TenantRegistry may coordinate evidence collection, retries, idempotency, and UNKNOWN/operator-hold reporting, but cannot self-authorize reconciliation or ACK.
- OrchestratorLedger independently validates issuer/signature, audience, subject, operation, exact Task/prior-generation scope, and Ledger-trusted time; it atomically consumes the one-time JTI and is the sole authorizer for reconciliation, lease reassignment, and terminal ACK/state change.
- TenantDirectory may apply its local ACK transaction only after consuming exact Ledger-authorized evidence. Registry Outbox claim generation and Ledger Task lease generation remain distinct fencing domains.

The existing `orchestrator-reconciliation-evidence.js` token is specifically scoped to `reconcileExpiredLease`; it is a pattern, not a Registry ACK credential. Registry ACK requires a separately reviewed evidence schema and operation.

**Revised gate:** the Registry-to-Ledger linkage and Scheduler bridge now exist in source, so the earlier "no canonical mapping" finding is no longer current. Do not implement or enable ACK until the Trusted Reconciliation Authority contract is made executable for this exact Registry scope, Ledger's one-time authorization is durably recorded, TenantDirectory's historical reservation verification is separated from current lifecycle verification, and the local ACK transition has RED/GREEN concurrency, replay, rollback, migration, and recovery tests. No Merge, Deploy, staging, or Production mutation is authorized by this addendum.
