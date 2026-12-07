# Ledger Migration Identity Reconciliation Implementation Plan

> **For agentic workers:** Implement this plan task-by-task on the isolated integration branch. Use test-first commits and preserve the parent branch unchanged.

**Goal:** Reconcile the duplicate migration-v26 identity by ensuring Lease-renewal receipts and Admission keyset state through unique canonical migrations 27 and 28, while preserving both historical database shapes.

**Architecture:** Leave historical migration 26 as legacy provenance. Implement one idempotent schema-initialization path that verifies and adds missing Lease receipt objects before recording v27, then verifies and adds missing Admission keyset objects before recording v28. Fail closed on unknown or malformed shapes; never fabricate trust or receipt rows.

**Tech Stack:** Cloudflare Durable Objects SQLite, JavaScript, Vitest, `cloudflare:test`, GitHub Actions Connector CI.

**Spec:** `docs/architecture/2026-12-07-ledger-migration-identity-reconciliation-design.md`

## Global Constraints

- Work only on `integration/platform-admission-reconciliation-20261207`, based exactly on PR #605 head `8cf79c819fac274dbcc10c9c0c3302b89032dd8f`.
- Do not modify Main, PR #605, PR #608, Production, Cloudflare bindings, secrets or live databases.
- Historical migration v26 is not rewritten or deleted.
- Canonical migration 27 owns Lease-renewal receipt storage; canonical migration 28 owns Admission keyset state.
- Preserve all Lease-receipt columns, scope index and four integrity triggers.
- Preserve Admission keyset table, `signer_keyset_version`, no-delete trigger and monotonic-version/fingerprint trigger.
- No synthetic Lease receipts, Admission receipts, keyset versions or trust history.
- No dependency additions or unrelated refactors.
- Ledger readiness reports schema version 28 only after both feature families pass full integrity checks.

## Review Focus

- Candidate-v26 database with keyset state but no Lease table must not be rejected as corrupt solely because v26 already exists.
- Parent-v26 database with Lease receipts but no keyset state must preserve all Lease state while adding keyset objects.
- A v26 marker with neither known object family must fail closed instead of guessing.
- An interrupted migration with an existing valid table but a missing additive trigger may repair only that exact missing object; malformed existing schema must fail closed.
- Repeated initialization must preserve rows, versions, fingerprints, triggers and migration history without duplicate records.

---

### Task 1: Add failing compatibility tests for the candidate-v26 legacy shape

**Files:**
- Create: `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-migration-identity-reconciliation.test.js`
- Test utilities: use existing `ledgerFor(name)` and `runInDurableObject(ledger, callback)` patterns from `orchestrator-ledger-tenant-scope-migration.test.js`.

**Interfaces:**
- Consume: `env.ORCHESTRATOR_LEDGER`, `runInDurableObject`, `instance.ensureSchema()`, `instance.ping()`.
- Produce: tests that seed a known candidate-v26 SQLite shape using real SQL, call the real `ensureSchema()`, and assert canonical v27/v28 markers and schema invariants.

- [ ] **Step 1: Write `recovers_candidate_v26_keyset_state_without_losing_it`**
  - Start a real Durable Object Ledger instance.
  - Remove the Lease receipt table, its scope index and four Lease triggers.
  - Create the candidate-v26 keyset table and its two exact triggers.
  - Add the `signer_keyset_version` column to Admission receipts.
  - Set historical migration-v26 description to `Persist monotonic Platform Admission key trust state and signer keyset version in every Admission Receipt`.
  - Insert keyset singleton version 7 with fingerprint `aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`.
  - Call `instance.ensureSchema()`.
  - Assert `ping().ok === true`, `schemaVersion === 28`, keyset version/fingerprint unchanged, Lease receipt table plus four triggers exist, and no Lease receipt row was fabricated.
  - Assert canonical migration markers 27 and 28 exist once.

- [ ] **Step 2: Run the focused test through GitHub Actions**
  - Push the test-only commit to `integration/**`; Connector CI is configured on push for that branch family.
  - Expected RED: the current parent Lease-v26 guard throws `LEDGER_SCHEMA_CORRUPT` because v26 exists while the Lease receipt table/four triggers are absent.
  - Do not write production code before this expected failure is recorded.

### Task 2: Add the parent-v26 and fresh-v25 compatibility tests

**Files:**
- Modify: `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-migration-identity-reconciliation.test.js`

**Interfaces:**
- Reuse the same real Durable Object SQL fixture; no mocked database or production test-only method.

- [ ] **Step 1: Add `preserves_parent_v26_lease_receipts_and_adds_keyset_state`**
  - Seed a Lease row under the current parent schema by using a valid task/admission/lease fixture and the real insertion guard.
  - Keep historical v26 as the Parent Lease description.
  - Remove only Admission keyset objects and its signer-keyset column if present.
  - Call `ensureSchema()`.
  - Assert the Lease row is byte/logically unchanged, all four Lease triggers remain, keyset objects and two triggers appear, canonical v27/v28 markers exist, and schema version is 28.

- [ ] **Step 2: Add `upgrades_pre_v26_database_to_both_capabilities`**
  - Remove the v26 marker and both feature object families from a freshly initialized test instance.
  - Call `ensureSchema()`.
  - Assert Lease and keyset schema are complete, v27/v28 recorded exactly once, and no v26 row is fabricated by the new canonical path.

- [ ] **Step 3: Add `fails_closed_when_v26_has_no_recognized_schema_family`**
  - Remove Lease/keyset objects and triggers while retaining a v26 row with an unknown description.
  - Assert a stable `LEDGER_SCHEMA_CORRUPT` error and no synthetic schema state.

- [ ] **Step 4: Add `repairs_only_missing_additive_trigger_and_is_idempotent`**
  - Drop one expected Lease trigger from a valid Lease-v26 database.
  - Call `ensureSchema()` twice.
  - Assert the exact trigger is restored, existing data is unchanged, and no duplicate migration markers exist.

- [ ] **Step 5: Run the focused test file and record RED for every new behavior still unimplemented.**

### Task 3: Implement canonical v27 Lease-renewal schema initialization

**Files:**
- Modify: `cloud-engineering-connector/orchestrator-ledger.js` — `ensureSchema()`, current Lease migration block around lines 1717–1819 at parent SHA `8cf79c8...`.

**Interfaces:**
- Consumes: `this.ctx.storage.sql`, `orchestrator_schema_migrations`, current Lease-receipt DDL and trigger definitions.
- Produces: the exact Lease table, scope index and four guards; one v27 migration record after validation.

- [ ] **Step 1: Inspect historical v26 and known candidate keyset objects before migration.**
- [ ] **Step 2: Replace the v26 marker-as-Lease-identity assumption with shape-aware legacy detection.**
- [ ] **Step 3: Ensure Lease table/index/four triggers additively; validate existing columns/constraints and exact trigger SQL.**
- [ ] **Step 4: Insert migration 27 only after all Lease invariants pass.**
- [ ] **Step 5: Prove existing receipt rows remain unchanged and no synthetic rows are added.**

### Task 4: Implement canonical v28 Admission keyset state

**Files:**
- Modify: `cloud-engineering-connector/orchestrator-ledger.js` — add the Admission keyset state block from the candidate behavior, but use canonical version 28.

**Interfaces:**
- Consumes: v27-complete Lease path, `orchestrator_task_admission_receipts`, existing keyset table and trust state.
- Produces: keyset singleton table, nullable `signer_keyset_version` receipt column, two integrity triggers and one v28 marker.

- [ ] **Step 1: Ensure keyset table and receipt column additively, without resetting existing trust state.**
- [ ] **Step 2: Ensure no-delete and monotonic-version/fingerprint triggers.**
- [ ] **Step 3: Verify complete schema and insert v28 only after validation.**
- [ ] **Step 4: Keep historical v26 description untouched.**

### Task 5: Update Ledger readiness and schema assertions

**Files:**
- Modify: `cloud-engineering-connector/orchestrator-ledger.js` — `ping()` and schema-integrity checks.
- Modify: any migration tests that assert schema version 26, only where the value is the current overall schema version.

**Interfaces:**
- Consumes: complete v27/v28 schemas.
- Produces: `ping().schemaVersion === 28` only when both Lease and Admission keyset integrity checks pass.

- [ ] **Step 1: Add Lease table/index/four trigger integrity checks to readiness.**
- [ ] **Step 2: Keep Admission keyset table/column/two trigger checks.**
- [ ] **Step 3: Assert readiness is false when any required invariant is missing or malformed.**
- [ ] **Step 4: Run all migration compatibility tests.**

### Task 6: Full verification and hostile review

**Files:**
- No new source files unless a discovered regression requires a focused test.

- [ ] **Step 1: Run `npm test` from `cloud-engineering-connector` via Connector CI.**
  - Expected: all tests pass, including the complete migration matrix and all existing Lease/Admission/Review tests.
- [ ] **Step 2: Run `npm run check` via the same CI.**
- [ ] **Step 3: Require Full History and Allowlist Integrity results for the exact final commit.**
- [ ] **Step 4: Inspect the complete diff against the exact #605 parent and perform hostile review of migration ordering, row preservation, trigger integrity, schema reporting and unknown states.**
- [ ] **Step 5: Stop before Staging deployment. The migration branch must not modify live databases or Production.**

