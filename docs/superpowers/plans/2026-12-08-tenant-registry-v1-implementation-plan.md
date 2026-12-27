# Tenant Registry v1 Runtime Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Implement the approved TenantRegistry v1 control-plane contract with durable, fail-closed tenant catalog and lifecycle, immutable snapshots, operation admission, audit, and bounded downstream reconciliation while keeping all unresolved trust and rollout gates disabled.

**Architecture:** Add one environment-isolated SQLite Durable Object named `TenantRegistry`. Keep TenantDirectory as the downstream membership/reconciliation authority and OrchestratorLedger as the receipt authority. Every Registry state mutation, JTI consumption, and audit append is one local `transactionSync`; cross-DO work uses durable outboxes and immutable receipts. No Cron, real tenant enrollment, key provisioning, Staging/Production mutation, or deployment is included.

**Tech Stack:** JavaScript ES modules, Cloudflare Workers/SQLite Durable Objects, Wrangler, Node test runner, Vitest + `@cloudflare/vitest-plugin`.

**Spec:** `docs/architecture/2026-12-08-tenant-registry-design-amendments.md`; hostile review: `docs/security/2026-12-08-tenant-registry-hostile-review.md`.

## Global Constraints

- Environment isolation is mandatory for every tenant, snapshot, run, operation, permit, and receipt.
- Hard catalog bound: 500 tenant records per environment.
- Snapshot page size: at most 50; maximum 8 unexpired snapshots; snapshot TTL: 60 minutes.
- One run creates at most 500 operation roots and dispatches at most 50 tenants.
- Global downstream dispatch concurrency is at most 5.
- At most one dispatch-active operation exists per tenant + operation type + scheduler namespace across all windows.
- No network call, signer RPC, TenantDirectory call, or await occurs inside a SQLite transaction.
- Unknown, timeout, lost response, lease expiry, and missing response never imply success or safe retry.
- Append-only events and compact operation tombstones are permanent; capacity exhaustion fails closed.
- Registry-side key revocation is not effective until every TenantDirectory verifier acknowledges the new policy revision.
- No Cron enablement, tenant enrollment, secrets, bindings to real services, Staging/Production mutation, merge, or deployment.

## Review Focus

- Duplicate or substituted assertion JTI: atomic replay rejection and no partial mutation.
- Event replacement/deletion or sequence gap: original event remains unchanged and mutation aborts.
- Concurrent stale tenant revisions: one transition commits and the other conflicts.
- Snapshot/cursor substitution across environment, scope, page size, filter, expiry, or digest: reject before enumeration.
- Storage-cap exhaustion or malformed persisted rows: fail closed without partial run/snapshot/operation admission.

---

## File map

- Create `cloud-engineering-connector/tenant-registry.js`: Registry Durable Object, schema migrations, catalog/lifecycle, audit, snapshots, runs, operation roots, and bounded permit/outbox state.
- Create `cloud-engineering-connector/identity/tenant-registry-assertion.js`: purpose-bound assertion signing/verification and canonical request digest helpers; never reuse MCP or TenantDirectory credentials.
- Create `cloud-engineering-connector/test/tenant-registry.test.js`: Node-level entrypoint/export and pure validation/identity tests.
- Create `cloud-engineering-connector/cloudflare-test/tenant-registry.test.js`: actual Durable Object SQLite behavior, atomicity, constraints, snapshots, and recovery tests.
- Modify `cloud-engineering-connector/index.js`: export the Durable Object class.
- Modify `cloud-engineering-connector/wrangler.toml`: add an isolated test/staging binding and SQLite export for the new class; do not add Cron or secret values.
- Modify `cloud-engineering-connector/worker.js`: only after the Registry API and signed assertion contract are implemented and tested, add a narrowly scoped admin route with dedicated purpose and fail-closed behavior.
- Modify `cloud-engineering-connector/package.json`: add syntax checks and test entrypoints for new files.
- Modify `docs/architecture/2026-12-08-tenant-registry-design-amendments.md`: record implementation deviations only when justified by evidence.
- Create `docs/evidence/2026-12-08-tenant-registry-v1-implementation-evidence.md`: exact RED/GREEN commands, commits, check-run SHAs, and unresolved gates.

## Task 1: Registry runtime seam and SQLite integrity foundation

**Files:**
- Create: `cloud-engineering-connector/test/tenant-registry.test.js`
- Create: `cloud-engineering-connector/cloudflare-test/tenant-registry.test.js`
- Create: `cloud-engineering-connector/tenant-registry.js`
- Modify: `cloud-engineering-connector/index.js`
- Modify: `cloud-engineering-connector/wrangler.toml`
- Modify: `cloud-engineering-connector/package.json`

**Interfaces:**
- Export `TenantRegistry` from `index.js`.
- Registry DO constructor follows existing pattern: `constructor(ctx, env)`.
- DO test helpers access it through `env.TENANT_REGISTRY.get(env.TENANT_REGISTRY.idFromName(environment))`.
- First callable methods: `getHealth()`, `getTenant(tenantId)`, and `inspectIntegrity()`; no mutation endpoint is exposed yet.

- [ ] Write the Node entrypoint test asserting `TenantRegistry` is exported as a constructor.
- [ ] Run `npm run test:node -- --test-name-pattern="TenantRegistry export"` and record the expected missing-export failure.
- [ ] Add the minimal export/class seam and staging test binding only.
- [ ] Run the identical focused Node test and record PASS.
- [ ] Add RED tests for schema version, required tables/triggers, and append-only event immutability using the actual DO SQLite runtime.
- [ ] Run the focused Vitest file and record the exact behavioral failure.
- [ ] Implement schema migration v1, event uniqueness, UPDATE/DELETE/REPLACE guards, aggregate sequence checks, and `inspectIntegrity()`.
- [ ] Run the identical focused Vitest file and record PASS.
- [ ] Run existing TenantDirectory and Ledger DO regression tests.
- [ ] Commit this task independently.

## Task 2: Assertion replay and tenant catalog/lifecycle

**Files:**
- Create: `cloud-engineering-connector/identity/tenant-registry-assertion.js`
- Modify: `cloud-engineering-connector/tenant-registry.js`
- Modify: `cloud-engineering-connector/cloudflare-test/tenant-registry.test.js`
- Create: `cloud-engineering-connector/test/tenant-registry-assertion.test.js`

**Interfaces:**
- `createTenantRegistryAssertion(keySet, activeKid, claims)` returns a purpose-bound signed assertion.
- `verifyTenantRegistryAssertion(keySet, token, expected, keyPolicy)` returns immutable verified claims or a typed rejection.
- Registry mutation methods accept a verified assertion token and an allowlisted canonical payload.
- Initial enrollment creates only `pending` records. Activation requires a trusted provisioning-verifier result; while the verifier gate is unresolved, activation fails closed.
- Lifecycle transition method: `transitionTenant({tenantId, expectedTenantRevision, changeId, targetState, reasonCode, assertion, now})`.

- [ ] Add RED tests for issuer/audience/purpose/environment/subject/operation binding, key policy, expiry, malformed claims, and target digest substitution.
- [ ] Run focused Node tests and record expected assertion failures.
- [ ] Implement the minimal purpose-specific assertion helper without sharing keys or claims with MCP or TenantDirectory.
- [ ] Run the identical tests and record PASS.
- [ ] Add RED tests for one-time JTI, exact semantic replay, changed-payload conflict, stale revision, catalog bound 500, duplicate tenant ID, and atomic event/state rollback.
- [ ] Run focused DO tests and record expected failures.
- [ ] Implement pending enrollment, catalog revision, per-tenant revision, lifecycle state machine, assertion JTI ledger, and transactional append-only events.
- [ ] Add RED tests proving activation remains blocked without a configured authoritative provisioning verifier.
- [ ] Run identical focused tests and record PASS.
- [ ] Commit this task independently.

## Task 3: Immutable snapshot manifests and authenticated pagination

**Files:**
- Modify: `cloud-engineering-connector/tenant-registry.js`
- Modify: `cloud-engineering-connector/cloudflare-test/tenant-registry.test.js`

**Interfaces:**
- `insertSnapshotManifestTx({environment, scope, filterVersion, pageSize, now})` is an internal transaction-only helper called by run admission; no standalone administrative snapshot endpoint is added.
- `listSnapshotPage({snapshotId, cursor, environment, scope, filterVersion, pageSize, now})` validates all cursor claims before reading item rows.
- Snapshot header and items are immutable; expiry is derived from timestamps, not a mutable snapshot state field.

- [ ] Add RED tests for stable ordering/digest, maximum 500 items, page-size maximum 50, maximum 8 unexpired snapshots, 60-minute TTL, and no sliding expiry.
- [ ] Add RED cursor-substitution tests for snapshot, digest, environment, scope, filter, page size, ordinal, tampering, malformed encoding, and expiry.
- [ ] Run the focused DO tests and record expected failures.
- [ ] Implement normalized snapshot header/items and authenticated opaque cursors.
- [ ] Run the identical focused tests and record PASS.
- [ ] Add integrity tests proving snapshot header/items cannot be updated, deleted, or replaced.
- [ ] Run all snapshot and schema tests; commit independently.

## Task 4: Atomic scheduled-run admission and stable operation identity

**Files:**
- Modify: `cloud-engineering-connector/tenant-registry.js`
- Modify: `cloud-engineering-connector/cloudflare-test/tenant-registry.test.js`

**Interfaces:**
- `deriveOperationId({environment, tenantId, operationType, schedulerNamespace, scheduledWindowId})` uses versioned, domain-separated SHA-256 canonical identity.
- `admitRun({schedulerNamespace, scheduledWindowId, environment, filterVersion, pageSize, now})` atomically creates/finds run, snapshot, and one operation root per snapshot member.
- Run admission is disabled unless a pinned schedule policy is configured; no user-supplied arbitrary window bypass is permitted.

- [ ] Add RED tests for concurrent duplicate admission convergence, changed payload conflict, atomic rollback, stable identity independent of revisions, and exact 500 operation roots.
- [ ] Add RED tests for storage threshold and malformed catalog state failing closed without partial rows.
- [ ] Run focused DO tests and record expected failures.
- [ ] Implement bounded atomic run/snapshot/operation-root admission and deterministic fairness order.
- [ ] Add RED tests for the 50 dispatch cap and cross-window dispatch-active uniqueness.
- [ ] Implement durable per-run dispositions and cross-window active-operation fence; no downstream dispatch yet.
- [ ] Run identical focused tests and record PASS; commit independently.

## Task 5: Permit policy and Registry outbox — disabled until downstream trust gate

**Files:**
- Modify: `cloud-engineering-connector/tenant-registry.js`
- Modify: `cloud-engineering-connector/cloudflare-test/tenant-registry.test.js`

**Interfaces:**
- Permit claims bind environment, tenant, operation, attempt, tenant revision, pause epoch, policy version, downstream permit-key policy revision, request digest, expiry, and key ID.
- `reservePermit()` and `claimOutbox()` fail closed while downstream key-policy propagation/acknowledgement is not configured and verified.
- Lease expiry changes delivery state to unknown; it never creates a new permit or attempt.

- [ ] Add RED tests for missing/unacknowledged verifier policy, stale policy revision, global pause, tenant fence, expiry, replay, and lease generation.
- [ ] Run focused DO tests and record expected failures.
- [ ] Implement bounded durable permit/outbox records with signing disabled by default.
- [ ] Add RED tests for no replacement attempt after accepted/running/unknown/partial outcomes and for delayed-delivery not-accepted barriers.
- [ ] Implement same-operation attempt rules and fail-closed receipt reconciliation gates.
- [ ] Run identical focused tests and record PASS; commit independently.

## Task 6: TenantDirectory downstream acceptance and paginated parent recovery

**Files:**
- Modify: `cloud-engineering-connector/identity/tenant-directory.js`
- Modify: `cloud-engineering-connector/identity/tenant-directory-adapter.js`
- Modify: `cloud-engineering-connector/cloudflare-test/tenant-registry.test.js`
- Modify: `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-eviction-recovery.test.js`

**Interfaces:**
- TenantDirectory accepts only environment-bound Registry permits with an acknowledged verifier-policy revision.
- Acceptance transaction atomically consumes permit JTI, inserts/finds parent operation root, appends attempt, outbox, and acceptance event.
- Page child ID binds parent operation, parent attempt, page sequence, page attempt, and cursor digest.
- Parent result states: RUNNING, COMPLETED, FAILED_NO_EFFECT, FAILED_PARTIAL, UNKNOWN, OPERATOR_HOLD.

- [ ] Add RED tests for atomic JTI/operation/attempt/outbox/event acceptance, exact replay, substitution conflicts, and stale verifier policy.
- [ ] Run focused DO tests and record expected failures.
- [ ] Implement Directory acceptance transaction and append-only acceptance event.
- [ ] Add RED tests for eviction after acceptance, duplicate page delivery, page-attempt replacement only after no-effect proof, partial effects, and bounded continuation.
- [ ] Implement durable parent/page state, child identity, cursor/receipt atomic persistence, and continuation batch bounds.
- [ ] Run focused tests plus existing Directory/Ledger regression suites; commit independently.

## Task 7: Narrow authenticated administration and hostile review

**Files:**
- Modify: `cloud-engineering-connector/worker.js`
- Modify: `cloud-engineering-connector/test/tenant-registry.test.js`
- Modify: `cloud-engineering-connector/package.json`
- Create: `docs/security/2026-12-08-tenant-registry-v1-implementation-hostile-review.md`
- Create: `docs/evidence/2026-12-08-tenant-registry-v1-implementation-evidence.md`

- [ ] Add RED tests for no-origin, method, content type, request bounds, dedicated credential/identity separation, role permissions, and fail-closed missing verifier/policy.
- [ ] Implement only the admin operations whose authority and trust gates are proven; keep activation, permit signing, fan-out, and scheduled execution disabled where gates remain unresolved.
- [ ] Run all Node and Durable Object suites, static checks, Sonar, Gitleaks, and exact-head CI.
- [ ] Perform a second hostile review of runtime code, tests, schema migrations, and operational gates.
- [ ] Record all unresolved findings and exact SHA evidence; no merge or deployment.
