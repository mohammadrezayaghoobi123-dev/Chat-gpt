# Cross-Repository Memory Contract Reconciliation Audit

- **Date:** 2026-12-18
- **Status:** Historical baseline audit with candidate-branch remediation evidence; not merged or deployed
- **Production authorization:** NONE
- **Merge / deployment authorization:** NONE
- **Scope:** `Activi-AI/Master_Brain` Backend source and `Activi-AI/Master-Brain-MCP-Hub` MCP client, reconciled against the connected `Chat-gpt` orchestration boundary.
- **Audit method:** Read-only retrieval of exact default-branch files and commit refs. No runtime execution, database access, secrets, or live service calls were performed.

## 1. Executive finding

The current Backend and MCP Hub source snapshots do **not** establish a compatible, tenant-isolated, authenticated Brain API contract.

There are four independently material defects:

1. **Route mismatch:** the Hub calls `/api/brain/*`; the inspected Backend Express entry point exposes `/memory/*` and does not define the Hub's `/api/brain/*` routes.
2. **Fail-open authentication configuration:** the Backend auth middleware permits requests when `API_TOKEN` is unset. The Hub client also treats `BRAIN_API_KEY` as optional and omits the Authorization header when absent.
3. **No tenant boundary in the inspected persistence model:** the Backend's `memory` table has no `tenant_id`, `project_id`, principal ownership, or row-level policy boundary. The API queries the shared table without tenant predicates.
4. **Contract/state documents are templates or contradictory:** the Backend Project Brief says there is no runtime service while `infra/src/index.js` implements an Express/PostgreSQL service. The Hub's `PROJECT_STATE.md` still contains placeholders, and its API/Data contracts are generic templates rather than the implemented BrainClient/Backend interface.

These findings are source-supported. They do **not** prove that the service is currently deployed, internet-exposed, or exploitable in a live environment. Runtime reachability and deployed configuration remain UNKNOWN.

## 2. Exact evidence snapshots

| Component | Ref / blob | File |
|---|---|---|
| Master_Brain default branch | `e3a238ce0dc56a0556cbbad84f9c25a196c3d8b8` | main commit |
| Backend runtime | blob `a71179201b7f37dc997f26fd5522e0dcdf378f95` | `infra/src/index.js` |
| Backend package manifest | blob `3a8a11f2f2eae2dba18561c40b1458bfc0909df7` | `infra/package.json` |
| Backend DB initialization | blob `5986259ca4c9078406868814a381504b4fc96fa2` | `infra/init.sql` |
| Backend project brief | blob `5bad09e333f9ff47b447fba166159b805a7590b3` | `docs/PROJECT_BRIEF.md` |
| Backend API contract | blob `4ba9d50b2426a434c3677f23cf750f607dcc8c89` | `CONTRACTS/api_contract.md` |
| Backend data contract | blob `b88f506fb16e809030c5bd32d9b3e5af3691a3f3` | `CONTRACTS/data_contract.md` |
| MCP Hub default branch | `28b24810c8dd2eed8eb3ac4881cc502e5df3160e` | main commit |
| Hub BrainClient | blob `5bb61995950aeb061ec6afc0939ed8d0dec663b6` | `src/brain/client.ts` |
| Hub MCP entrypoint | blob `f0ba4be023588eebc0501da3df417c0052bb1d3b` | `src/index.ts` |
| Hub Auto-Memory | blob `cb5284a5fbb53502554d2ea5eebf24afbd50a04f` | `src/middleware/auto-memory.ts` |
| Hub Project State | blob `fecae120574966220d0e34569e41c1beadf9dd01` | `PROJECT_STATE.md` |
| Hub API/Data contracts | same blobs as Backend contracts | `CONTRACTS/api_contract.md`, `CONTRACTS/data_contract.md` |

## 3. Defect analysis

### 3.1 Hub-to-Backend route incompatibility — CRITICAL integration blocker

The Hub BrainClient calls these routes:

- `POST /api/brain/entries`
- `GET /api/brain/search`
- `GET /api/brain/stats`
- `GET /api/brain/recent`
- `DELETE /api/brain/entries/:id`
- `GET /api/brain/health`

The inspected Backend `infra/src/index.js` defines:

- `GET /health`
- `POST /memory/append`
- `GET /memory/recent`
- `GET /memory/search`
- `GET /memory/stats`

It has no `/api/brain/*` route registration, no matching delete route, and no route adapter in the inspected `infra/src` tree. The Backend `infra/init.sql` creates only the legacy `memory` table. The Hub's BrainEntry API therefore cannot be treated as connected merely because the Hub starts or its health helper catches errors.

The Hub also expects BrainEntry types and payload fields such as `source` and `metadata`; the legacy Backend append route accepts `type`, `content`, `tags`, and `refs`. A shared path prefix or shared repository name does not make these schemas equivalent.

**Required repair:** write one versioned canonical BrainEntry API contract, implement an explicit compatibility adapter or versioned API on the Backend, and add consumer/provider contract tests. Do not silently map or discard fields.

### 3.2 Authentication fail-open — CRITICAL security defect in source

Backend middleware behavior:

- If Authorization is absent and `API_TOKEN` is configured, it returns 401.
- If Authorization is absent and `API_TOKEN` is not configured, it calls `next()`.
- If Authorization is present while `API_TOKEN` is not configured, the conditional mismatch check is skipped and it calls `next()`.
- If configured, one shared bearer token is compared directly.

Hub BrainClient behavior:

- `apiKey` is optional.
- It emits Authorization only when `BRAIN_API_KEY` is truthy.
- There is no startup validation that `BRAIN_API_URL` and `BRAIN_API_KEY` are configured as a required pair.

This creates a fail-open configuration path in the Backend and an optional-auth client path in the Hub. It does not provide per-user, per-tenant, or per-project authorization.

**Required immediate containment:** protected Backend routes must reject requests if authentication is not configured; startup/readiness must make the missing credential state explicit; Hub startup must fail closed when its required credential is absent. This containment is not a replacement for a real principal/tenant authorization model.

### 3.3 Tenant isolation absent in inspected legacy schema — CRITICAL architecture blocker

The Backend initialization schema creates:

`memory(id, type, content, tags, refs, created_at, updated_at)`

No mandatory `tenant_id`, `project_id`, authenticated principal, ownership relation, or row-level security policy exists in that schema. Backend read queries select from `memory` without tenant predicates. The caller-supplied Hub `source` metadata is not authenticated identity and cannot prove ownership.

Do not connect multiple tenants to this storage surface. Do not add a caller-supplied `tenant_id` filter and call that isolation. Tenant context must be derived from an authenticated principal and authorized membership on the server.

**Required repair:** reconcile the approved identity architecture before adding tenant columns or data migration. Keep the existing shared memory surface unavailable to multi-tenant production use until data ownership, backfill, authorization, RLS/service boundary, and rollback are designed and tested.

### 3.4 Runtime documentation and dependency drift — HIGH

Backend `docs/PROJECT_BRIEF.md` says:
- no runtime service;
- no endpoints;
- no database deployment.

But `infra/src/index.js` starts an Express server bound to `0.0.0.0`, creates a PostgreSQL pool, and registers HTTP routes. The discrepancy means repository governance documentation does not describe the checked-in runtime.

The inspected `infra/package.json` declares only `express` and `pg`, while `infra/src/index.js` imports `cors`, `express-rate-limit`, `pino`, `pino-http`, and `swagger-ui-express` as well. Without a verified parent workspace or install environment, reproducible runtime dependency resolution is UNKNOWN; the declared package manifest is incomplete relative to the direct imports.

The Hub `PROJECT_STATE.md` retains placeholders for project goal, MVP, deployment, database, auth, tests, current status, and owner. Its API/Data contract files also retain template placeholders and generic alternatives rather than the actual BrainClient contract.

**Required repair:** establish one source-of-truth ownership model for runtime and governance docs; declare every direct runtime dependency; add reproducible install/build/test checks; replace template state with evidence-backed status. Do not describe a runtime as deployed based only on source.

### 3.5 Auto-Memory is not passive conversation capture — HIGH

The Hub entrypoint exposes explicit MCP tools and starts a stdio transport. The Auto-Memory middleware provides a `processInteraction(request, response, source)` method, but the inspected MCP entrypoint does not register a request/response interception hook that calls this method for every conversation. Its visible MCP tool list contains search/save/stats/recent/health/config; no `brain_observe` tool is registered in the inspected entrypoint.

Therefore the README statement that all interactions are automatically saved is not established by this source snapshot. Persistence requires an explicit caller path or separately installed integration hook. Do not claim universal conversation capture.

The middleware's deduplication uses a small non-cryptographic integer hash and in-memory sets/maps. This is a best-effort local duplicate suppressor, not durable idempotency, collision-resistant content identity, or cross-process deduplication. The default `session_id || 'default'` also collapses missing session IDs into one shared bucket.

**Required repair:** explicitly define observation ingress, consent/privacy policy, source provenance, session identity, durable idempotency, and retention. Use a cryptographic digest for content identity if deduplication is security- or correctness-relevant.

## 4. Canonical responsibility boundaries

| Component | Intended responsibility | Must not claim |
|---|---|---|
| Master_Brain governance repo | Policies, architecture decisions, schemas, capability/test requirements | A live API unless separately evidenced |
| Brain Backend | Canonical BrainEntry persistence, authorization, idempotency, search/read API | Task/Lease/Outbox authority |
| MCP Hub | Explicit MCP adapter/client and authorized observation ingress | Canonical database ownership or passive access to all conversations |
| Chat-gpt Orchestrator | TenantDirectory, Task admission, Ledger, leases, execution receipts | Brain memory ownership |
| Artifact Authority / Verifier | Immutable artifact manifest and independent byte verification | Task state or Task admission authority |

Each data class must have one authoritative writer. The Hub must not become a second Brain database; Backend must not become a second Ledger; the Ledger must not infer artifact validity from producer metadata.

## 5. Safe remediation order

### Gate 0 — Containment (no tenant architecture assumption)
- Add tests proving protected Backend routes return 503/deny when auth configuration is absent.
- Add tests proving missing, malformed, and incorrect bearer credentials are rejected.
- Make Hub startup reject missing required Backend URL/credential configuration.
- Do not deploy or rotate production credentials in this phase.

### Gate 1 — Contract reconciliation
- Choose and document the canonical BrainEntry API version and payload.
- Decide whether legacy `/memory/*` remains a separate compatibility surface or is retired through a versioned migration.
- Add provider contract tests for every Hub route and payload field.
- Explicitly test missing route, unsupported operation, schema mismatch, and idempotent retry behavior.

### Gate 2 — Identity and tenancy
- Resolve the still-open platform principal model before changing schema: shared service principal with strict tenant/project authorization versus independent user/workload identity federation.
- Derive Tenant and Project context server-side; never trust request-body tenant IDs.
- Design ownership backfill, database constraints, tenant-scoped indexes, RLS or equivalent access boundary, and migration rollback.
- Test cross-tenant read/write/delete denial at API and database boundaries.

### Gate 3 — Runtime integrity
- Reconcile Project Brief / Project State with actual source and deployment evidence.
- Declare all direct runtime dependencies and add lockfile/install reproducibility.
- Add unit, integration, and consumer/provider contract tests.
- Prove staging runtime and deployed configuration before any live-use claim.

### Gate 4 — Observation integrity
- Define explicit `brain_observe` or equivalent ingress and its caller.
- Establish consent, redaction, provenance, source identity, durable idempotency, retention, and deletion policy.
- Prove actual observation calls; do not infer passive capture from stdio.

## 6. Required acceptance tests

1. Backend starts or reports not-ready when required auth configuration is absent; protected requests never silently bypass auth.
2. Hub refuses to start in connected mode when Backend URL or required credential is absent.
3. Hub and Backend agree on exact method, path, schema, status, and error contract for every supported operation.
4. Hub save/search/recent/stats/health/delete pass provider-backed contract tests against the actual Backend implementation.
5. Every BrainEntry read/write/delete resolves a server-authenticated principal and authorized tenant/project context.
6. Cross-tenant ID substitution returns denial and does not disclose whether the foreign record exists.
7. Idempotency replay with same key and same request returns the original result; same key with different request is rejected.
8. Auto-Memory only persists through an explicit authorized observation path; missing source/session identity is rejected or assigned by a trusted caller.
9. Runtime dependencies install reproducibly from the declared manifest and lockfile.
10. Docs status matches source and verified runtime state.

## 7. Non-actions and unresolved decisions

- No changes were made to either Activi-AI repository because write access to `Activi-AI/Master_Brain` was not available in this session. This audit is recorded in the connected `Chat-gpt` repository only.
- No code, database schema, credentials, or deployment were changed.
- No claim is made that the Backend or Hub is currently deployed or publicly reachable.
- No OIDC, shared service-principal, or other identity architecture is selected here.
- No Tenant migration or data backfill is authorized.
- No merge, production rollout, or secret rotation is authorized.

## 8. Disposition

**Source compatibility: FAIL. Authentication configuration safety: FAIL. Tenant isolation: NOT ESTABLISHED. Runtime deployment: UNKNOWN. Auto-Memory coverage: NOT ESTABLISHED.**

This audit is a blocker record and remediation specification. It does not convert the Backend/Hub pair into an integrated service. All protected routes and multi-tenant usage must remain disabled until the applicable gates are implemented and proven.


## 9. Candidate-branch remediation reconciliation — 2026-12-18 (supersedes only the affected baseline findings)

The findings above accurately describe the inspected historical default-branch snapshots. The following exact candidate branches now mitigate several findings without changing Main or Production:

### 9.1 Route and payload mismatch — candidate-level remediation VERIFIED

- Backend PR #2, head 6b565a24b3c6a4492b1bc7010b78b18c64d51171, adds the Hub-compatible /api/brain/* API while retaining legacy /api/memory/* routes.
- Hub PR #81, head 1bc4c0460bef855fe7ed2720cca2adb2047d88dd, aligns the client default mode and stats nullability with Backend contract v1.2.0.
- The canonical integration workflow pins Backend SHA 6b565a24b3c6a4492b1bc7010b78b18c64d51171, verifies the exact checkout, builds both projects and runs the real Hub BrainClient against an isolated Backend.
- Exact integration run 50371301380: SUCCESS.
- Therefore route/payload compatibility is VERIFIED for this exact candidate pair only. It is not verified on either default branch or a live deployment.

### 9.2 Fail-open shared-token boundary — candidate-level containment VERIFIED

- Backend PR #1 establishes required API_TOKEN and server-owned service identity; Backend PR #2 is stacked on that exact auth-boundary branch.
- Hub PR #79 requires BRAIN_API_KEY; Hub PR #81 is stacked on that exact mandatory-credential branch.
- Backend HTTP requests use one fixed configured org/user/project service principal, ignore caller-supplied identity headers and fail closed when authentication/principal configuration is missing.
- The Hub always attaches the configured Bearer credential and rejects a missing key.
- Exact Backend CI run 50371110073: SUCCESS; exact Hub CI run 50371301406: SUCCESS; exact-pair integration run 50371301380: SUCCESS.
- This is service-token containment, not human Actor authentication or delegated identity.

### 9.3 Legacy tenant isolation — PARTIALLY CONTAINED, NOT FULLY SOLVED

- Candidate Backend schema and queries scope BrainEntry reads/writes/deletes to the configured orgId/projectId service principal.
- Project enumeration is restricted to the configured service project; project creation remains admin-only.
- Cross-tenant memory read/delete tests, principal mismatch tests and service-principal provisioning tests pass in the 33-test Backend suite.
- This does not establish dynamic tenant switching, independently authenticated Actors, TenantDirectory membership checks, per-user authorization or a complete multi-tenant deployment model. The correct status is FIXED-SERVICE-SCOPE VERIFIED; FULL MULTI-TENANT AUTHORIZATION NOT ESTABLISHED.

### 9.4 Runtime dependency closure and error disclosure — candidate-level remediation VERIFIED

- Backend PR #2 refreshes the lockfile and dependency versions, upgrades Zod to 4.6.7, adds reproducible CI and reports zero npm audit vulnerabilities on the exact candidate head.
- Backend CI run 50371110073 passes on Node 22 and 24.
- A Gitar finding that repeated/array query parameters could silently remove type/tag/mode filters was fixed: ambiguous repeated parameters now return HTTP 400 and regression tests cover search/recent.
- A Gitar finding that SQLite error codes could leak through 5xx responses was fixed: internal database errors now return a generic INTERNAL_ERROR; the explicitly supported 501 UNSUPPORTED_SEARCH_MODE code is preserved.
- These fixes are covered by the 33-test Backend suite and exact-head CI.

### 9.5 Auto-Memory passive capture — STILL NOT ESTABLISHED

PR #735 remains the separate source-audit record. The Backend/Hub contract PRs do not wire passive interception of every MCP interaction, prove consent, or establish complete observation coverage. No automatic capture claim is upgraded by the API integration test.

### 9.6 Exact evidence and safety boundary

- Backend PR #2 head: 6b565a24b3c6a4492b1bc7010b78b18c64d51171.
- Backend CI: 50371110073 — SUCCESS, Node 22/24, 33 tests, dependency audit.
- Hub PR #81 head: 1bc4c0460bef855fe7ed2720cca2adb2047d88dd.
- Hub CI: 50371301406 — SUCCESS, Node 22.14/24/26, typecheck, unit, native SQLite smoke, build and audit.
- Exact-pair integration: 50371301380 — SUCCESS against the exact Backend SHA.
- Both PRs remain OPEN / DRAFT / UNMERGED. No Main/default branch change, production migration, secret provisioning, cloud binding change or deployment occurred.

### 9.7 Updated disposition

- Candidate API route/payload compatibility: VERIFIED for exact PR pair.
- Candidate service-token authentication containment: VERIFIED for fixed service scope.
- Dynamic multi-tenant Actor/Workload identity and TenantDirectory authorization: NOT ESTABLISHED.
- Auto-Memory universal/passive capture: NOT ESTABLISHED.
- Live runtime/deployment and production readiness: UNKNOWN.
- Default-branch integration: NOT MERGED.

The original audit findings remain valid for their historical source snapshots; the candidate evidence above supersedes only the affected implementation-status claims.
