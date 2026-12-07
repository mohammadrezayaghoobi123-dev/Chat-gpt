# Architecture Overlap Audit A4 — Migration Identity, Test Delta and Runtime Authority

- Document ID: MB-AUDIT-ARCH-OVERLAP-004
- Version: 1.0.0-draft
- Snapshot date: 2026-12-07
- Status: Source-pinned hostile audit; not a merge or release approval
- Scope: Chat-gpt PR #605 parent, PR #608 candidate, PR #606 audit branch
- Supersedes only earlier time-sensitive branch/scan status values; historical snapshots 01–03 remain preserved.

## 1. Exact refs and current disposition

| Item | Exact SHA | State |
|---|---|---|
| PR #605 current parent | `8cf79c819fac274dbcc10c9c0c3302b89032dd8f` | Open / Draft |
| PR #608 candidate | `a41ff5ddc838ec29b89312198a7066c3091adc9e` | Open / Draft; mergeable=false; dirty |
| PR #608 recorded base | `971f5b0216756d11b21d512471659a5b764119fa` | Stale |
| Common merge base | `548ceebd8eaa0e60177f4b72d786597c76517d61` | Direct-comparison anchor |
| PR #606 audit branch | `eb12409f8be10028c80eb75943c3b56d6ff86416` | Open / Draft; documentation-only |

Current #605 → #608 comparison is 77 ahead / 62 behind, status `diverged`. From the common merge base:
- Current parent #605: 62 commits / 23 changed paths.
- Candidate #608: 77 commits / 44 changed paths.
- Shared paths: 8.
- Candidate-only paths: 36.
- Parent-only paths: 15.

No branch was rebased or merged during this audit.

## 2. Critical migration identity collision — P0

Both independent branches use the same Ledger migration registry:

```sql
CREATE TABLE IF NOT EXISTS orchestrator_schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at INTEGER NOT NULL,
  description TEXT NOT NULL
);
```

The unique migration key is `version`. Yet both branches independently assign version **26** to different schema changes and both report `schemaVersion: 26`.

### 2.1 Parent #605: version 26 means Lease-renewal receipts

At #605 head `8cf79c8...`:

- File: `cloud-engineering-connector/orchestrator-ledger.js`
- Blob: `f43f7033c7050253f4d7594d4c41ab906e479afe`
- Migration block: approximately lines 1717–1819.
- Version 26 creates `orchestrator_lease_renewal_receipts`, its scope index, and four integrity triggers.
- The migration checks whether v26 is already recorded and separately inspects whether the Lease-receipt table and four triggers exist.
- **If v26 is recorded but the Lease table or its four triggers are absent, it throws `LEDGER_SCHEMA_CORRUPT` before attempting to create the table.**
- The migration then verifies the table and all four triggers, and Ledger reports `schemaVersion: 26`.

### 2.2 Candidate #608: version 26 means Admission keyset state

At #608 head `a41ff5d...`:

- File: `cloud-engineering-connector/orchestrator-ledger.js`
- Blob: `ee5a8e1a6417bd29e021e4caa8afbeb5e63e299a`
- Migration block: approximately lines 1764–1890.
- Version 26 creates `orchestrator_admission_keyset_state`, adds/validates `signer_keyset_version` on Admission receipts, and creates two integrity/monotonicity triggers.
- It records migration version 26 only when the marker is not already present.
- Its health result also reports `schemaVersion: 26`.

### 2.3 Failure mode and exact nuance

This is an identity collision and order-dependent compatibility defect. It does **not** mean every possible code order fails immediately.

- If Parent Lease v26 runs first, the Lease table and four triggers exist and v26 is recorded. Candidate keyset code may then create its keyset table/column/two triggers, but it sees v26 as already applied and does not create a second distinct migration record. The two independent schema changes are therefore represented by one history marker.
- If Candidate keyset v26 has already run on a database, then Parent Lease v26 sees the v26 marker but no Lease table/four triggers. It fails closed with `LEDGER_SCHEMA_CORRUPT` before creating the missing Lease objects.
- If the candidate keyset block executes before the parent Lease block during an integrated schema initialization, the same early failure condition can occur.
- Thus behavior depends on execution order and the actual prior database shape. This is not a harmless duplicate comment or text conflict.

**Evidence boundary:** this conclusion is statically established by source comparison. No live database, production Durable Object, or actual migration was run or mutated in this audit. It is a proven incompatible migration identity/guard contract, not an observed production data-corruption incident.

### 2.4 Required migration reconciliation

Do not resolve this by merely choosing one block or editing a migration number without compatibility handling.

The integration design must:
1. Establish one canonical, monotonic migration sequence with unique version identity per semantic schema change.
2. Preserve the existing Lease receipt schema, all four guards, no-synthetic-receipt policy and atomic permit consumption.
3. Preserve Admission keyset monotonicity, fingerprint checks, `signer_keyset_version` binding and both keyset triggers.
4. Recognize databases that previously applied either parent v26 or candidate v26, as well as databases with partially-created objects after interrupted initialization.
5. Apply only missing additive objects, verify full columns/constraints/triggers, and write a new reconciliation marker only after all invariants pass.
6. Never fabricate Lease-renewal receipts, Admission receipts, keyset history or other trust state to make a migration appear complete.

Mandatory migration matrix:

| Starting DB shape | Required result |
|---|---|
| Pre-v26 baseline; neither new object exists | Apply both schema capabilities; complete integrity |
| Parent-v26 shape: Lease table + four Lease triggers; no Admission keyset table | Preserve Lease data/guards; add Admission keyset schema and guards |
| Candidate-v26 shape: keyset table/column + two keyset triggers; no Lease receipt table | Preserve keyset state/guards; add Lease receipt schema and four guards |
| Marker exists but one or more objects/triggers are missing | Fail closed or perform an explicitly reviewed additive repair; never silently mark complete |
| Both capabilities fully present, repeated initialization | Idempotent success; no duplicate/lost rows; all guards unchanged |

Tests must inspect rows, indexes, table columns, trigger definitions, version markers and `schemaVersion`; exercise repeat initialization; and prove no synthetic receipt/backfill. The matrix must run against the actual SQLite/Durable Object harness before the branches can be considered integrable.

## 3. Test-delta audit — coverage preserved or expanded in the sampled overlaps

Three high-value test files were compared by exact parent/candidate blobs:

| Test file | Parent #605 | Candidate #608 | Assessment |
|---|---:|---:|---|
| `orchestrator-ledger-idempotency-scope.test.js` | 3 tests / 16 expects / 271 lines | 3 tests / 16 expects / 218 lines | Same test names and assertion count. 58-line reduction is a shared-fixture extraction, not test deletion in this file. |
| `orchestrator-ledger-review-submission.test.js` | 18 tests / 79 expects / 1,029 lines | 22 tests / 90 expects / 1,332 lines | +4 security tests / +11 expects |
| `orchestrator-ledger-admission.test.js` | 13 tests / 86 expects / 755 lines | 18 tests / 105 expects / 917 lines | +5 key-rotation/keyset tests / +19 expects |

### 3.1 Additional Completion Review tests in #608

1. Authenticate Reviewer and membership before revealing whether a review request exists (anti-enumeration).
2. Reject invalid Completion Evidence before consuming Reviewer JTI or mutating Ledger state.
3. Reject an attestation whose content digest differs from the immutable review request.
4. Use the immutable review snapshot if a caller mutates the report during asynchronous verification (TOCTOU defense).

### 3.2 Additional Admission tests in #608

1. Reject a revoked signer key before consuming the Scheduler assertion or mutating Ledger state.
2. Accept a verify-only Grant key only within its explicit grace deadline.
3. Reject that key after the grace deadline.
4. Reject a Grant signed under a keyset version newer than the Ledger's trusted configuration.
5. Reject keyset version rollback and same-version fingerprint substitution atomically.

The observed shrink in the idempotency test is a fixture refactor: all three tests and all 16 `expect()` calls remain. This is not evidence that every test file is preserved; the rest of the 8 overlapping paths and all candidate-only test files still require full behavior-level integration review. The four previous Lease-reservation test failures remain a separate unresolved integration failure; the added coverage does not cancel the missing Lease contract.

## 4. Runtime identity and task-submission boundary

### 4.1 Current actor is a shared service identity, not a human identity

At PR #608 candidate:

- `cloud-engineering-connector/worker.js`, blob `405b390065682954dcddeab4005603cc90e51bab`.
- `cloud-engineering-connector/identity/tenant-context.js`, blob `e37f6db402505f028f367f15294b72d4ccc876f9`.

The Worker authenticates the configured MCP bearer token and constructs a service identity with the fixed subject `service:shared-mcp-bearer`. `task_submit` explicitly requires that service principal, then resolves an active Tenant membership and checks `task.create` project policy through TenantDirectory. This is a useful service-to-service control boundary, but multiple callers using that bearer collapse to the same actor for authorization/audit attribution.

The `resolvePrincipal()` module has an OIDC human-principal branch, but the inspected Worker request path does not wire that branch to a human OIDC authenticator. Therefore the source establishes **service-principal authorization**, not end-user authentication, individual human attribution or per-human revocation. Do not describe the current MCP bearer path as human SSO.

### 4.2 Intent accepted is not Task created or executed

The `task_submit` response explicitly returns:
- `status: "intent_accepted"`
- `task_created: false`
- lifecycle `RECEIVED`

Its note states that the Intent has been durably queued for scheduled Platform Admission; Task creation and execution are not yet confirmed. This is the correct bounded response and must not be re-labelled as a successful Task execution.

## 5. Scheduler queue: bounded globally, not fair per Tenant

At candidate #608:

- Scheduler Worker: `cloud-engineering-connector/platform-admission-scheduler/worker.js`, blob `df7391e46888de595f4e15a69028b50e4fc1133a`.
- Scheduler config: `cloud-engineering-connector/platform-admission-scheduler/wrangler.toml`, blob `628ba21f03b3c77b411b7a3daa3f5209aca19a00`.
- Queue tests: `cloud-engineering-connector/platform-admission-scheduler/cloudflare-test/intent-queue.test.js`, blob `3bbb7af4a4e252363006540043f5cbabe604bb5d`.

Source facts:
- Queue is a single global Durable Object ID: `platform-admission-intent-global-v1`.
- Pending/processing capacity is counted globally; `MAX_PENDING_INTENTS = 5_000`.
- Each scheduled invocation claims at most 10 intents (`MAX_BATCH_SIZE = 10`).
- Root and Staging Wrangler configurations declare a cron of `* * * * *` (once per minute).
- Retry attempts are bounded at 8, use backoff, and writes are fenced by a per-claim Lease token.
- Enqueue idempotency is scoped by Tenant/project plus idempotency digest; exact retries return the existing Intent, while a changed payload conflicts.

Implication: the queue is bounded and has retry/fencing controls, but the inspected design does not establish per-Tenant capacity, fair scheduling, weighted allocation or noisy-neighbor protection. A single Tenant can consume the global pending capacity and prevent other Tenants from enqueueing. This is a source-derived capacity/isolation risk; no load or starvation test was run.

### 5.1 Private HMAC intake replay boundary

The private scheduler intake authenticates method, path, timestamp, nonce and canonical intent digest with HMAC-SHA256; it limits the timestamp age to 60 seconds and validates nonce/signature syntax. The inspected path does not persist consumed nonces as a one-time replay registry. Business-level idempotency at the Queue prevents a repeated identical Tenant/project/idempotency-key payload from creating a second Intent; a different payload under the same idempotency identity is rejected. Therefore the nonce is authenticated and time-bounded, but must not be described as a proven one-time nonce. Do not weaken the existing idempotency contract.

## 6. Capability preservation and integration decision

- Preserve Platform Admission as a required capability: its current source-level proof verification and Ledger Grant call site are valuable and should be ported.
- Preserve the new Completion Review protections and keyset monotonicity tests.
- Preserve the entire current-parent Lease-renewal chain and revocation ordering from #605.
- Resolve the unique migration identity conflict before any integrated Ledger startup.
- Preserve the explicit service-principal profile, but label it service-to-service. Human OIDC is a separate capability gap.
- Keep global queue capacity as a documented limitation until per-Tenant fairness/quota policy is implemented and tested.
- Preserve `task_submit`'s truthful intent-only semantics.
- Do not use CI green on either standalone branch as a substitute for one integrated exact-SHA suite.

## 7. Safe next implementation sequence

1. Use #605 head `8cf79c8...` as the immutable integration parent; preserve its complete five-boundary Lease-renewal path.
2. Create a clean isolated integration branch; do not mutate #605, #608, #606 or Main.
3. Port the unique Platform Admission and Completion Review changes in atomic dependency order, preserving all new tests and test fixture semantics.
4. Reconcile migration numbering/compatibility before calling the combined Ledger schema initializer.
5. Add and run the five-shape migration matrix above, including the candidate-v26 database shape that must currently fail closed.
6. Run the entire Connector, Ledger, TenantDirectory, Scheduler, Completion Review, concurrency/retry/recovery, Full History and allowlist suites on one exact integration SHA.
7. Add per-Tenant queue-capacity/fairness tests and decide whether the shared service-principal profile is sufficient for the first supported deployment; do not imply human identity.
8. Require Staging worker bindings, key/secrets, Task intent-to-created lifecycle, artifact read-back and independent-verifier evidence before operational acceptance.

## 8. Security and change boundary

This audit is source-only. It did not execute a database migration, load test, live Task submission or Staging deployment. No PR #605/#608 source, tests, migration files, schema, API contract, secret, Cloudflare resource, Main branch or Production environment was modified. The new isolated integration branch is only a starting point at the exact #605 SHA; no code was ported in this step.
