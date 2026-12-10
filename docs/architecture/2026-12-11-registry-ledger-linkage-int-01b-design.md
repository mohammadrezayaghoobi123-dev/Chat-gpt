# Registry-to-Ledger Admission Linkage — INT-01B Design

**Date:** 2026-12-11  
**Status:** Implementation design; review required before merge  
**Base:** PR #641 head `f52aaf0748da27c4fe122366485170fcbd7a98c5`  
**Parent chain:** PR #641 → PR #640 → PR #634  
**Scope:** INT-01B only; no merge, deployment, production authorization, secrets, or live Durable Object migration.

## 1. Problem statement

The current Platform Admission proof chain can authorize a Task using Scheduler and TenantDirectory policy proofs, but it does not durably prove that the Task was admitted from one exact TenantRegistry operation, outbox row, attempt, and active Directory claim generation. A shared `taskId` or `tenantId` is insufficient to establish that relationship.

The governing contract is `docs/architecture/2026-12-10-platform-admission-registry-ledger-integration-contract.md`. Its canonical Registry linkage is authoritative data, not caller-supplied metadata reconstructed after Task creation.

## 2. Authority boundaries

- **TenantRegistry:** authoritative immutable admission root, environment, operation identity, acceptance/change receipt and Scope Lock.
- **TenantDirectory:** authoritative operation/outbox/attempt and append-only claim evidence; owns the durable admission reservation that pins one exact claim tuple.
- **Scheduler:** bounded delivery and workload provenance only; queue state is not an admission authority.
- **Directory Policy Signer:** signs allow-only policy receipt after independently validating the pinned Registry linkage and current membership/policy.
- **Independent Platform Admission Signer:** verifies Scheduler Assertion + Directory Policy Receipt and issues the ADR-003 Grant. It remains the only final Grant issuer.
- **OrchestratorLedger:** verifies the Grant and atomically persists Task, Admission Receipt, immutable Registry linkage and Task Outbox/Claim Candidate.

No cross-Durable-Object ACID guarantee is claimed. The protocol is a fail-closed, idempotent saga.

## 3. Canonical linkage contract

Introduce a versioned canonical object with these exact semantic fields:

- `linkageVersion`
- `tenantId`, `projectId`, `taskId`, `environment`
- `admissionId`, `operationId`, `outboxId`, `attemptNumber`
- `registryOperationDigest` (maps from existing TenantDirectory `requestDigest`)
- `registryAcceptanceReceiptDigest`
- `claimRequestId`, `claimPrincipal`, `claimGeneration`, `claimAssertionJti`, `claimLeaseUntil`

The canonical digest is `registryLinkageDigest = SHA-256(canonicalJson(linkage))`, using the repository's existing canonicalization primitive. No alternate canonicalizer is introduced.

Digest domains are strictly separate:
- `registryOperationDigest`: TenantDirectory Registry operation/attempt payload.
- `taskAdmissionRequestDigest`: ADR-003 Task Admission request including Registry linkage digest.
- `taskDigest`: canonical Task payload.
- `registryLinkageDigest`: complete versioned Registry linkage object.
- `grantDigest`: exact final Grant bytes.

Registry `claimGeneration` is not Ledger execution/review `leaseGeneration`.

## 4. Protocol and atomicity

### 4.1 Pin the authoritative claim

Before a Directory Policy Receipt is signed, TenantDirectory must atomically reserve the exact operation/outbox/attempt and active claim tuple. The reservation is immutable and idempotent only for the same `admissionId` and `registryLinkageDigest`. A different tuple or digest conflicts.

The reservation pins the claim request, fixed principal (`orchestrator-ledger`), generation, assertion JTI and server-derived lease identity. After pinning, normal reclaim/generation advance is blocked. UNKNOWN never releases the reservation or Registry Scope Lock.

### 4.2 Carry linkage through ADR-003 proofs

Scheduler Assertion and Directory Policy Receipt bind the same `registryLinkageDigest`, `registryOperationDigest`, `taskAdmissionRequestDigest` and `taskDigest`.

The independent Platform Admission Signer verifies both proof chains and signs all linkage identity/digest claims into the final Grant. Preserve issuer/audience and key-domain separation:
- Scheduler → Platform Admission Signer
- TenantDirectory → Platform Admission Signer
- Platform Admission Signer → OrchestratorLedger

Do not introduce a TenantDirectory final Grant issuer or reuse execution-start signer keys.

### 4.3 Ledger-local atomic commit

Within one Ledger SQLite transaction, validate exact linkage and commit:
1. final Grant JTI consumption;
2. Task creation or exact idempotent replay;
3. immutable Task Admission Receipt;
4. immutable Registry linkage record;
5. initial Task Outbox / Claim Candidate;
6. applicable signer keyset high-water update.

Missing or malformed linkage is rejected before mutation. Same Task/idempotency key with a different linkage digest is a conflict. Any local persistence failure rolls back all writes in this transaction.

## 5. Implementation boundary

INT-01B delivers:
- canonical linkage validation/digest contract;
- TenantDirectory durable admission reservation and claim-generation fence;
- Scheduler and Directory proof propagation;
- independent Signer Grant binding;
- Ledger immutable linkage persistence in the Task-admission transaction;
- exact replay/conflict and transaction rollback tests.

INT-01B does **not** claim terminal Registry resolution. Separate follow-on gates remain:
- **INT-01C:** Ledger Registry-specific terminal receipt;
- **INT-01D:** TenantDirectory exact ACK receipt/event;
- **INT-01E:** TenantRegistry Scope Lock release after both proofs.

Because INT-01D is not part of this change, the new reservation must not be deployed to a live environment until its terminal ACK/recovery path is implemented and accepted. This branch is code/test evidence only.

## 6. Failure and hostile-case requirements

Reject and prove zero partial writes for:
- missing linkage or any missing required identity;
- wrong tenant/project/task/environment/operation/outbox/attempt;
- mismatched Registry operation or acceptance receipt digest;
- wrong claim request/principal/generation/JTI/lease;
- claim-generation confusion with Ledger lease generation;
- changed linkage on idempotent replay;
- replayed or cross-bound Scheduler/Directory proof JTI;
- Grant replay or keyset rollback;
- expired/stale claim, policy proof or Grant;
- concurrent reservation vs claim reclaim;
- failure after each Ledger transaction write.

Retry with identical admission ID + linkage digest returns the same reservation/Task/receipt. Retry with changed content is a conflict. UNKNOWN preserves the pin and Scope Lock.

## 7. Migration and compatibility policy

- No live migration or deployment is authorized.
- Any schema version increment must be append-only and additive, with exact schema/trigger/index validation and migration tests.
- Existing rows without Registry linkage remain explicitly unlinked; do not infer or backfill linkage from `taskId`.
- Do not rewrite existing immutable receipts or reinterpret legacy `requestDigest` fields.
- Preserve PR #641's current proof/JTI and keyset anti-rollback guarantees.

## 8. Acceptance gates

1. Tests demonstrate RED against the missing behavior before implementation.
2. Focused Durable Object tests pass for reservation, proof binding, Ledger atomic linkage and exact replay/conflict.
3. Failure injection proves transaction rollback at every write boundary.
4. Existing Platform Admission, TenantDirectory v15/v16, TenantRegistry and Ledger suites remain green.
5. Full repository CI and secret scan pass on the exact new PR HEAD.
6. Hostile review finds no bypass through queue metadata, mutable latest-claim state, shared Task ID, digest aliasing, replay, crash, or rollback.
7. INT-01B remains Draft/unmerged. No staging or production readiness is inferred from unit/CI success.

## 9. Source snapshot

The initial implementation base was refreshed before branch creation:
- PR #641: `f52aaf0748da27c4fe122366485170fcbd7a98c5`
- PR #640: `949270560de41437ba04d70dccb4bcd31e246a8e`
- PR #634: `37b838bb2b7c6f821e02ff2c2190968568c5c0b5`

Before each source write, refresh PR #641 and this branch head; abort on unexpected movement and reconcile concurrent commits rather than overwriting them.
