# Executor–Scheduler Cross-Branch Reconciliation Matrix

**Status:** audit baseline only; no code reconciliation has been applied.  
**Created from:** `8440c484f0e7f3ed599561228c6209e50be4477d` (PR #683 current parent HEAD at audit time).  
**Purpose:** establish a deterministic, file-by-file review boundary before any integration of PR #603 (Executor/Gateway) with PR #683 (Scheduler/Directory/Ledger admission).

## 1. Exact comparison baseline

| Item | Exact value |
|---|---|
| Repository | `mohammadrezayaghoobi123-dev/Chat-gpt` |
| PR #603 HEAD | `8e1776aac0cf2fc9649f43b51614e304b355bfe2` |
| PR #603 base HEAD | `30f67e0d8fc0e48d398fa46fbc3b6a5e70e78b27` |
| PR #683 HEAD | `8440c484f0e7f3ed599561228c6209e50be4477d` |
| PR #683 base HEAD | `d6997b6c728af3c21d1c2b41928575d64ecc8122` |
| Common merge base used for path-set comparison | `b32a6f4a0385a75dc323265b1957dd6fb82b4559` |
| PR #603 changed paths from common base | 81 |
| PR #683 changed paths from common base | 109 |
| Shared changed paths | **41** |
| Branch relation | DIVERGED; do not bulk merge, rebase, or cherry-pick |

The 41 count is an overlap of changed path names, **not** proof that every path has conflicting hunks. No semantic conflict classification is asserted until each file's exact blob and patch are inspected against both branch heads.

## 2. Mandatory decision record per path

For every row below, reviewers must record:
1. blob SHA at the common base, PR #603 head, and PR #683 head;
2. exact changed hunks and behavioral delta on each side;
3. owning service and authoritative writer for the data/contract;
4. schema/migration compatibility and replay behavior;
5. tenant, project, task, environment, operation, claim-generation and lease-generation scope effects;
6. tests that prove positive, negative, replay, concurrency, and rollback behavior;
7. disposition: `KEEP_603`, `KEEP_683`, `PORT_SELECTED_HUNKS`, `REWRITE_ATOMICALLY`, or `NO_CHANGE`;
8. reviewer evidence and exact combined-candidate SHA.

Until these fields are completed, disposition remains `UNINSPECTED`. Do not infer the correct side from branch recency or test counts.

## 3. Shared path inventory

| # | Path | Review domain | Disposition |
|---:|---|---|---|
| 1 | `.gitleaks.toml` | Security allowlist / scope integrity | UNINSPECTED |
| 2 | `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-admission.test.js` | Ledger admission contract | UNINSPECTED |
| 3 | `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-claim-candidate-lease-lifecycle.test.js` | Claim / lease lifecycle | UNINSPECTED |
| 4 | `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-clock-highwater.test.js` | Clock / monotonicity | UNINSPECTED |
| 5 | `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-execution-start.test.js` | Execution start | UNINSPECTED |
| 6 | `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-idempotency-scope.test.js` | Idempotency / tenant scope | UNINSPECTED |
| 7 | `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-lease-renewal-eligibility.test.js` | Lease renewal | UNINSPECTED |
| 8 | `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-readiness.test.js` | Ledger readiness / schema | UNINSPECTED |
| 9 | `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-tenant-scope-migration.test.js` | Tenant scope migration | UNINSPECTED |
| 10 | `cloud-engineering-connector/cloudflare-test/task-admission-test-helper.js` | Admission test fixture / proof shape | UNINSPECTED |
| 11 | `cloud-engineering-connector/cloudflare-test/tenant-directory-execution-start.test.js` | Directory execution-start boundary | UNINSPECTED |
| 12 | `cloud-engineering-connector/identity/tenant-directory-signer-assertion.js` | Signed Directory assertion contract | UNINSPECTED |
| 13 | `cloud-engineering-connector/orchestrator-admission.js` | Scheduler/Ledger admission orchestration | UNINSPECTED |
| 14 | `cloud-engineering-connector/orchestrator-execution-permit.js` | Execution permit / authorization | UNINSPECTED |
| 15 | `cloud-engineering-connector/orchestrator-ledger.js` | Ledger authority, schema, transaction boundaries | UNINSPECTED |
| 16 | `cloud-engineering-connector/orchestrator-protocol.js` | Cross-service protocol / canonical contract | UNINSPECTED |
| 17 | `cloud-engineering-connector/orchestrator-worker-identity.js` | Worker identity / trust boundary | UNINSPECTED |
| 18 | `cloud-engineering-connector/package.json` | Runtime and test dependency contract | UNINSPECTED |
| 19 | `cloud-engineering-connector/platform-admission-directory-signer/worker.js` | Directory Signer trust and reservation issuance | UNINSPECTED |
| 20 | `cloud-engineering-connector/platform-admission-directory-signer/wrangler.toml` | Directory Signer deployment bindings | UNINSPECTED |
| 21 | `cloud-engineering-connector/platform-admission-scheduler/cloudflare-test/intent-queue.test.js` | Scheduler intent queue | UNINSPECTED |
| 22 | `cloud-engineering-connector/platform-admission-scheduler/vitest.config.js` | Scheduler test isolation/config | UNINSPECTED |
| 23 | `cloud-engineering-connector/platform-admission-scheduler/worker.js` | Scheduler admission behavior | UNINSPECTED |
| 24 | `cloud-engineering-connector/platform-admission-scheduler/wrangler.test.toml` | Scheduler test bindings | UNINSPECTED |
| 25 | `cloud-engineering-connector/platform-admission-scheduler/wrangler.toml` | Scheduler deployment bindings / namespace | UNINSPECTED |
| 26 | `cloud-engineering-connector/platform-admission-signer/cloudflare-test/issuance-registry.test.js` | Admission signer issuance | UNINSPECTED |
| 27 | `cloud-engineering-connector/platform-admission-signer/vitest.config.js` | Admission signer test isolation/config | UNINSPECTED |
| 28 | `cloud-engineering-connector/platform-admission-signer/worker.js` | Admission grant issuance / signing authority | UNINSPECTED |
| 29 | `cloud-engineering-connector/platform-admission-signer/wrangler.toml` | Admission signer deployment bindings | UNINSPECTED |
| 30 | `cloud-engineering-connector/test/cloudflare-workers-stub.js` | Worker RPC / Durable Object test semantics | UNINSPECTED |
| 31 | `cloud-engineering-connector/test/orchestrator-admission.test.js` | Admission integration regression | UNINSPECTED |
| 32 | `cloud-engineering-connector/test/orchestrator-protocol-canonical-order.test.js` | Canonical serialization / digest stability | UNINSPECTED |
| 33 | `cloud-engineering-connector/test/platform-admission-directory-signer.test.js` | Directory Signer contract tests | UNINSPECTED |
| 34 | `cloud-engineering-connector/test/platform-admission-scheduler.test.js` | Scheduler integration tests | UNINSPECTED |
| 35 | `cloud-engineering-connector/test/platform-admission-signer.test.js` | Admission signer tests | UNINSPECTED |
| 36 | `cloud-engineering-connector/test/worker.test.js` | Worker routing / authorization | UNINSPECTED |
| 37 | `cloud-engineering-connector/worker.js` | Main Worker composition and route boundary | UNINSPECTED |
| 38 | `cloud-engineering-connector/wrangler.toml` | Connector deployment bindings / environment authority | UNINSPECTED |
| 39 | `security/tests/test_full_history_scan_orchestration.py` | Full-history secret scan completeness | UNINSPECTED |
| 40 | `security/tests/test_gitleaks_allowlist_integrity.py` | Allowlist integrity regression | UNINSPECTED |
| 41 | `security/validate_gitleaks_allowlists.py` | Security policy validation | UNINSPECTED |

## 4. Review order and hard gates

Review in this order; do not begin with low-risk documentation or formatting changes:

1. **Authority and scope:** `orchestrator-ledger.js`, `orchestrator-admission.js`, `orchestrator-protocol.js`, `orchestrator-worker-identity.js`, Directory Signer assertion and worker.
2. **Schema and transaction safety:** Ledger migrations/readiness tests, idempotency, clock high-water, claim/lease lifecycle, execution-start.
3. **Scheduler contract:** Scheduler worker, namespace/environment bindings, intent queue, Scheduler tests.
4. **Signer boundaries:** Platform Admission Signer worker/config/tests and Directory Signer config/tests.
5. **Runtime composition:** connector Worker, Wrangler bindings, execution permit.
6. **Test fixtures and security controls:** shared stubs, fixtures, package/test configuration, Gitleaks policy and full-history scanner.

### Stop conditions

Stop the integration candidate and keep it unmergeable if any of the following is found:
- two services claim authority over the same mutable state;
- environment or scheduler namespace is caller-controlled rather than deployment-owned/authenticated;
- Registry reservation proof is not bound to the exact Task Admission identity and canonical digest;
- idempotency scope omits tenant or generation fences;
- migration history is replayed, renumbered, or applied on an incompatible parent;
- a test helper bypasses the production authorization/transaction boundary;
- security allowlists broaden without exact merge/ref binding;
- any required negative, replay, concurrency, or rollback test is missing.

## 5. Acceptance criteria for a combined candidate

A combined candidate may be created only after all 41 rows have a documented disposition and the selected changes are applied in a new isolated branch from an explicitly chosen parent SHA.

The combined candidate must then pass on its **own exact HEAD**:
- complete unit/integration test suite;
- type/syntax/build and Wrangler configuration checks;
- schema migration replay/readiness and rollback-safety tests;
- idempotency, replay, cross-tenant, stale-generation and partial-failure tests;
- npm audit;
- Gitleaks allowlist integrity and full-history scan across all fetched refs and merge-resolution diffs;
- Sonar Quality Gate with new-code coverage gap explicitly addressed;
- independent hostile review of authority, trust boundaries and failure modes.

Separate green checks on #603 and #683 do not transfer to the combined tree. No merge, deployment, staging mutation, Main or Production mutation is authorized by this audit.

## 6. Current disposition

**No path is yet approved for porting.** This document records the comparison scope and review protocol only. The first implementation change must follow completed inspection and RED-first tests for the selected atomic contract.
