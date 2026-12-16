# Backend Principal and Tenant Authorization — Atomic Repair Contract

**Date:** 2026-12-17  
**Status:** DESIGN / SOURCE-EVIDENCE AUDIT — NOT IMPLEMENTED, NOT QUALIFIED  
**Repository under inspection:** `mohammadrezayaghoobi123-dev/Master_Brain`  
**Candidate PR:** #2, head `fa99a5e662d8c6d903296af4ee670beb4131df6a`  
**Protected base:** `489d086d38f46165084c7c6b5bf918be83f9fa0a`

## 1. Decision

The Backend's current shared Bearer token is a workload/service gate, not an authenticated end-user principal or tenant authorization system. The current schema and route implementation do not prove tenant/project isolation. The next root repair is therefore **principal provenance plus receiver-side tenant/project enforcement**, not another generic API feature and not an Executor integration.

TenantDirectory is the accepted canonical reference for tenant membership and policy authorization. This is a design-level authority choice only: the current TenantDirectory deployment, issuer trust, revocation behavior, and independent administrative control have not been qualified. In the connected GitHub account inventory (7 accessible repositories), no separately named TenantDirectory repository was returned; repository-scoped code search in Master_Brain also returned no TenantDirectory implementation match, and the inspected Master_Brain root tree contains no TenantDirectory top-level directory. These bounded searches do not prove that no implementation exists in another account, private installation, or external service; they mean its runtime endpoint/source is not currently identified or auditable from the connected repository set.

No runtime source, database schema, migration, secret, Worker binding, production resource, Main branch, or deployment is changed by this document.

## 2. Exact source evidence

The following source blobs were read directly at PR #2's exact head:

| File | Blob SHA | Relevant evidence |
|---|---|---|
| `infra/src/auth.js` | `c0ebe53e86a45e0479a37bc375878becb7d1d6d9` | `createAuthMiddleware(configuredToken)` validates one configured token and compares it to `Authorization: Bearer ...`; it does not parse a principal, issuer, audience, tenant, project, role, or scope. |
| `infra/src/index.js` | `d3cb6c62398e2998b2566454b4be8880dbbe5573` | A single `auth` middleware is constructed from `process.env.API_TOKEN` and attached to protected Brain routes. `source.user_id` is an allowed request-body metadata field, not authenticated identity. |
| `infra/init.sql` | `8aeb9cc9ff6828e42633b4afbfe73cbe3434be85` | `brain_entries` has no `tenant_id` or `project_id`; no tenant/project foreign keys or row-level policy are declared in this schema. |
| `infra/test/auth.test.js` | `75dedc45da46a6037b41b3b8861a190ec650f45e` | Tests cover missing/invalid shared Bearer credentials, startup fail-closed, and log redaction; they do not prove principal, membership, project scope, or cross-tenant isolation. |

**Boundedness:** this is evidence about the exact files and revision above, not proof about every deployment, external service, or uninspected repository.

## 3. Security invariants

1. **Principal provenance:** the Backend derives the effective principal only from a cryptographically verified assertion issued by a configured trusted issuer. Caller-supplied `source.user_id`, `tenant_id`, `project_id`, headers, query parameters, and body metadata never establish identity or authority.
2. **Audience and purpose binding:** every assertion is bound to the exact Backend/API audience and intended token purpose; an executor/service credential cannot be replayed as a human session and vice versa.
3. **TenantDirectory membership:** TenantDirectory is the canonical membership/policy reference. The Backend resolves the principal's current membership and authorization from it (or from a formally defined, bounded-staleness signed snapshot); client claims alone cannot override membership.
4. **Project scope:** every operation resolves an explicit project authorization under the selected tenant. Tenant membership does not imply access to every project.
5. **Receiver-side enforcement:** authorization is enforced in the Backend transaction and query path for every read, search, append, update, delete, export, and receipt operation. Hiding UI controls or filtering only in MCP Hub is insufficient.
6. **Fail closed:** missing issuer configuration, unknown signing key, invalid signature, unsupported algorithm, wrong issuer/audience, expired/not-yet-valid assertion, revoked principal, missing membership, stale generation, or unavailable required authorization state results in denial; no fallback to the shared token as user identity.
7. **Non-confused service identity:** existing `API_TOKEN` may remain a separately scoped machine credential during migration, but it must never be promoted into a human principal. Its allowed operations and tenant scope must be explicit and narrow.
8. **Audit provenance:** every accepted/rejected decision records a non-secret principal reference, tenant/project, issuer/key ID, policy version, decision ID, and reason code; raw bearer/assertion values and secrets are never logged.
9. **Atomicity:** the authorization decision and protected database effect share a transaction or a rigorously defined version/fence check so that a membership revocation cannot be bypassed by a stale request.
10. **No implicit cross-tenant access:** administrative/global access is a separate explicit permission and route class, never an empty tenant filter or a wildcard default.

## 4. Proposed authorization envelope (contract, not an adopted token format)

A verified assertion must expose, at minimum, these semantically distinct values:

| Field | Required meaning |
|---|---|
| `iss` | Configured identity issuer |
| `sub` | Stable principal identifier from that issuer |
| `aud` | Exact Backend/API audience |
| `iat`, `nbf`, `exp` | Bounded validity window and clock-skew policy |
| `jti` | Unique assertion identifier for replay/audit policy |
| `kid` | Trusted key identifier resolved from pinned issuer metadata |
| `principal_type` | Explicit human or workload/service principal |
| `tenant_ref` | Requested tenant context, validated against TenantDirectory |
| `project_ref` | Requested project context, validated under the tenant |
| `scope` | Narrow action/resource permissions |
| `policy_version` | Membership/policy snapshot or decision version |
| `membership_generation` | Monotonic revocation/fencing generation where supported |

This is an abstract claim contract, **not** a decision to use a specific JWT/JWKS provider, algorithm, key store, or token library. Those choices require issuer and key-custody qualification. Do not accept unsigned JWTs, caller-selected key URLs, algorithm fallback, or a token's tenant/project claims without TenantDirectory validation.

## 5. Atomic implementation sequence

### A — Freeze issuer and trust configuration

- Select the human identity issuer and workload identity issuer (they may be separate).
- Pin issuer identifiers, audiences, signing algorithms, key-discovery rules, key rotation, revocation, clock skew, and emergency key-compromise procedure.
- Define who can administer issuer configuration and signing keys. If one ultimate administrator controls both issuer and Backend, record this residual trust concentration; do not call it independent administration.
- Deliverable: versioned trust configuration contract and negative test vectors.

**Gate A:** no implementation until trust roots, audience, principal types, and key lifecycle are explicit.

### B — Implement principal verification as a pure boundary

- Replace the assumption that a shared Bearer token identifies a user with a verifier that returns a typed, immutable principal context.
- Separate machine/service authentication from human principal authentication.
- Reject ambiguous, malformed, expired, wrong-audience, wrong-issuer, wrong-key, unsupported-algorithm, and revoked assertions.
- Do not let route handlers read identity from untrusted request fields.

**Gate B:** deterministic unit tests pass; no network or database side effects occur before cryptographic validation.

### C — Enforce TenantDirectory membership and project scope

- Resolve membership and project permissions using TenantDirectory as the canonical reference.
- Bind the result to a policy version and membership generation.
- Define cache TTL, invalidation, stale-read behavior, and revocation semantics. If TenantDirectory is unavailable beyond the approved freshness bound, deny protected writes and sensitive reads.
- Never treat a supplied `tenant_ref` or `project_ref` as authorization.

**Gate C:** membership and policy tests pass for active, suspended, removed, expired, cross-tenant, and cross-project principals.

### D — Add database isolation

- Introduce tenant/project ownership in the data model through a separately reviewed migration plan; do not retrofit by silently trusting JSON metadata.
- Every tenant-owned row and idempotency receipt must carry an unambiguous tenant/project scope or a foreign-key path that resolves to one.
- Choose and test PostgreSQL row-level security and/or mandatory scoped query functions. If both are used, prove they agree.
- Set transaction-local tenant/principal context only from the verified server-side principal, never from client input.
- Ensure unique constraints and idempotency keys are scoped to the correct tenant/project where semantics require it.
- Existing legacy `memory` and canonical `brain_entries` behavior must have an explicit migration/backfill/compatibility policy.

**Gate D:** database tests prove that a principal from tenant A cannot read, search, mutate, delete, export, or replay receipts belonging to tenant B, including through malformed IDs and alternate routes.

### E — Conformance and hostile testing

Minimum adversarial cases:

- missing token, malformed token, wrong issuer, wrong audience, expired/not-yet-valid token, unknown/revoked key, algorithm confusion, signature corruption;
- human token presented to workload route and workload token presented to human route;
- forged `source.user_id`, `tenant_ref`, `project_ref`, role, scope, or policy version;
- active principal with removed/suspended membership;
- cross-tenant and cross-project IDOR for every read/write route;
- search/index/cache leakage across tenant boundaries;
- stale membership generation racing a write;
- revocation between admission and database commit;
- replayed assertion/JTI and idempotency receipt across tenants;
- TenantDirectory timeout, stale cache, partial outage, and inconsistent policy version;
- SQL transaction rollback, connection reuse, and pool context leakage;
- migration with legacy rows, duplicate IDs, and missing tenant mapping.

**Gate E:** all negative cases deny without side effects or cross-tenant data leakage; positive cases prove only the explicitly granted scope. Test reports bind exact source commit, schema migration hash, and test fixture version.

## 6. Migration safety and rollback

- First implementation must run on an isolated feature branch and non-production test database.
- No production migration, secret rotation, issuer activation, or rollout is authorized by this design.
- Backfill must classify rows with unknown ownership as `UNKNOWN`; never guess tenant ownership.
- Rollback must preserve isolation. A rollback that restores unscoped access is prohibited.
- Do not mark the 120 Production checklist requirements complete merely because source-level tests pass.

## 7. Current blockers and dispositions

| Blocker | Current state | Required evidence |
|---|---|---|
| Human identity issuer | UNKNOWN | Issuer, trust root, audience, key lifecycle |
| Workload identity issuer | UNKNOWN | Separate service identity and narrow permissions |
| TenantDirectory implementation/runtime endpoint | NOT LOCATED in the 7 accessible repositories inspected | Exact repository or endpoint, version, API, owner/admin boundary |\n| TenantDirectory production authority | NOT QUALIFIED | Runtime API, signing/trust, consistency, revocation, availability contract |
| Project authorization model | UNKNOWN | Resource/action matrix and policy semantics |
| Database tenant isolation | NOT IMPLEMENTED / NOT PROVEN | Schema, RLS/query enforcement, cross-tenant tests |
| Cross-repository CI read boundary | BLOCKED | Repository-scoped read-only `CROSS_REPO_READ_TOKEN` or equivalent supported trust design |
| Independent administration | NOT DEMONSTRATED | Separate administrative principals/failure domains or explicit residual risk |

## 8. Explicit non-goals

- No merge, deployment, production mutation, secret creation, or credential disclosure.
- No assumption that MCP Hub, Dashboard, Ledger, Scheduler, or an Executor can enforce Backend authorization on the Backend's behalf.
- No reliance on UI filtering, request-body identity, or a shared Bearer token as end-user authentication.
- No automatic acceptance of a specific identity provider or signing-key custody design.
- No weakening of Production gates or false completion of checklist items.

## 9. Exit criteria

This repair is complete only when Gates A–E have exact-head reproducible evidence, the Backend enforces principal/membership/project scope on every protected operation, cross-tenant negative tests pass at both API and database layers, revocation/fencing races are covered, and the 120-item Production checklist is independently reconciled without waivers. Until then: **BLOCKED / NOT QUALIFIED**.
