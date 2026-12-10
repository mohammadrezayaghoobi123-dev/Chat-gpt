# INT-01B Implementation Plan

**Date:** 2026-12-11  
**Design:** `docs/architecture/2026-12-11-registry-ledger-linkage-int-01b-design.md`  
**Base snapshot:** PR #641 `f52aaf0748da27c4fe122366485170fcbd7a98c5`  
**Execution policy:** atomic commits; tests before production code; no merge/deploy/live migration.

## Workstream 0 — Freeze and contract tests
- Refresh parent PR #641 and this branch HEAD before each write.
- Add a canonical Registry linkage fixture using repository `canonicalJson` and `sha256Canonical`.
- Add RED Durable Object tests for absent linkage, field mutation, digest-domain substitution, and same-admission changed-linkage replay.
- Run the focused Ledger admission test workflow and record the exact failing assertion before implementation.

## Workstream 1 — TenantDirectory claim reservation
- Add an additive TenantDirectory schema migration for an immutable admission-reservation record; validate exact columns, indexes, triggers and migration marker.
- Add a narrowly scoped authenticated reservation operation that reads the exact immutable operation root, attempt, outbox and append-only claim event in the named TenantDirectory DO.
- Pin admission ID, linkage digest, claim request ID, fixed principal, generation, claim assertion JTI and server-derived lease identity.
- Same ID + same digest is idempotent; same ID + changed digest conflicts; missing/stale claim fails closed.
- Make ordinary reclaim/generation advance reject a pinned outbox.
- Test concurrency, replay, changed digest, stale generation, cross-tenant namespace, and rollback.
- Do not create a live schema migration or deploy this migration in this PR.

## Workstream 2 — Canonical proof binding
- Extend the canonical Task Admission request with explicit Registry linkage and digest-domain names.
- Extend Scheduler Assertion and Directory Policy Receipt claims to bind the exact same Registry linkage digest and Registry operation digest.
- Directory signer must validate the reservation through the TenantDirectory authority; it must not accept caller-authored claim-generation fields as authority.
- Preserve the independent Platform Admission Signer and its separate key domain.
- Extend Signer validation so the final Grant signs the full Registry linkage identity and digest.
- Test altered linkage, missing fields, wrong tenant/project/task/environment, expired proof, replayed JTI and digest aliasing.

## Workstream 3 — Ledger atomic linkage
- Add a Ledger additive schema migration for an immutable Registry linkage record keyed by admission ID and uniquely fenced by operation/outbox/attempt/claim generation.
- Validate Grant claims and recompute the linkage digest at Ledger; never trust a caller-provided digest without recomputation.
- Include Registry linkage equality in the existing idempotent Task replay path.
- Persist linkage in the same SQLite transaction as Grant JTI consumption, Task, Admission Receipt, Task Outbox/Claim Candidate and keyset high-water.
- Add failure injection after every persistence write and assert full rollback.
- Legacy rows remain explicitly unlinked; no inference/backfill from Task ID.

## Workstream 4 — Scheduler transport and recovery
- Extend the existing intent contract and persisted queue record to carry only a reference to the canonical admission root plus the verified immutable linkage object/digest.
- Validate that queue transport fields match the authoritative TenantDirectory reservation before requesting proofs.
- On timeout/UNKNOWN, perform read-only exact-scope reconciliation; never mint a new claim generation or infer linkage from Task ID.
- Ensure queue retry and lease recovery cannot overwrite a pinned admission identity.

## Workstream 5 — Integration and hostile review
- Run focused TenantDirectory, Scheduler, Directory Signer, Platform Signer and Ledger Durable Object suites.
- Run all repository tests and the full PR CI/security workflows.
- Review every changed SQL statement for transaction boundaries, uniqueness, immutable triggers, and migration re-entry.
- Review every API boundary for unknown fields, caller-controlled identity, stale claim state, tenant confusion, digest substitution, replay and TOCTOU.
- Verify exact PR HEAD and CI run SHA; report skipped staging smoke honestly.

## Explicit follow-on boundaries
- INT-01C: Registry-specific terminal receipt from Ledger.
- INT-01D: TenantDirectory exact ACK receipt/event.
- INT-01E: TenantRegistry resolution and Scope Lock release.
- INT-01B must not be deployed before the follow-on ACK/recovery chain is implemented and accepted. UNKNOWN keeps the reservation and Scope Lock.

## Stop conditions
Stop without widening scope if:
- Parent PR #641 moves unexpectedly and changes source assumptions.
- The current Registry claim/acceptance records cannot prove the full linkage tuple without reconstructing missing data.
- Existing signer proof fixtures or keyset contracts reveal incompatible issuers/audiences.
- A transaction cannot atomically include every Ledger admission write.
- Tests require mocks that bypass the real Durable Object authority boundary.
- A safe reservation release path cannot be specified without crossing into INT-01D.
