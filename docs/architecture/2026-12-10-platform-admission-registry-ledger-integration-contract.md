# Platform Task Admission, Tenant Registry, and Ledger Integration Contract

**Date:** 2026-12-10  
**Status:** Architecture reconciliation; implementation NOT ESTABLISHED  
**Governing decision:** ADR-003 / Architecture B — Independent Platform Admission Signer  
**Parent evidence:** TenantDirectory v15/v16 PR #634  
**Merge, deployment, and production authorization:** NONE

## 1. Governing decision

The owner-approved decision in PR #584, source HEAD `606e0676466a033df4ca62a87e282c5a979b184e`, file `docs/specs/2026-12-05-platform-task-admission-design.md` (ADR-003), selects **Architecture B — Independent Platform Admission Signer**.

Required trust chain:

`Platform Scheduler Assertion → TenantDirectory Policy Decision Receipt → Independent Platform Admission Signer → OrchestratorLedger atomic Grant consumption`.

This contract extends that trust chain to TenantRegistry's immutable admission root and TenantDirectory's Registry outbox claim. It does not introduce a second Grant issuer. It does not claim cross-Durable-Object ACID; recovery is a durable, idempotent saga with fail-closed uncertainty.

## 2. Evidence and branch reconciliation

Exact immutable snapshots inspected:

| PR | Source HEAD | Finding |
|---|---|---|
| #584 | `606e0676466a033df4ca62a87e282c5a979b184e` | Governing ADR-003; independent Platform Admission Signer selected |
| #599 | `09466508d025ac3cc3ec6558e83f19872274cc3d` | Candidate implementation of three-proof Platform Admission chain and durable issuance registry |
| #603 | `8e1776aac0cf2fc9649f43b51614e304b355bfe2` | Scheduler queue → Directory Policy Signer → Platform Admission Signer → Ledger Task creation; no Registry claim linkage |
| #610 | `69c7464b4bba5a1697ac0f4e409a3b1b9da64530` | Scheduler-to-Ledger side-effect reconciliation policy; retain read-after-write / UNKNOWN discipline |
| #634 | `37b838bb2b7c6f821e02ff2c2190968568c5c0b5` | TenantDirectory v15/v16 schema/claim provenance; INT-01A still not accepted |
| #635 | `06263d1c887a7a5aa9fb4b8e96018e1e07cef51e` | Adds `issueTaskAdmissionGrant` to TenantDirectory signer-assertion operation validation; contract fragment only |
| #637 | `90ffd78dc518b3d35cae91ee39b79f3d2391be0d` | Test-only unauthenticated issuer rejection; not an implemented issuer |
| #638 | `ea49c5939e525eb876f422150836c4c1ae870c21` | Adds Task Admission routes to existing `admission-signer` Worker; direct `tenant-directory` issuer alternative |

These are source snapshots, not merge authorization. Refresh all refs before implementation.

## 3. Explicit conflict: PR #638 vs ADR-003

The common `ad1.<kid>.<payload>.<signature>` token prefix does not establish semantic or cryptographic compatibility.

- ADR-003 / PR #599 expects the final Grant issuer to be `platform-admission-signer`, audience `orchestrator-ledger`, and requires verification of both a Scheduler Assertion and a TenantDirectory Policy Decision Receipt. The independent signer owns a separate platform key domain and durable issuance registry.
- PR #638 expects issuer `tenant-directory`; its new routes are added to the existing `admission-signer/worker.js` and use `ADMISSION_SIGNER_TASK_ADMISSION_KEYSET`. Its own phase notes do not yet implement issuance from an authoritative Directory policy decision, Scheduler-to-Ledger Task creation, or keyset synchronization into the Ledger verifier.
- ADR-003 keeps the Tenant Execution Start signer Worker, keys, bindings, claims, and protocol separate from the independent Platform Admission Signer.
- PR #635's `issueTaskAdmissionGrant` assertion and PR #638's `signTaskAdmissionGrant` operation are not yet one settled API contract.

**Disposition:** Do not stack/cherry-pick PR #638 as-is into ADR-003. Reusable low-level Ed25519/JWK validation may be evaluated separately, but only after adapting it to the independent signer, approved issuer/audience, both proof verifications, durable issuance registry, and Ledger verifier key domain. Do not reuse execution-start signer private keys or trust configuration.

## 4. Existing Scheduler/Registry split

At PR #603 HEAD, Scheduler:

1. Claims `AdmissionIntentQueue.claimBatch`.
2. Produces an `orchestrator-scheduler` assertion.
3. Obtains a Directory Policy Receipt through `DIRECTORY_POLICY_SIGNER`.
4. Obtains the final Grant through `PLATFORM_ADMISSION_SIGNER`.
5. Calls global Ledger `createTask({ task, idempotencyKey, inputHash, workerAssertion, admissionGrant, ... })`.
6. Completes the Scheduler queue intent in a separate DO operation.
7. Uses read-only Ledger reconciliation for uncertain outcomes.

This path does not call `TenantDirectory.claimRegistryOperationOutbox`, persist Registry claim request/generation fencing into Ledger Task Admission Receipt, or expose a Registry-specific terminal receipt to ACK the active Registry claim.

A binding-only addition of `TENANT_DIRECTORY` or a Cron-side claim call would create another non-atomic handoff, not unify the protocols. Scheduler queue, TenantRegistry admission root, TenantDirectory outbox, and Ledger Task Admission Receipt are distinct durable records. Shared `taskId`/tenant ID alone is not authorization evidence.

## 5. Current terminal-resolution gap

TenantRegistry's current resolution flow reads a Task-level Ledger terminal receipt and a TenantDirectory Registry operation receipt. It checks Task terminal/completion-review evidence, then Directory operation/attempt/digest, terminal state, ACK state and event revision before writing resolution and releasing Scope Lock.

The current Task-level Ledger receipt does not include the complete Registry tuple:

- `operationId`, `outboxId`, environment, Registry `attemptNumber`, `registryOperationDigest`;
- `claimRequestId`, fixed `claimPrincipal`, Registry `claimGeneration`;
- claim assertion JTI and lease identity.

The Directory receipt's `sourceLedgerReceiptDigest` binds to a Ledger receipt digest, but cannot prove that the Task was admitted under this exact Registry operation and exact pinned claim generation when that Registry linkage is absent from authoritative Ledger admission evidence.

**Finding:** Registry-to-Ledger linkage and Registry-specific terminal receipt are NOT IMPLEMENTED / NOT ACCEPTED. Do not describe the existing Task-level receipt as proving them.

## 6. Canonical immutable Registry linkage

Create a versioned immutable linkage object from committed TenantRegistry admission root and exact TenantDirectory outbox/active claim. Never reconstruct it from caller metadata after Task creation.

Required fields:

- `tenantId`, `projectId`, `taskId`, `environment`;
- stable `admissionId`, `operationId`, `outboxId`, Registry `attemptNumber`;
- `registryOperationDigest` (the current v15 storage/API field `requestDigest` is a legacy alias only) and `registryAcceptanceReceiptDigest`;
- active `claimRequestId`, `claimPrincipal`, Registry `claimGeneration`, `claimAssertionJti`, server-derived `claimLeaseUntil`.

Compute a canonical linkage digest using the repository's existing canonicalization primitive; do not introduce a second serializer. Current v15 `claim_request_digest` semantics mean the Registry operation/attempt payload digest, not a hash of the complete claim RPC envelope. The canonical wire name is `registryOperationDigest`; an adapter may read/write the legacy source field `requestDigest`, but must map it explicitly and never treat it as `taskAdmissionRequestDigest`.

**Generation domains are distinct:** Registry `claimGeneration` is not Ledger Task execution/review `leaseGeneration`. Never alias or compare them as one counter.

## 7. Canonical end-to-end flow

### A. Admission root and claim

1. TenantRegistry creates/loads one immutable admission root for exact tenant/project/task/environment/operation and retains Scope Lock while unresolved.
2. TenantDirectory owns the per-tenant Registry outbox and append-only claim-generation evidence.
3. Before issuing the Directory Policy Decision Receipt, TenantDirectory atomically creates a durable admission reservation that pins the exact operation/outbox/attempt and claim tuple (`claimRequestId`, principal, `claimGeneration`, assertion JTI and lease identity). The reservation is idempotent for the same admission ID and linkage digest; a different digest conflicts.
4. Build the linkage object only from those committed records and the pinned reservation. Missing, ambiguous or stale identity stops before signing.
5. Scheduler queue holds bounded retry/transport state referencing the canonical admission ID and linkage digest; it is not another authorization root.

### B. ADR-003 proofs and Grant

6. Scheduler signs the exact request/linkage digest using the approved Scheduler Assertion contract (`platform-scheduler` → `platform-admission-signer`).
7. TenantDirectory independently evaluates current membership/project policy and signs an allow-only Policy Decision Receipt for the same request/linkage digest (`tenant-directory` → `platform-admission-signer`).
8. Independent Platform Admission Signer verifies both proofs, key status, exact scope, expiry, replay and idempotency. Final Grant issuer is `platform-admission-signer`, audience `orchestrator-ledger`; it binds both proof digests, Registry linkage digest, claim identity/generation and signer keyset version.
9. Durable issuance registry enforces same-ID/same-digest retry, rejects same-ID/different-digest, reused proof JTIs, expired replay and keyset rollback. JTI ownership is explicit and singular:

| Token | Sole replay consumer | Durable replay record | Replay invariant |
|---|---|---|---|
| Scheduler Assertion JTI | Platform Admission Signer | Signer issuance registry | Same admission and digest returns the original issuance; different admission/digest is rejected |
| TenantDirectory Policy Decision Receipt JTI | Platform Admission Signer | Signer issuance registry | Same admission and digest returns the original issuance; different admission/digest is rejected |
| Final Platform Admission Grant JTI | OrchestratorLedger | Ledger Task Admission Receipt/JTI record in the Task-admission SQLite transaction | Exactly one Task admission commit; changed linkage or replay is rejected |

The Signer consumes only the two input-proof JTIs; Ledger consumes only the final Grant JTI. Neither proof JTI is consumed again by Ledger, and the Grant JTI is not consumed by the Signer. The Signer durably binds both proof JTIs to its issuance record before returning the Grant.

### C. Ledger atomic admission

10. Ledger verifies final Grant against trusted Platform Admission public-key ring, keyset version/status and exact Registry fields.
11. In one Ledger-local SQLite transaction, consume Grant JTI and persist Task creation/exact replay, immutable Task Admission Receipt, immutable Registry linkage, initial Task Outbox/Claim Candidate and monotonic keyset state as assigned by the approved contract.
12. A Task without exact Registry linkage is not an admitted Registry Task. Exact replay requires identical linkage digest; same idempotency identity with changed linkage is conflict.
13. Failure after any individual write rolls back Task, receipt, linkage, outbox/candidate, JTI consumption and keyset state together.

### D. Registry-specific terminal receipt

14. At terminal Task state, Ledger validates immutable Completion Review receipt and reviewer provenance.
15. Add a separate Registry-specific terminal receipt query (e.g. `getRegistryTerminalReceipt`) derived only from authoritative Ledger Task + Task Admission Receipt + Registry linkage + completion review. Keep Task-level receipt semantics intact.
16. Bind exact tenant/project/task/environment, admission/operation/outbox/attempt/digest/acceptance receipt, claim request/principal/generation/JTI/lease, Task terminal state/version, Task Admission Receipt digest, Completion Review receipt ID/digest/outcome/reviewer provenance, receipt version and canonical digest.
17. Task-level terminal receipt without Registry linkage is insufficient. UNKNOWN, NOT_FOUND, timeout, nonterminal, invalid completion proof, stale claim generation or tuple mismatch never authorizes ACK.

### E. Exact ACK and Scope Lock release

18. Once an admission reservation exists, TenantDirectory must not reclaim or advance the claim generation for that operation/outbox/attempt while the admission or Task is unresolved. The pin remains durable beyond the original claim lease; it is not silently renewed or replaced by a later claim. Cancellation/release is permitted only through an explicit fail-closed recovery transition proving that no Ledger admission can exist and that any issued Grant is expired or otherwise unusable. UNKNOWN keeps the reservation and Scope Lock.
19. TenantDirectory validates the Registry-specific terminal receipt against the immutable pinned claim event and admission reservation in one transaction. Require exact equality of operation/outbox/attempt/`registryOperationDigest`/claim request/principal/pinned generation/JTI and tenant/project/environment; do not compare against a mutable latest-claim row.
20. That transaction alone may transition outbox to `ACKNOWLEDGED` and append exact terminal ACK evidence. Exact receipt replay is idempotent; conflicting replay fails; any generation other than the pinned admitted generation is rejected.
21. TenantRegistry validates both Ledger Registry terminal receipt and persisted Directory ACK receipt/event against current root, then appends resolution and releases Scope Lock in one local transaction.
22. No cross-DO ACID is assumed. Durable idempotent saga handles crash after claim reservation, Signer issuance, Ledger commit, receipt read, Directory ACK and before TenantRegistry unlock. No retry mints a new admission/claim generation after reservation or unlocks on uncertain evidence.

## 8. Logical changes required (design only)

**Ledger**
- Immutable Registry Admission Link keyed by stable admission identity and uniquely bound to operation/outbox/attempt/claim generation and admission reservation ID.
- Persist full linkage and digest atomically with Task Admission Receipt and Task.
- Exact-link replay verification; distinct Registry terminal receipt API.

**TenantDirectory**
- Active claim/outbox identity remains append-only.
- Persist an idempotent admission reservation that pins the exact claim tuple; after reservation, block claim-generation advance/reclaim until terminal ACK or explicit fail-closed cancellation.
- Atomic ACK operation consumes Registry-specific terminal receipt and validates the pinned claim event/reservation in the same transaction.
- Persist ACK receipt/event bound to linkage and Ledger terminal receipt digests.
- Map legacy `requestDigest` storage/API values to canonical `registryOperationDigest` explicitly.

**TenantRegistry**
- Retain admission root and Scope Lock while any stage is UNKNOWN.
- Resolve only after verified Ledger Registry receipt and Directory ACK.
- Recheck current root and lock owner inside release transaction.

**Scheduler and signers**
- Preserve separate Scheduler, Directory Policy Receipt, and independent Platform Admission Signer trust domains.
- Queue carries canonical root reference, not an alternate authorization.
- Platform Signer verifies both proofs and durable issuance/replay state.
- Do not add competing final-grant issuer `iss=tenant-directory` under the same Ledger trust contract.

## 9. Hostile acceptance matrix

| ID | Adversarial condition | Required result |
|---|---|---|
| RL-01 | Exact full linkage | Task and link atomically admitted |
| RL-02 | Missing linkage | Reject before writes |
| RL-03 | Wrong tenant/project/task/environment | Reject, zero partial writes |
| RL-04 | Wrong operation/outbox | Reject; no Task-ID inference |
| RL-05 | Wrong attempt/digest/acceptance receipt | Reject |
| RL-06 | Wrong claim request/principal/JTI | Reject |
| RL-07 | Claim generation differs from immutable admission-reservation pin | Reject; no ACK; a mutable later claim cannot replace the pinned generation |
| RL-08 | Registry generation confused with Task lease generation | Reject |
| RL-09 | Reused Grant/Scheduler/Directory JTI | Signer rejects Scheduler/Directory proof-JTI replay; Ledger rejects Grant-JTI replay in its atomic admission transaction |
| RL-10 | Exact Task/link replay | Return original receipt; no duplicate |
| RL-11 | Same idempotency identity, changed linkage | Conflict |
| RL-12 | Task without immutable Registry link | No Registry terminal receipt |
| RL-13 | COMPLETED Task with invalid/missing Completion Review | No Registry terminal receipt |
| RL-14 | UNKNOWN/NOT_FOUND/timeout/nonterminal | No ACK; no unlock |
| RL-15 | Wrong receipt attempt/generation | Directory rejects ACK |
| RL-16 | Exact ACK replay | Idempotent, one ACK event |
| RL-17 | Conflicting ACK replay | Conflict; existing ACK unchanged |
| RL-18 | Concurrent admission reservation vs claim/reclaim | Reservation pins one generation atomically; reclaim is blocked until terminal ACK or explicit fail-closed cancellation/recovery |
| RL-19 | Same reservation ID with same linkage digest | Idempotent; returns the same pinned claim tuple |
| RL-20 | Same reservation ID with changed linkage digest | Conflict; existing reservation and Scope Lock remain unchanged |
| RL-21 | Crash after reservation but before Signer/Grant/Ledger | Retry resumes the same reservation; UNKNOWN does not permit reclaim |
| RL-22 | Reservation cancellation while Ledger admission outcome is UNKNOWN | Reject cancellation; keep reservation and Scope Lock |
| RL-23 | Crash after Ledger commit before queue completion | Read-only reconciliation, no duplicate Task |
| RL-24 | Crash after Directory ACK before unlock | Verify durable ACK then release same lock |
| RL-25 | Crash before Directory ACK | Keep Scope Lock; retry same receipt |
| RL-26 | Concurrent Scope Lock resolution | One resolution event/unlock |
| RL-27 | Queue item conflicts with root/link | Quarantine queue item; no Registry/Ledger mutation |
| RL-28 | Signer/Ledger unavailable | Fail closed; unresolved claim retained |
| RL-29 | Key rotation/revocation during issue/replay | Explicit fenced outcome; no stale Grant |
| RL-30 | Failure after every local persistence write | Full local rollback; deterministic retry |
| RL-31 | Altered receipt digest or substituted reviewer proof | Reject; no ACK/unlock |

Use real Durable Object seams where practical. Mocking a terminal receipt or sharing only `taskId` is not sufficient cross-component evidence.

## 10. Implementation gates

1. Freeze and refresh exact source refs before coding; never treat moving branch names as evidence.
2. Add RED contract tests at Ledger and Directory consumer boundaries.
3. Implement Ledger immutable Registry linkage and atomic Task/receipt binding (INT-01B).
4. Implement distinct Registry terminal receipt (INT-01C).
5. Implement exact transactional Directory ACK with generation fence (INT-01D).
6. Gate TenantRegistry resolution/Scope Lock release on both receipts (INT-01E).
7. Adapt existing Scheduler queue to canonical Registry identity and read-only UNKNOWN reconciliation.
8. Run cross-DO crash/retry/race tests across Scheduler, Platform Signer, TenantRegistry, TenantDirectory and Ledger at one immutable SHA.
9. Run exact-head CI, secret scan, Sonar and hostile review. Staging/live migration needs separate authorization.
10. Keep each work package isolated in Draft PRs. Do not wholesale merge/cherry-pick PR #599/#603/#635/#637/#638.

## 11. Stop conditions and current disposition

- Do not use PR #638's direct `tenant-directory` issuer as final Ledger Grant while ADR-003 governs.
- Do not extend/reuse Tenant Execution Start signer keys or trust domain.
- Do not add Scheduler-side Directory claim as a second handoff.
- Do not treat Task-level terminal receipt as Registry claim proof.
- Never ACK/unlock on timeout, expiry, UNKNOWN, NOT_FOUND, nonterminal, incomplete completion proof, stale generation or tuple mismatch.
- Do not equate PR/CI status with runtime deployment or full Master Brain integration.

**Current disposition:** Architecture B is selected. PR #634 schema implementation has exact-head CI/scan/quality evidence, but INT-01A remains NOT ACCEPTED due to allowlist-necessity UNKNOWN and incomplete exhaustive failure injection. INT-01B through INT-01E are NOT IMPLEMENTED / NOT ACCEPTED. This document is an architecture/contract gate, not proof of operational integration.
