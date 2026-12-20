# TenantDirectory Versioned Authorization Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add monotonic membership versions and policy-scope epochs to TenantDirectory, with atomic mutation semantics and fail-closed schema-v2 integrity across Durable Object reconstruction.

**Architecture:** Keep TenantDirectory as the sole authority for membership and policy state. Capture membership version in an immutable tenant context, and read membership status/version, the policy-scope epoch, and the selected rule in one synchronous SQLite transaction. Migrate schema v1 to v2 once; after v2 is committed, missing epoch data is corruption and must never be reconstructed.

**Tech Stack:** Cloudflare Durable Objects + SQLite, JavaScript ES modules, Vitest with `cloudflare:test`, GitHub Actions.

**Spec:** `docs/superpowers/specs/2026-12-02-tenant-directory-epochs-current-main-design.md`

## Global Constraints

- Base commit: `2d6934756a1e297fd9029aa6520cfc5c19b043e7`.
- All TenantDirectory provisioning mutations still require the existing tenant-scoped signed admin assertion.
- Membership versions and policy-scope epochs are positive safe integers and monotonic.
- Legacy epoch backfill is permitted only while migrating schema v1 to v2.
- A schema-v2 directory with missing policy-scope history must fail closed; do not rebuild epoch rows heuristically.
- Policy update, scope-epoch increment, membership revocation/suspension, affected policy disabling, and audit evidence must commit or roll back together.
- No API route, Wrangler binding, secret, Cloudflare resource, staging deployment, production deployment, or live tenant data is changed in this plan.

## Review Focus

1. **Schema-v2 row loss before reconstruction:** A missing epoch with policy history must make initialization fail, not create epoch 1.
2. **Legacy schema migration:** Existing v1 policies get baseline epoch 1 exactly once; later initialization preserves epoch high-water values.
3. **Stale membership context:** A context captured before membership suspend/revoke/update must not authorize using the new membership state.
4. **Wildcard and exact rule overlap:** Both rules share one scope epoch; a single mutation advances that scope once, with exact-resource selection preserved.
5. **Transaction failure:** An injected SQLite abort during epoch update must leave membership, policy rows, epochs, and audit event count unchanged.

---

### Task 1: Pin migration and corruption behavior with real Durable Object tests

**Files:**
- Modify: `cloud-engineering-connector/cloudflare-test/tenant-directory.test.js`

**Interfaces:**
- Use existing `adaptersFor`, `configureDirectory`, `adminAssertion`, and `sha256` test helpers.
- Exercise the real `TenantDirectory.ensureSchema()` and `TenantDirectory.authorizeProjectAction()` methods through the real Durable Object stub.

- [ ] **Step 1: Add a v1-to-v2 migration test**
  - Create a tenant membership and one policy using the existing v1 public provisioning adapters.
  - Call the constructor-equivalent `ensureSchema()` path.
  - Assert `ping()` returns `{ ok: true, schemaVersion: 2 }`.
  - Assert exactly one epoch row exists with epoch 1 for the persisted policy scope.

- [ ] **Step 2: Add a repeated-initialization corruption test**
  - Create the same legacy membership/policy state and migrate to v2.
  - Delete its policy-scope epoch row.
  - Invoke `ensureSchema()` again, modeling Durable Object reconstruction.
  - Assert rejection with `TENANT_DIRECTORY_SCHEMA_CORRUPT` and assert the row remains absent.

- [ ] **Step 3: Run the focused test file to verify RED**
  - Run the focused `tenant-directory.test.js` test file through the repository's Cloudflare Vitest command.
  - Expected: both new tests fail because current main has no v2 epoch migration or integrity guard. The corruption test must fail by missing rejection, not by a test setup/import error.

### Task 2: Implement one-time, atomic schema-v1 to v2 migration

**Files:**
- Modify: `cloud-engineering-connector/identity/tenant-directory.js`
- Test: `cloud-engineering-connector/cloudflare-test/tenant-directory.test.js`

**Interfaces:**
- `ensureSchema()` remains the constructor-invoked initialization method.
- `ping()` returns the committed directory schema version.

- [ ] **Step 1: Implement the v1-only baseline backfill**
  - Read the committed schema version before creating the epoch table.
  - Create `tenant_policy_scope_epochs` with the composite key `(tenant_id, project_id, principal_id, action)`.
  - Only when the prior schema version is less than 2, backfill epoch 1 for persisted policy scopes.
  - Commit the epoch backfill and schema-v2 migration marker in the same `transactionSync` transaction.

- [ ] **Step 2: Add the schema-v2 startup integrity gate**
  - When schema version is already 2, require the epoch table to exist.
  - Detect any persisted policy scope whose matching epoch row is absent.
  - Throw `TENANT_DIRECTORY_SCHEMA_CORRUPT`; do not insert or infer missing rows.
  - Remove all unconditional epoch backfill behavior after schema v2.

- [ ] **Step 3: Run the focused tests**
  - Run the same focused `tenant-directory.test.js` tests.
  - Expected: migration succeeds; repeated initialization preserves valid epochs; missing v2 epoch fails closed and remains absent.

### Task 3: Add monotonic membership version and atomic policy-scope epochs

**Files:**
- Modify: `cloud-engineering-connector/identity/tenant-directory.js`
- Modify: `cloud-engineering-connector/identity/tenant-context.js`
- Test: `cloud-engineering-connector/cloudflare-test/tenant-directory.test.js`

**Interfaces:**
- `getActiveMembership({ tenantId, principalId })` includes the positive persisted membership `version`.
- `authorizeProjectAction({ tenantId, principalId, projectId, action, resourceDigest, expectedMembershipVersion })` requires a positive expected membership version.
- Authorization decision carries `membershipId`, `membershipVersion`, `policyScopeEpoch`, and `policyRuleVersion`.

- [ ] **Step 1: Add the policy-epoch mutation test**
  - Write policies for one exact resource and one wildcard resource in the same scope.
  - Assert the scope epoch advances from 1 to 2, exact matching remains higher priority, and the returned authorization decision reports epoch 2 and the selected rule version.

- [ ] **Step 2: Add the stale-membership test**
  - Capture a verified tenant context at membership version 1.
  - Suspend, update, or revoke that membership through the signed provisioning adapter.
  - Assert the old context is rejected as `TENANT_MEMBERSHIP_STALE` or the stable existing authorization error contract.

- [ ] **Step 3: Implement version propagation**
  - Include persisted membership version in the membership record.
  - Require a positive safe integer when resolving tenant context.
  - Freeze membership version in the context and pass it as `expectedMembershipVersion` to TenantDirectory.
  - Translate `TENANT_DIRECTORY_MEMBERSHIP_VERSION_STALE` into `TENANT_MEMBERSHIP_STALE`.

- [ ] **Step 4: Implement atomic epoch mutations**
  - Add `#advancePolicyScopeEpoch(sql, scope, now)`.
  - A policy upsert updates the policy rule, advances its scope epoch, and inserts the audit event in one `transactionSync`.
  - Suspending or revoking a membership disables all active affected policy rules and advances each distinct `(project, action)` scope once in the same transaction.
  - If a persisted policy scope has no epoch after v2, reject rather than initializing one.

- [ ] **Step 5: Implement snapshot-consistent authorization**
  - Read membership ID/status/version, epoch, and selected exact-or-wildcard rule in one synchronous transaction.
  - Reject stale membership versions.
  - Fail closed if policy history exists but the corresponding epoch is missing or invalid.
  - Return the immutable decision metadata needed by the context boundary.

- [ ] **Step 6: Run focused TenantDirectory and tenant-context tests**
  - Expected: version, freshness, epoch, and exact/wildcard behavior pass; existing default-deny behavior remains intact.

### Task 4: Prove atomic revoke/suspend and rollback boundaries

**Files:**
- Modify: `cloud-engineering-connector/cloudflare-test/tenant-directory.test.js`

**Interfaces:**
- Use real SQLite-backed TenantDirectory and signed provisioning assertions.
- Use a test-only SQLite trigger to inject a deterministic abort in the epoch update.

- [ ] **Step 1: Add distinct-scope revocation test**
  - Create exact and wildcard rules in one scope plus rules in other scopes.
  - Revoke one membership.
  - Assert every affected rule is disabled, each distinct affected scope increments once, unaffected scopes remain unchanged, and the audit record lists the exact affected scopes.

- [ ] **Step 2: Add rollback injection test**
  - Create membership and policy state.
  - Install a trigger that aborts the epoch update.
  - Attempt revocation and assert the operation rejects.
  - Assert membership version/status, policy status/version, epoch, and audit count all equal their pre-operation values.

- [ ] **Step 3: Run focused Durable Object tests**
  - Expected: revocation increments one epoch per distinct scope, and injected failure fully rolls back all side effects.

### Task 5: Port the context-contract fixtures to current main

**Files:**
- Modify: `cloud-engineering-connector/test/tenant-authorization.test.js`
- Modify: `cloud-engineering-connector/test/worker.test.js`
- Modify: `cloud-engineering-connector/test/write-hardening.test.js`

- [ ] **Step 1: Update membership fixtures**
  - Any mock membership returned by `getActiveMembership` includes a valid positive version.
  - Preserve realistic full structures; do not weaken authorization assertions or bypass the version requirement.

- [ ] **Step 2: Run Node authorization/worker/write-hardening tests**
  - Expected: exact current-main contracts pass with the new required version field.

### Task 6: Final verification and PR gate

**Files:**
- Review all changed source and test files.
- No deployment configuration changes are in scope.

- [ ] **Step 1: Run the complete Connector test suite**
  - Expected: all Node tests and all Cloudflare Durable Object tests pass, with no unhandled errors.
- [ ] **Step 2: Run dependency audit and syntax/Wrangler checks**
  - Expected: zero dependency vulnerabilities; JavaScript syntax and Production/Staging Wrangler dry-runs succeed.
- [ ] **Step 3: Run Full History Secret Scan**
  - Expected: PR diff and reachable Git-history/merge-resolution gates pass with zero unscanned commits.
- [ ] **Step 4: Re-read final diff and exact SHA**
  - Verify only the planned files changed; check no secrets, runtime config, schema migration outside TenantDirectory, or deployment steps were introduced.
- [ ] **Step 5: Keep Production disabled**
  - Do not deploy, migrate live tenant databases, or enable Hybrid Admission. The broader E2E authority, Receipt projection, Scheduler provenance, Outbox, Execution Permit, and signing-key custody blockers remain outside this slice.
