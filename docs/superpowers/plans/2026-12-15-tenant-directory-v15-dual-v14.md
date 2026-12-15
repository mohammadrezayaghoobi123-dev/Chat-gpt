# TenantDirectory v15 Dual-v14 Migration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Converge the two incompatible TenantDirectory Registry claim schema-v14 shapes into one verified, forward-only, restart-safe schema v15 and enforce the canonical claim/expiry policy.

**Architecture:** Keep the existing TenantDirectory Durable Object and its Cloudflare SQLite storage boundary. Add a focused migration helper that classifies the exact v14 source shape from `sqlite_master`, `PRAGMA table_info`, indexes, and trigger definitions, then performs DDL, evidence preservation, quarantine, integrity revalidation, and the v15 ledger insert in one `transactionSync`. Update claim runtime only after the canonical schema and regression tests exist; preserve historical evidence as explicitly legacy/unverified.

**Tech Stack:** JavaScript ES modules, Cloudflare Durable Objects SQLite, `transactionSync`, Vitest with `@cloudflare/vitest-plugin`.

**Spec:** `docs/architecture/2026-12-10-tenant-directory-claim-schema-v15-reconciliation.md`.

## Global Constraints

- Canonical schema version is **15**; schema-v14 PR #618 and PR #631 shapes are distinct and must both be recognized.
- Unknown, partial, contradictory, or malformed schema shapes fail closed without writing migration version 15.
- Never synthesize historical principal, assertion JTI, claim digest, signed assertion, or claim event time.
- Historical incomplete provenance is explicitly `LEGACY_UNVERIFIED`; pre-v15 `LEASED` rows are quarantined to `OPERATOR_HOLD` and cannot dispatch.
- Lease expiry alone never authorizes a new claim generation; ambiguous delivery remains `UNKNOWN` or `OPERATOR_HOLD`.
- Migration DDL, evidence preservation, quarantine, integrity checks, and version marker must be one atomic SQLite transaction; runtime proof must come from Cloudflare SQLite tests.
- No live Durable Object migration, deployment, Cron activation, real tenant enrollment, permit activation, Main/Production mutation, or merge during this work.

## Review Focus

- Ledger says v14 but source columns/indexes/triggers are from the other v14 candidate — classifier must reject or select exactly one shape.
- Duplicate or orphaned claim rows/events — migration must preserve evidence and abort rather than normalize away contradictions.
- Active LEASED rows without full v15 provenance — migration must preserve a snapshot and quarantine them.
- Interrupted DDL/data migration — rollback must leave no v15 marker and no partial dispatchable state.
- Expired lease or stale worker retry — runtime must not issue another generation without authoritative negative-delivery reconciliation.

---

### Task 1: Characterize and classify the two v14 source schemas

**Files:**
- Create: `cloud-engineering-connector/identity/tenant-directory-registry-claim-migration.js`
- Test: `cloud-engineering-connector/cloudflare-test/tenant-directory-registry-v15-migration.test.js`

**Interfaces:**
- Produces `classifyTenantDirectoryRegistryClaimSchema(sql)` returning exactly `"V14_618"`, `"V14_631"`, or `"V15"`; unknown combinations throw `TENANT_DIRECTORY_SCHEMA_UNSUPPORTED`.
- Classification must include exact outbox columns, claim-event table/columns, named unique indexes, and normalized trigger SQL; version number alone is never sufficient.

- [ ] Add real Durable Object tests for PR #618 v14, PR #631 v14, and a hybrid shape.
- [ ] Run the focused Cloudflare test and record expected RED on missing v15 classification/migration.
- [ ] Implement the classifier with strict, mutually exclusive shape predicates.
- [ ] Run focused tests; verify known shapes classify and hybrid fails closed.
- [ ] Commit the classifier/test slice.

### Task 2: Implement atomic, evidence-preserving v15 migration

**Files:**
- Modify: `cloud-engineering-connector/identity/tenant-directory-registry-claim-migration.js`
- Modify: `cloud-engineering-connector/identity/tenant-directory.js`
- Test: `cloud-engineering-connector/cloudflare-test/tenant-directory-registry-v15-migration.test.js`

**Interfaces:**
- Produces `migrateTenantDirectoryRegistryClaimSchemaV15(ctx, nowMs)`.
- The migration creates the canonical claim columns, claim-event provenance fields, append-only migration-evidence table, required unique indexes and guards.
- It preserves v14 evidence without fabricating missing fields, quarantines every pre-v15 LEASED row, verifies the final schema and only then appends migration version 15.

- [ ] Add tests for v14-618 and v14-631 convergence, migration idempotency, evidence preservation, and LEASED quarantine.
- [ ] Add a transaction rollback test that injects a schema-object conflict and verifies no v15 marker or partial schema changes survive.
- [ ] Run the focused tests and verify RED for each missing behavior.
- [ ] Implement the migration inside one Cloudflare `transactionSync` boundary.
- [ ] Run focused Cloudflare tests and verify both source shapes converge to byte-equivalent required schema contracts.
- [ ] Commit the migration slice.

### Task 3: Enforce v15 readiness and canonical runtime claim semantics

**Files:**
- Modify: `cloud-engineering-connector/identity/tenant-directory.js`
- Modify: `cloud-engineering-connector/orchestrator-worker-identity.js` only if the assertion contract requires a new bound claim field.
- Test: `cloud-engineering-connector/cloudflare-test/tenant-directory-registry-v15-migration.test.js`
- Test: existing Registry outbox claim tests under `cloud-engineering-connector/cloudflare-test/`

**Interfaces:**
- `ping()` reports ready only for verified schema v15, complete claim columns, indexes, triggers, migration evidence, and no ambiguous LEASED legacy row.
- A new claim persists the exact verified principal, claim request ID, canonical claim request digest, assertion JTI, generation, and server-derived lease.
- Exact active replay is idempotent; competing claims are rejected; expiry transitions to non-dispatchable UNKNOWN and never reclaims automatically.

- [ ] Add behavioral tests for exact replay, request-ID reuse with different content, JTI reuse, active competing claim, expired lease, and stale worker return.
- [ ] Run focused tests and verify RED.
- [ ] Implement the smallest runtime change satisfying the v15 contract.
- [ ] Run all TenantDirectory Registry tests and verify GREEN.
- [ ] Commit the runtime slice.

### Task 4: Full integration verification and downstream contract refresh

**Files:**
- Modify: `cloud-engineering-connector/cloudflare-test/tenant-directory.test.js` and other schema-version expectations.
- Modify: `docs/architecture/2026-12-10-tenant-directory-claim-schema-v15-reconciliation.md` only to record implemented evidence and residual limits.
- Modify: `docs/CONTRACTS/MASTER_BRAIN_CROSS_REPOSITORY_ACCEPTANCE_MATRIX.md` in the Master_Brain repository after exact-head evidence exists.

- [ ] Run `npm test`, `npm run check`, and `npm audit` on the exact candidate SHA.
- [ ] Inspect all exact-head workflow runs, job logs, and skipped staging steps; do not infer pass from missing jobs.
- [ ] Run Full History Secret Scan and Gitleaks Allowlist Integrity on the exact SHA.
- [ ] Reconcile the new parent into Scheduler/Terminalization branches using explicit ancestry-preserving merges only after CI passes.
- [ ] Update the cross-repository acceptance matrix with exact SHAs, run IDs, and unresolved gates.
- [ ] Keep PRs Draft and unmerged; no live migration or deployment.
