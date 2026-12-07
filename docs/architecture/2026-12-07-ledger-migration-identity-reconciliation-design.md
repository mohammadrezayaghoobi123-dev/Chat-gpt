# Ledger Migration Identity Reconciliation Design

- Document ID: MB-DESIGN-LEDGER-MIGRATION-RECONCILIATION-001
- Version: 1.0.0-draft
- Snapshot date: 2026-12-07
- Status: Integration design on isolated branch; implementation not yet accepted
- Parent: Chat-gpt PR #605 head `8cf79c819fac274dbcc10c9c0c3302b89032dd8f`
- Candidate source under reconciliation: PR #608 head `a41ff5ddc838ec29b89312198a7066c3091adc9e`

## 1. Problem

The two candidate Ledger branches independently use the unique `orchestrator_schema_migrations.version=26` marker for unrelated schema changes:

- Parent #605 v26: immutable Lease-renewal receipts, one scope index and four integrity triggers.
- Candidate #608 v26: monotonic Admission keyset state, `signer_keyset_version` on Admission receipts and two integrity triggers.

The marker table has `version INTEGER PRIMARY KEY`. The current parent checks whether v26 is recorded and throws `LEDGER_SCHEMA_CORRUPT` if the Lease receipt table or its four triggers are absent. Therefore a database created by the candidate-only v26 shape cannot safely initialize the current-parent code.

No database was run or changed during the source audit. The defect is a statically established, order/prior-state-dependent migration identity collision.

## 2. Canonical migration proposal

Retain historical v26 rows as legacy provenance only. Introduce two unique canonical post-v26 migrations:

| New version | Canonical feature | Required invariant |
|---|---|---|
| 27 | Lease-renewal receipt storage | Table, scope index, four guards, no fabricated receipts |
| 28 | Admission keyset state | Singleton keyset table, nullable signer-keyset version on Admission receipts, two immutable/monotonic guards |

The integrated initializer must not infer the meaning of historical v26 from the version number alone. It must inspect the actual objects and validate their shape.

Fresh databases may move from v25 directly to v27/v28; migration IDs are unique, not necessarily contiguous. Existing v26 markers remain unchanged and are not rewritten to pretend that one branch's historical migration was the other's.

## 3. Idempotent initialization algorithm

Within Durable Object SQLite transactions:

1. Read the v26 marker and inspect both legacy object families:
   - Lease receipts table + expected columns/index/four triggers.
   - Admission keyset table + expected columns, the Admission receipt `signer_keyset_version` column and two triggers.
2. If v26 is present but neither feature family exists, fail closed. That state is inconsistent with either known historical migration and must not be silently normalized.
3. Ensure Lease receipt storage additively:
   - Create the table only when absent.
   - Create the scope index if absent.
   - Create the four exact triggers if absent.
   - Verify the table columns and constraints, index columns and trigger definitions.
   - Preserve all existing rows; do not backfill or synthesize Lease receipts.
   - Insert migration v27 only after every invariant is verified.
4. Ensure Admission keyset state additively:
   - Create the singleton table only when absent.
   - Add `signer_keyset_version` only when absent; keep existing rows NULL unless an independently approved backfill exists.
   - Create the two exact triggers if absent.
   - Verify table shape, receipt column and trigger definitions.
   - Preserve current keyset version/fingerprint; do not reset or lower it.
   - Insert migration v28 only after every invariant is verified.
5. The health/readiness response reports schema version 28 only when both feature families pass their full integrity checks.
6. Repeated initialization must make no changes after the first successful migration.

An existing partial table with an unexpected schema, wrong column definition, wrong trigger body or conflicting rows must fail closed rather than be overwritten. Repair is allowed only for a missing additive object whose existing table shape has been positively verified.

## 4. Compatibility matrix — mandatory tests

| Seed shape | Historical v26 row | Lease objects | Keyset objects | Expected result |
|---|---|---|---|---|
| Fresh/pre-v26 | absent | absent | absent | Create both; add v27 and v28; schema 28 |
| Parent #605 v26 | Lease description | complete | absent | Preserve Lease rows/guards; add keyset; add v27/v28; schema 28 |
| Candidate #608 v26 | Keyset description | absent | complete | Preserve keyset/version/fingerprint; add Lease; add v27/v28; schema 28 |
| Mixed complete | either historical description | complete | complete | Preserve both; normalize missing canonical markers; schema 28 |
| Interrupted initialization | marker or objects may be partial | partial | partial | Recover only exact missing additive objects after schema verification, otherwise fail closed |
| Unknown marker | v26 present | absent | absent | Fail closed; do not guess which migration ran |
| Stable second boot | v27 + v28 | complete | complete | Idempotent; no duplicate/lost rows or changed trust state |

The harness must assert:
- table and column definitions;
- all six trigger SQL bodies;
- the scope index definition;
- migration history rows and descriptions;
- existing sample Lease receipts and keyset state survive byte-for-byte/logically unchanged;
- no synthetic receipt, membership, admission or trust state appears;
- schema readiness returns `schemaVersion: 28`;
- `ensureSchema()` can run repeatedly without mutation;
- a bad/unknown shape fails closed with a stable diagnostic.

## 5. Hostile review

### Risks

- Bumping keyset to v28 without repairing the existing v26 precondition still leaves candidate-v26 databases unable to boot.
- Removing the parent check without validating table shape could mask interrupted or manually-corrupt migrations.
- Rewriting historical v26 records or backfilling receipts would destroy provenance and fabricate trust.
- Treating table existence alone as proof would miss missing or weakened triggers/indexes.
- A successful schema test does not prove a running Cloudflare Durable Object was deployed or that production data was migrated.

### Falsification criteria

Reject the implementation if any compatibility row fails, if any existing receipt/keyset data changes, if an old Lease is silently granted a renewal receipt, if keyset version/fingerprint can regress, if a missing guard passes readiness, or if repeated initialization creates duplicate migration records.

## 6. Change boundary and next step

This is a design document only. No `orchestrator-ledger.js`, test, migration, database, API contract, secret, Cloudflare resource, Main branch or Production environment has been changed by this document.

Next atomic implementation unit: implement the canonical v27/v28 ensure-and-verify behavior in `orchestrator-ledger.js`, add the compatibility-matrix test harness, and run the complete Connector CI on this isolated branch. Porting the remaining Platform Admission and Completion Evidence paths must wait until this migration unit is green.
