# Orchestrator Ledger Migration v26/v27 Compatibility Contract

- Document ID: MB-ARCH-MIGRATION-026-027
- Version: 1.1.0-draft
- Snapshot date: 2026-12-07
- Status: Implemented compatibility contract for PR #610; no live database mutation or deployment authorized

## 1. Problem statement

The current PR #605 parent and PR #608 candidate independently use the same unique key in `orchestrator_schema_migrations`:

| Exact source | v26 meaning | Required objects |
|---|---|---|
| PR #605 head `8cf79c819fac274dbcc10c9c0c3302b89032dd8f`, Ledger blob `f43f7033c7050253f4d7594d4c41ab906e479afe` | Directory-signed Lease-renewal receipt persistence and atomic consumption | `orchestrator_lease_renewal_receipts`, index, four guards |
| PR #608 head `a41ff5ddc838ec29b89312198a7066c3091adc9e`, Ledger blob `ee5a8e1a6417bd29e021e4caa8afbeb5e63e299a` | Monotonic Admission keyset state and version binding on Admission Receipt | `orchestrator_admission_keyset_state`, `signer_keyset_version`, two guards |

The migration registry has `version INTEGER PRIMARY KEY`. Two independent schema capabilities cannot both own the same migration identity.

The parent detects a recorded v26 marker without its Lease receipt table/four triggers and fails closed with `LEDGER_SCHEMA_CORRUPT`. Therefore the previous candidate-v26 marker can cause a valid candidate DB to fail when booted by the current parent.

## 2. Canonical migration ownership

The integration target is:

- v25: existing membership authorization fences and revocation receipts (unchanged).
- v26: Lease-renewal immutable receipt, index, four guards and atomic permit-consumption contract (preserve current parent exactly).
- v27: Admission keyset state, signer-keyset-version binding and two monotonicity/immutability guards (port candidate capability without reusing v26).

`ping().schemaVersion` becomes 27 only after both v26 and v27 invariants are verified. No v25/v26 downgrade or data rewrite is allowed. During a recognized S2 repair only, the v26 migration description is normalized from the exact legacy Admission-v26 description to the canonical Lease-v26 description after Lease objects pass validation; the migration version and `applied_at` remain unchanged. This makes legacy recognition one-time even if the v27 marker is later lost.

## 3. Compatibility rules

The initializer must inspect the migration marker and actual SQLite objects before deciding how to proceed.

### 3.1 Valid starting shapes

**S0 — pre-v26**
- v26 marker absent.
- Lease receipt table/four guards absent.
- Admission keyset state/table, signer column and two guards absent.
- Expected result: apply v26 Lease objects, then v27 Admission objects and markers.

**S1 — current-parent-v26**
- v26 marker present.
- Lease receipt table/index/four guards complete.
- Admission keyset table/column/two guards absent.
- Expected result: preserve every Lease receipt and trigger; apply v27 Admission objects; record v27 only after verification.

**S2 — legacy-candidate-v26**
- v26 marker present, historically used for Admission keyset.
- Admission keyset table, signer column and two guards complete.
- Lease receipt table/four guards absent.
- Expected result: recognize this exact known legacy shape only when the exact legacy v26 description, complete Admission keyset state, absence of Lease artifacts, and absence of v27 marker all agree; preserve all Admission keyset rows and guards; add Lease receipt table/index/four guards without fabricating any receipt; after Lease invariants pass, normalize only the v26 description to the canonical Lease-v26 identity; record canonical v27 only after both capabilities verify.

**S3 — both capabilities already present**
- v26 marker present and Lease objects complete.
- Admission keyset objects/column/guards complete.
- v27 marker absent (or already present and correct).
- Expected result: preserve all rows/guards; if v27 is absent, add it only after full invariant checks; the v26 description must already be canonical Lease-v26; repeated initialization is idempotent.

### 3.2 Invalid/partial shapes

**S4 — ambiguous or malformed state**
- v26 marker exists but neither complete S1 nor complete S2 is recognizable; or a canonical Lease-v26 marker exists while Lease artifacts are missing/incomplete (even if v27 is absent); or a table/column exists with missing/incorrect required triggers; or v27 marker exists without the complete Admission keyset objects; or object definitions do not match the canonical contract.
- Expected result: fail closed with `LEDGER_SCHEMA_CORRUPT`; do not silently repair a state that may reflect manual mutation or corruption; do not insert migration markers; do not fabricate trust state.

The initializer must not infer the meaning of v26 from its free-form description alone. The migration version and actual object/trigger definitions are the authoritative compatibility evidence.

## 4. Atomicity and ordering

The existing schema initializer is transaction-backed. Keep schema detection, allowed legacy-shape recognition, creation of missing canonical objects, final integrity checks and migration marker insertion inside the appropriate transaction boundary.

Required order:
1. Read migration markers.
2. Read `sqlite_master` objects and trigger SQL.
3. Read `PRAGMA table_info` for `orchestrator_task_admission_receipts`.
4. Classify state as exactly S0/S1/S2/S3 or S4.
5. Apply only the additive objects needed by the recognized shape.
6. Verify all columns/indexes/triggers and no unintended data change.
7. For S2 only, normalize the v26 description to canonical Lease-v26 after Lease invariants pass, preserving the version and `applied_at`; then record v27 only after Admission keyset invariants pass.
8. Return schemaVersion 27 only when both capabilities are complete.

No synthetic Lease receipt, Admission receipt, keyset row, membership assertion or other trust history may be backfilled.

## 5. Mandatory migration tests

1. S0 → S3: full upgrade from pre-v26 baseline.
2. S1 → S3: parent-v26 DB adds only Admission v27.
3. S2 → S3: candidate-v26 DB adds only Lease v26 and canonical v27 marker while preserving keyset state.
4. S3 restart: no extra markers, no changed rows, no duplicate triggers or indexes.
5. S4 with marker but no objects: fail closed.
6. S4 with Lease table but missing one of four guards: fail closed.
7. S4 with keyset table but missing one of two guards: fail closed.
8. S4 with `signer_keyset_version` absent after v27 marker: fail closed.
9. Inject SQL failure before final marker: transaction rolls back without partial state.
10. Verify Lease receipts are never synthesized for pre-existing active Leases.
11. Verify Admission keyset state is never fabricated; existing version/fingerprint survive byte-for-byte.
12. Verify `ping()` returns healthy schemaVersion 27 only on complete S3; corrupt states fail/return unhealthy according to the existing API contract.
13. After S2 repair, delete the v27 marker and remove Lease artifacts; initialization must fail closed without recreating Lease receipts or rewriting migration markers.

## 6. Security constraints

- Preserve Lease permit JTI one-time use, reservation and operation idempotency, exact request digest, Tenant/project/task/principal/membership/worker binding, Lease generation fencing and atomic receipt/Lease write.
- Preserve Admission keyset monotonic version, same-version fingerprint immutability, verify-only grace and emergency revocation semantics.
- No downgrade, marker deletion, version reuse, broad exception, runtime secret read or production migration is allowed.
- Test evidence must use isolated SQLite/Durable Object fixtures and synthetic identifiers only.

## 7. Change boundary

The compatibility implementation and regression tests are present on PR #610. Tests use isolated Durable Object/SQLite fixtures and synthetic identifiers. No live database, Staging environment, Production service, secret, or deployment was changed.
