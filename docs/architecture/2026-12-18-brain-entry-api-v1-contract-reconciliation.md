# BrainEntry API v1 — Hub/Backend Contract Reconciliation

- **Date:** 2026-12-18
- **Status:** Candidate implementation verified on exact PR branches; not merged or deployed
- **Evidence parent:** PR #731 cross-repository source audit
- **Source snapshots inspected:** Hub BrainClient blob `5bb61995950aeb061ec6afc0939ed8d0dec663b6`; Hub types blob `49605a09d0fc4c085e5a4d743c26d94748a5ce20`; Backend runtime blob `a71179201b7f37dc997f26fd5522e0dcdf378f95`; Backend schema blob `5986259ca4c9078406868814a381504b4fc96fa2`.
- **Scope:** API shape and compatibility boundary only.
- **Non-goals:** No identity architecture choice, tenant migration, authentication implementation, storage migration, code changes in source repos, merge, or deployment.

## 1. Executive decision

The Hub and Backend do not currently implement the same API. A route alias alone is insufficient because request fields, response envelopes, enum values, identifier types, timestamps, search semantics, stats shape, and delete behavior differ.

This document proposes a versioned BrainEntry API contract for a future implementation. It does not assert that the contract already exists or that the Hub can currently interoperate with the Backend.

**Canonical direction proposed:** BrainEntry v1 is the Hub-facing API model. The legacy Backend `/memory/*` interface remains a separate legacy contract until an explicit adapter/migration is implemented and tested. Do not silently reinterpret or discard fields.

## 2. Source-observed incompatibilities

| Concern | Hub source expectation | Backend source behavior | Disposition |
|---|---|---|---|
| Save path | `POST /api/brain/entries` | `POST /memory/append` | No matching route |
| Search path | `GET /api/brain/search?q=&mode=&limit=&type=&tags=` | `GET /memory/search?q=&tag=&limit=` | Different query contract |
| Search response | `SearchResult { entries, total, query, mode }` | Raw row array | Envelope mismatch |
| Recent path | `GET /api/brain/recent?limit=&type=` | `GET /memory/recent?limit=&type=` | Similar semantics, different path and row model |
| Stats path | `GET /api/brain/stats` | `GET /memory/stats` | Different path and response |
| Stats response | `totalEntries, entriesByType, entriesBySource, lastUpdated, storageSize` | `total, by_type` | Shape and source metrics mismatch |
| Delete | `DELETE /api/brain/entries/:id` | No matching delete route in inspected runtime | Unsupported |
| Entry fields | `id,type,content,summary?,tags,source,timestamp,metadata?` | `id,type,content,tags,refs,created_at,updated_at` | Lossy mapping risk |
| Identifier | Hub type declares string | SQL schema uses SERIAL integer | Representation mismatch |
| Type enum | Hub includes decision/fix/learning/pattern/preference/config/error/context/conversation | Backend accepts policy/decision/learning/code/error/fix/note/task | Enum mismatch |

The table describes checked-in source snapshots, not deployed behavior.

## 3. Proposed BrainEntry v1 resource

### 3.1 Resource representation

A successful read returns a JSON object with these fields:

| Field | Type | Requirement | Contract meaning |
|---|---|---|---|
| `id` | string | required on reads | Opaque stable resource identifier; clients must not assume numeric format |
| `type` | string enum | required | One of the canonical types below |
| `content` | string | required | Original memory content |
| `summary` | string | optional | Derived concise summary; absence must not be interpreted as content loss |
| `tags` | string[] | required; empty allowed | Normalized searchable labels |
| `source` | object | required | Provenance metadata; not an authenticated principal |
| `timestamp` | RFC 3339 UTC string | required | Creation time in UTC |
| `metadata` | object | optional | Namespaced extension metadata; must not override canonical fields |

Canonical v1 type enum, based on the Hub's declared MemoryType:
- `decision`
- `fix`
- `learning`
- `pattern`
- `preference`
- `config`
- `error`
- `context`
- `conversation`

Legacy-only Backend types `policy`, `code`, `note`, and `task` are not silently coerced into v1. A migration mapping requires an explicit reviewed policy, especially for `policy` and `task`, whose semantics may belong to other authoritative domains.

### 3.2 Source object

Proposed fields based on the Hub type declaration:

- `tool`: one of `claude-code`, `codex`, `cursor`, `api`, `manual`.
- `session_id`: optional opaque source-session identifier.
- `project`: optional project label/reference.
- `file`: optional source file reference.
- `user_id`: optional legacy metadata only; never trusted as authenticated identity or authorization evidence.

Source metadata is provenance, not a security principal. Server-side identity and Tenant/Project authorization must be derived independently from the approved authentication model.

## 4. Proposed endpoint contract

All paths below are versioned under `/api/brain/v1`. The current Hub client uses unversioned `/api/brain/*`; changing the client or adding a compatibility alias requires an explicit version negotiation/migration. Do not introduce ambiguous path behavior.

### 4.1 Create entry

`POST /api/brain/v1/entries`

Request body: BrainEntry create representation without server-owned `id` and `timestamp`. The client may provide `type`, `content`, `summary`, `tags`, `source`, and `metadata`.

Success: HTTP 201 and the complete canonical BrainEntry v1 resource.

Validation:
- Reject unknown or unsupported type values.
- Reject missing/empty content and invalid field types.
- Bound content, tag count, tag length, metadata size/depth, and source-field lengths; exact numeric limits must be set by implementation and shared with clients.
- Never accept body `user_id`, `tenant_id`, or `project_id` as proof of identity or authorization.
- Idempotency behavior must be explicitly specified before retries are enabled. Until then, clients must not assume exactly-once creation.

### 4.2 Search entries

`GET /api/brain/v1/search?q={query}&mode={semantic|keyword|hybrid}&limit={n}&type={type}&tags={comma-separated-tags}`

Success: `SearchResult` object:
- `entries`: BrainEntry v1 array.
- `total`: non-negative integer count for the defined result set.
- `query`: normalized query string actually applied.
- `mode`: effective search mode.

The API must define whether `total` is pre-limit count and how multiple tags combine (AND or OR) before implementation. Search mode `semantic` must not be advertised until a semantic retrieval backend is actually configured and tested. Unsupported modes return a stable 400/501 error, not keyword results mislabeled as semantic.

### 4.3 Recent entries

`GET /api/brain/v1/recent?limit={n}&type={type}`

Success: BrainEntry v1 array ordered newest-first by server timestamp. The implementation must define deterministic tie-breaking (for example, opaque ID) and enforce a bounded limit. Optional type filtering uses the canonical v1 enum.

### 4.4 Statistics

`GET /api/brain/v1/stats`

Proposed response:
- `totalEntries`: non-negative integer.
- `entriesByType`: map of canonical type to non-negative integer.
- `entriesBySource`: map of source tool to non-negative integer, only if source attribution is stored consistently.
- `lastUpdated`: RFC 3339 UTC timestamp or null when empty.
- `storageSize`: omitted or explicitly unavailable until a defined and trustworthy measurement exists.

Do not fabricate source counts or storage size from fields that are not persisted.

### 4.5 Delete entry

`DELETE /api/brain/v1/entries/{id}`

The current Backend has no matching delete operation. The v1 contract must not be considered implemented until deletion semantics, authorization, retention/legal hold, audit record, and response behavior are defined.

Proposed success behavior is HTTP 204 only after the record is authorized and deletion/tombstone semantics are durably committed. Unknown and unauthorized IDs should not disclose cross-boundary record existence. Physical deletion versus tombstone remains an explicit unresolved policy decision.

### 4.6 Health

`GET /api/brain/v1/health`

Health is operational metadata only. It must not expose secrets, connection strings, protected record counts, or internal exception text. Readiness must separately fail when required authentication or storage dependencies are unavailable. A Hub helper that catches all errors and returns `{ ok: false }` is a client convenience, not proof of server health.

## 5. Stable error envelope

Proposed error object:

- `error.code`: stable machine-readable code.
- `error.message`: safe human-readable message.
- `error.request_id`: opaque correlation ID when available.

Do not return stack traces, SQL errors, secret values, raw Authorization headers, or existence details for unauthorized resources. Error status mapping must be consistent across all endpoints. At minimum define validation (400), unauthenticated (401), forbidden (403 or privacy-preserving 404), unsupported operation (404/501), rate limit (429), and dependency unavailable (503).

## 6. Legacy adapter constraints

If a compatibility adapter is implemented, it must be explicit and loss-aware:

- `refs` has no direct equivalent in the Hub BrainEntry v1 type; preserve it in a namespaced legacy extension or reject migration until semantics are agreed.
- Backend `created_at` can map to v1 `timestamp` after timezone normalization.
- Backend SERIAL IDs must be exposed as opaque strings; never require clients to parse them as integers.
- Hub-only `summary`, `source`, and `metadata` cannot be reconstructed from the legacy table when absent.
- Backend legacy type values require a reviewed mapping table; do not silently coerce.
- Legacy search tag parameter is singular while Hub uses plural tags; define AND/OR semantics before translating.
- Legacy stats do not contain source counts or storage size; do not synthesize them.
- No delete adapter may be advertised until deletion and audit semantics exist.

A lossy adapter must declare which fields are unavailable and must never return fabricated defaults that look authoritative.

## 7. Required consumer/provider contract tests

For each operation, run Hub consumer tests against the actual Backend provider implementation using the same schema fixtures.

1. Create returns the complete resource and preserves all supported fields.
2. Every canonical type is accepted; unsupported legacy types are rejected or handled by an explicit migration rule.
3. Invalid content, tags, source, metadata, oversized payload, and unknown fields follow the documented validation policy.
4. Search returns the exact SearchResult envelope and effective mode.
5. Search tag combination semantics and result count are deterministic.
6. Semantic mode is rejected unless a semantic provider is configured and verified.
7. Recent ordering is stable under equal timestamps.
8. Stats never fabricate source counts or storage size.
9. Delete is unavailable until authorization, retention, audit, and tombstone/physical-delete policy tests pass.
10. Health/readiness distinguish liveness from required dependency readiness.
11. All endpoints share the fail-closed authentication gate specified in the containment contract.
12. Cross-tenant isolation tests are added only after the principal/tenant architecture is decided; until then, multi-tenant use remains prohibited.

## 8. Required implementation sequence

1. Resolve source-repository write access and branch from exact current source SHAs.
2. Implement fail-closed authentication containment and its regression tests first.
3. Agree on the canonical BrainEntry v1 enum, field limits, tag semantics, idempotency, and delete/retention policy.
4. Implement provider routes and schema validation in the Backend.
5. Update Hub client path/version and response decoding to the canonical contract.
6. Run consumer/provider contract tests and full CI on exact commit SHAs.
7. Verify staging configuration and route behavior; staging evidence must not be substituted by unit tests or dry-run output.
8. Only after a separately approved identity design, add tenant authorization and data ownership migration.

## 9. Unresolved decisions

- Authentication principal model: shared service principal with strict tenant/project authorization versus independent user/workload identity federation.
- Tenant and Project membership authority and authorization semantics.
- Idempotency key scope, retention, and replay conflict behavior.
- Search tag AND/OR semantics, pagination, semantic provider requirements.
- Delete versus tombstone, retention, legal hold, and audit requirements.
- Whether legacy `/memory/*` remains supported and for how long.
- Exact payload limits and metadata schema.
- Whether the Backend remains the canonical BrainEntry persistence authority; this is proposed but must be ratified by system architecture governance.

## 10. Disposition

**Source compatibility today: FAIL. Proposed v1 contract: DOCUMENTED. Provider implementation: NOT IMPLEMENTED. Hub migration: NOT IMPLEMENTED. Consumer/provider tests: NOT RUN. Runtime/staging: UNKNOWN. Tenant isolation: NOT ESTABLISHED.**

No code, database schema, credentials, source-repository content, Cloudflare resources, deployment, merge, or production state was changed by this specification.


## 11. Candidate implementation reconciliation — 2026-12-18 (supersedes earlier implementation status)

The source snapshots in §§2 and 10 are historical baseline evidence. A subsequent additive implementation now exists on two exact, open Draft PR branches:

- Canonical Backend: personal fork PR #2, head 6b565a24b3c6a4492b1bc7010b78b18c64d51171, stacked on Backend auth-boundary PR #1.
- MCP Hub: personal fork PR #81, head 1bc4c0460bef855fe7ed2720cca2adb2047d88dd, stacked on mandatory-Bearer PR #79.
- Canonical Backend integration is pinned by immutable SHA 6b565a24b3c6a4492b1bc7010b78b18c64d51171; the workflow does not follow a mutable branch.

### 11.1 Ratified contract shape for this candidate

- Preserve the Hub's existing unversioned route paths under /api/brain/*; contract version is 1.2.0. Do not introduce the previously proposed /api/brain/v1 path without a separate consumer migration.
- Preserve legacy Backend /api/memory/* routes additively.
- BrainEntry persists id, type, content, summary, tags, source, timestamp and metadata.
- Receiver-side idempotency is durable and atomic. Scope is (orgId, projectId, operation, idempotencyKey); identical requests replay the original response, while key reuse with a different request returns 409.
- Keyword is the only implemented search mode. Exact type filtering and AND semantics for multiple tags are enforced. Semantic/hybrid return 501 UNSUPPORTED_SEARCH_MODE; the Hub preserves this stable Backend code in details.backendCode and never silently falls back.
- Stats expose nullable lastUpdated and a measured main-database-plus-WAL physical footprint.
- Delete is soft-only; tombstone and audit insertion are one transaction. Audit UPDATE/DELETE are rejected at the SQLite trigger boundary.
- HTTP authorization uses a required Bearer credential and one server-configured service principal per Backend process. Tenant/project scope is server-owned and fixed for that process.

### 11.2 Exact verification evidence

Backend PR #2 head 6b565a24b3c6a4492b1bc7010b78b18c64d51171:
- Local Node 22.14.0: 33/33 tests passed.
- npm audit --audit-level=moderate: 0 vulnerabilities.
- GitHub Actions The-Brain CI run 50371110073: SUCCESS on Node 22 and 24, including build, all tests and dependency audit.
- Backend hostile-review findings on repeated query parameters and internal SQLite error-code disclosure were fixed; regression tests were added and both review threads are resolved.

Hub PR #81 head 1bc4c0460bef855fe7ed2720cca2adb2047d88dd:
- Hub CI run 50371301406: SUCCESS on Node 22.14, 24 and 26, including typecheck, unit tests, native SQLite smoke, build and moderate-plus dependency audit.
- Exact-pair canonical integration run 50371301380: SUCCESS. The workflow checked out the exact Backend SHA above, installed locked dependencies, built both projects and ran the real compiled Hub BrainClient against an isolated provisioned Backend.
- All five Gitar review threads on PR #81 are resolved.

### 11.3 What this does not establish

- These are personal-fork feature branches, not merged canonical default-branch releases.
- No live deployment, production secret provisioning, production database migration or cloud binding change occurred.
- The service principal is fixed per process; this is not human Actor authentication, dynamic multi-tenant federation, or TenantDirectory-backed authorization.
- Auto-Memory passive capture remains unestablished and is outside these two PRs.
- Semantic/hybrid retrieval remains unsupported.

### 11.4 Current disposition

For the exact candidate pair, API route/payload compatibility and isolated consumer/provider integration are VERIFIED. Production/runtime deployment remains UNKNOWN. Full Actor/Workload identity, dynamic tenant authorization, TenantDirectory integration and Auto-Memory wiring remain NOT ESTABLISHED. The two PRs remain OPEN / DRAFT / UNMERGED.
