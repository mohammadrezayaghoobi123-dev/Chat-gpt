# Backend Tenant Identity and BrainEntry Isolation — Hostile Audit

- Audit ID: MB-AUDIT-BACKEND-TENANT-001
- Date: 2026-12-07
- Status: Evidence-only security finding; remediation design required
- Production authorization: NONE
- Protected API/data contract changes: NOT AUTHORIZED
- Main / Production mutation: NONE

## 1. Scope and exact refs

Repositories and candidate refs inspected:

- `mohammadrezayaghoobi123-dev/Master_Brain`
  - PR #2 head: `fa99a5e662d8c6d903296af4ee670beb4131df6a`
  - PR #19 head: `5befeb7d08cc9c268e8025b8ff49d2c649268453`, stacked on PR #2
  - `infra/src/auth.js` blob: `3ca59b1b1463ec99c383810a7016deeefae43e69`
  - `infra/src/security-audit.js` blob: `71ebfe186e58ce44519abf552f7a76396a8da01b`
  - `infra/src/index.js` blob on PR #19: `d3cb6c62398e2998b2566454b4be8880dbbe5573`
  - `infra/migrations/002_brain_entries_contract.sql` blob: `dc71907fbc5ceb18b025489339eb225f25b37032`
- `mohammadrezayaghoobi123-dev/Master-Brain-MCP-Hub`
  - PR #58 head: `76cce4d93e160a5c052b4a3106bc4616d10eb2e3`
  - `src/tools/index.ts` blob: `180b85850b9e558a03a89008b21db5159e192b26`
  - `src/brain/client.ts` blob: `c76391644e28512deb3f6ae83741ee28ad0c9d95`

All PRs referenced above remain OPEN / DRAFT / UNMERGED at audit time. Backend main remains `489d086d38f46165084c7b6c5bf918be83f9fa0a`; MCP Hub main remains `07c0a5c392a50fbd1b4adde93be033f406e76243`.

## 2. Confirmed source findings

### 2.1 Authentication is service-token authentication, not tenant identity

- Backend `infra/src/auth.js` validates one configured `API_TOKEN` and compares the presented Bearer token against it using `timingSafeEqual`.
- The middleware does not resolve a user, workload principal, tenant, project membership, role, or authorization decision.
- PR #19 adds timestamped, privacy-conscious audit events for failed authentication and rate-limit rejection. It does not add principal or tenant resolution.
- The accepted `source.user_id` BrainEntry field is caller-provided metadata; it is not populated from a verified principal and cannot be treated as an authorization boundary.

### 2.2 BrainEntry storage has no tenant ownership column or database policy

- Migration `002_brain_entries_contract.sql` creates `brain_entries` with id, type, content, summary, tags, source, metadata, and created_at.
- The inspected schema has no `tenant_id`, owner principal, tenant foreign key, row-level security policy, or tenant-scoped unique key.
- `brain_entry_idempotency` is keyed by a global `idempotency_key`, not a tenant-scoped composite key.

### 2.3 Read/write/delete routes are not tenant-scoped

At Backend PR #19 exact source:

- POST `/api/brain/entries` inserts a BrainEntry without server-derived tenant ownership.
- GET `/api/brain/recent` selects from `brain_entries` with optional type filtering and no tenant predicate.
- GET `/api/brain/search` builds keyword/hybrid predicates from query/type/tags, but no tenant predicate.
- GET `/api/brain/stats` aggregates the full table and storage size.
- DELETE `/api/brain/entries/:id` deletes by UUID only, with no tenant predicate.
- All these routes use the same service-level auth middleware.

Consequently, any caller possessing the shared service token can address the same global BrainEntry data set. This is a confirmed authorization-design gap for multi-tenant exposure. It is not evidence that an unauthenticated external party can bypass the token.

### 2.4 MCP Hub tool surface

- PR #58 exports search, save, stats, recent, and observe tools from `src/tools/index.ts`.
- BrainClient contains a `delete(id)` method calling the Backend DELETE route, but the Hub does not export a `brain_delete` MCP tool.
- This is a capability-surface inconsistency, not proof that the Backend delete endpoint is missing. Do not expose deletion until tenant authorization and ownership checks are established.

## 3. Threat model and failure modes

| Threat / failure | Evidence | Impact | Required control |
|---|---|---|---|
| Cross-tenant read | Recent/search/stats queries have no tenant predicate | One tenant can read another tenant's BrainEntries if they share the service credential | Server-derived tenant scope and DB-enforced isolation |
| Cross-tenant write / spoofed ownership | Insert accepts caller metadata `source.user_id`; no tenant ownership column | Caller can label content with another user ID; metadata does not establish ownership | Derive owner/tenant from authenticated principal; reject caller-supplied authority fields |
| Cross-tenant delete | Delete is UUID-only | A token holder can delete records without tenant ownership verification | Tenant-scoped DELETE and authorization check in same transaction |
| Global aggregate leakage | Stats aggregates entire table | Tenant usage/activity can be inferred across tenants | Tenant-scoped stats and bounded metadata |
| Idempotency collision / cross-tenant replay | Global idempotency key primary key | A shared key namespace can couple otherwise unrelated tenant requests | Tenant-scoped idempotency namespace and immutable request binding |
| Credential blast radius | Single shared `API_TOKEN` | Compromise or over-distribution grants service-wide data access | Workload identity, scoped credentials, rotation and revocation |
| False confidence from audit hardening | PR #19 records failed auth/rate limits only | Audit telemetry may be mistaken for authorization correctness | Keep auth telemetry and authorization evidence as separate acceptance dimensions |

## 4. Protected-contract boundary

The current API contract documents Bearer authentication and is treated as protected. This audit does not authorize changing it, adding required request fields, changing response shapes, or silently reinterpreting `source.user_id`.

Do not patch tenant_id into the current request body and assume the problem is solved: a client-supplied tenant identifier is attacker-controlled unless bound to a verified principal by a trusted server-side identity authority.

## 5. Safe remediation decomposition — proposal only

No remediation implementation is approved by this audit. Before code changes, produce an additive, versioned design that preserves the existing contract and legacy behavior:

1. **Identity issuer and principal mapping:** define trusted issuers, workload/user subject semantics, token audience, expiry, rotation, revocation, and tenant-membership lookup. Never accept tenant identity from arbitrary request metadata.
2. **Tenant ownership model:** define immutable tenant ownership for BrainEntry and a migration/backfill strategy. Existing rows without provable ownership must remain quarantined or explicitly single-tenant; do not guess owners.
3. **Database defense in depth:** define row-level security or equivalent transaction-scoped database enforcement, connection-pool reset guarantees, and fail-closed behavior when tenant context is absent.
4. **Route-level scope:** atomically scope create, recent, search, stats, and delete. Verify no query path, count query, subquery, or error path bypasses tenant filtering.
5. **Idempotency isolation:** scope idempotency receipts by tenant and bind the canonical request hash and stored response to the same tenant.
6. **MCP boundary:** derive tenant context from authenticated workload identity; do not add delete to MCP until authorization is proven.
7. **Adversarial tests:** two-tenant read/write/search/stats/delete isolation; forged `source.user_id`; missing/expired/revoked identity; pooled-connection context leakage; malformed tenant context; concurrent membership revocation; idempotency replay across tenants; legacy row handling; direct SQL/RLS bypass attempts.
8. **Operational proof:** migration rehearsal, rollback plan, backup/restore, least-privilege DB role, Staging two-tenant end-to-end test, result read-back, and audit evidence.

## 6. Acceptance gates

This capability remains NOT_ESTABLISHED until all of the following are demonstrated on exact immutable refs:

- Verified principal-to-tenant binding independent of request-supplied metadata.
- Database-enforced tenant isolation, not only route-level filters.
- Every read/write/aggregate/delete path scoped to the authenticated tenant.
- No cross-tenant idempotency collision or replay.
- Adversarial negative tests and pool-reuse tests pass.
- Existing protected contract and legacy endpoints remain compatible or a separately approved versioned migration exists.
- Staging evidence proves two tenants cannot observe, mutate, or delete one another's records.
- Security, recovery, migration and rollback checks pass.

## 7. Audit conclusion

Backend PR #19 improves authentication-failure and rate-limit auditability, but does not establish multi-tenant identity or BrainEntry isolation. The current schema and route queries are global behind one shared service token. This is a release-blocking gap for multi-tenant exposure, not a reason to weaken the protected API contract or infer that the entire Backend is unusable.

Keep Backend PR #2/#19 and Hub PR #58 OPEN / DRAFT. Do not merge, deploy, migrate a live database, expose the service to multiple tenants, or add MCP deletion until the additive identity/isolation design and adversarial acceptance gates are approved and proven.
