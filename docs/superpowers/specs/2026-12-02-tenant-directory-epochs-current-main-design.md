# TenantDirectory Versioned Authorization Freshness — Current Main Rebuild

**Date:** 2026-12-02
**Base:** `main` at `2d6934756a1e297fd9029aa6520cfc5c19b043e7`
**Scope:** TenantDirectory schema, authorization snapshots, context freshness, and real Durable Object regression tests.
**Deployment:** Not included. Production and Staging remain unchanged.

## Intent

Restore the versioned TenantDirectory authorization-freshness slice from the historical PR #434 onto current `main`, without merging its stale branch history. The directory must distinguish an old but valid schema migration from post-migration integrity loss. It must not recreate missing security state from an incomplete record.

## Why this rebuild is required

The historical PR #434 is based on `919b19ca3d3887352cdef06b03c668ead04fbce7`, while current `main` is `2d6934756a1e297fd9029aa6520cfc5c19b043e7`. Its branch metadata is non-mergeable and 21 commits behind the current base.

The old candidate correctly identified policy-scope epochs and membership versions as authorization-freshness controls, but its schema initializer unconditionally ran an `INSERT OR IGNORE` backfill for policy scopes. That could recreate a deliberately removed epoch row as epoch 1 when the Durable Object is reconstructed, even after schema v2 had already been marked complete. This contradicts the intended fail-closed behavior and can erase evidence of prior mutations.

## Goals

1. **Membership freshness:** Each membership mutation advances a monotonic membership version. A tenant context captures the version; later authorization rejects stale contexts.
2. **Policy freshness:** Each `(tenant, project, principal, action)` scope has a monotonic epoch. Any policy mutation affecting that scope increments the epoch in the same SQLite transaction as the policy mutation and audit event.
3. **Atomic revocation:** Membership suspension/revocation disables affected policies, advances each distinct affected scope once, and records the affected scopes in the same transaction.
4. **Snapshot consistency:** Authorization reads membership status/version, scope epoch, and selected rule in one synchronous Durable Object transaction.
5. **Migration integrity:** Only schema v1 → v2 migration may backfill baseline epoch 1 for legacy policy scopes. Once schema v2 is recorded, missing tables or missing epoch rows for persisted policy history are corruption and must fail closed, including after Durable Object reconstruction.
6. **Rollback integrity:** A fault during the revocation transaction must roll back membership state, policy status, epochs, and audit evidence together.

## Non-goals

- No public recovery API, Scheduler, Admission Receipt, Outbox, or Execution Permit activation.
- No changes to Provider credentials, Worker secrets, Wrangler bindings, or Cloudflare resources.
- No Staging/Production deployment, live tenant migration, or user data mutation.
- No redesign of identity-provider authentication or role vocabulary.
- No blanket rebase/merge of PR #434 or dependent admission stacks.

## Approaches considered

1. **Merge historical PR #434 directly.** Rejected: stale base, non-mergeable metadata, and the epoch-row resurrection risk after restart.
2. **Cherry-pick the entire historical branch.** Rejected: it carries inherited design documents and old dependency assumptions, making it difficult to prove minimal compatibility with current main.
3. **Selective current-main rebuild with TDD and hostile migration tests.** Selected: start from current main, port only the versioned TenantDirectory behavior, add tests before production code, and explicitly prove that a schema-v2 epoch row cannot be recreated after integrity loss.

## Contract

- `TenantDirectory.getActiveMembership({ tenantId, principalId })` returns the current active membership including a positive `version`.
- `resolveTenantContext` requires a positive safe-integer membership version and stores it in the immutable verified context.
- `TenantDirectory.authorizeProjectAction` requires `expectedMembershipVersion` and returns a decision bound to membership ID/version, policy scope epoch, and rule version.
- A mismatched membership version fails with `TENANT_DIRECTORY_MEMBERSHIP_VERSION_STALE`.
- Missing epoch state for a persisted policy scope fails with `TENANT_DIRECTORY_SCHEMA_CORRUPT`; it is never reconstructed once schema v2 is committed.
- A successful schema-v1 migration backfills baseline epoch 1 exactly once and then records schema v2 atomically with that backfill.

## Acceptance evidence

- Real Durable Object tests for v1→v2 baseline migration.
- Real Durable Object test for repeated initialization preserving a non-default epoch.
- Real Durable Object test for deleting an epoch row after v2 and invoking the constructor-equivalent initialization path; this must reject rather than recreate the row.
- Real Durable Object tests for exact/wildcard policy scopes, membership version staleness, revoke/suspend invalidation, one increment per distinct scope, and unaffected-scope isolation.
- Fault-injection test proving a SQLite abort rolls back membership, policies, epochs, and audit evidence atomically.
- Exact-head Connector CI, dependency audit, Wrangler syntax/dry-run, and Full History Secret Scan.
- No staging smoke or Production acceptance is inferred from CI-only results.

## Residual risk

This layer provides versioned authorization snapshots; it does not by itself prove end-to-end admission. Existing Hybrid Admission findings remain open: Receipt-to-Ledger projection, legacy `createTask` authority closure, Scheduler provenance, Outbox recovery, Execution Permit enforcement, signing-key custody, and side-effect fencing must be proven separately.
