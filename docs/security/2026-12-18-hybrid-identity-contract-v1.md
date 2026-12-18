# Hybrid Actor / Workload / Service Identity Contract v1

**Status:** Proposed architecture contract; implementation not authorized by this document  
**Date:** 2026-12-18  
**Scope:** Master Brain cross-repository trust boundary  
**Decision basis:** User-approved hybrid model: independent Actor/Workload identity and Service Principal identity authorities, one shared authorization policy plane.

## 1. Purpose

Define a vendor-neutral trust contract for requests crossing MCP Hub, Backend, Ledger, Scheduler, Executor, and Artifact Authority. The contract prevents a service credential from being mistaken for a human identity, prevents a caller from asserting its own tenant/project authority, and makes delegated execution auditable end-to-end.

This document does not select an identity provider, create credentials, change a database schema, deploy infrastructure, or authorize Main/Production changes.

## 2. Normative language

The terms MUST, MUST NOT, SHOULD, SHOULD NOT, and MAY are normative requirements.

## 3. Security objectives

1. Authenticate the initiating Actor or Workload independently from the calling Service.
2. Authenticate each Service Principal independently from the Actor/Workload authority.
3. Preserve both identities across delegation without allowing one to impersonate the other.
4. Authorize every resource/action against trusted Tenant and Project membership.
5. Bind every access token to issuer, audience, expiry, scope, and unique token identity.
6. Make retries, revocation, and audit evidence deterministic.
7. Fail closed when identity, authorization, policy, key status, or tenant binding is unknown.

## 4. Explicit trust planes

### 4.1 Actor / Workload Identity Plane

This authority authenticates:
- Human Actors (interactive user subjects).
- Workloads (automated jobs, agents, CI tasks, scheduled processes).

The authority MUST issue verifiable identity assertions with an issuer, stable subject, expiry, and cryptographic signature. Human and workload subjects MUST have distinguishable subject types and lifecycle controls.

A workload identity MUST NOT be silently upgraded to a human identity. A service MUST NOT mint or edit Actor claims.

### 4.2 Service Principal Plane

A separate authority authenticates each calling service, including MCP Hub, Backend internal services, Ledger, Scheduler, Executor, and Artifact Authority.

Each Service Principal MUST have its own stable identifier, credential/key lifecycle, audience permissions, and least-privilege policy. Service credentials MUST NOT be accepted as proof of a human Actor.

The two identity authorities MUST NOT share signing keys or subject namespaces.

### 4.3 Token Exchange / Delegation Authority

A dedicated Security Token Service (STS) or equivalent trusted component MAY exchange independently verified subject and service credentials for a short-lived delegated access token.

The exchange MUST:
- Verify the Actor/Workload assertion against its configured issuer, signature, audience, expiry, and subject type.
- Independently verify the Service Principal credential.
- Confirm that the Service Principal is allowed to act for the subject type and requested audience.
- Preserve the original subject and identify the acting Service Principal.
- Issue a token with a single resource audience, narrow scopes, short expiry, unique token identifier, and explicit delegation chain.
- Reject missing, ambiguous, expired, revoked, or conflicting identity inputs.

The exchange MUST NOT accept Actor, Tenant, Project, role, or scope values supplied only by an untrusted request body or header.

### 4.4 Shared Authorization Plane

One policy decision interface evaluates the authenticated identities and requested operation. Sharing policy evaluation MUST NOT merge the underlying identity authorities or their keys.

The minimum policy input is:

`actor, workload, service, tenant, project, resource, action, audience, scope, context`

Fields not applicable to a request MUST be explicitly absent or typed as not-applicable; they MUST NOT be silently inferred.

### 4.5 Resource Enforcement Plane

Every resource boundary MUST enforce authorization independently. A successful decision at MCP Hub does not authorize Backend, Ledger, Scheduler, Executor, or Artifact Authority by implication.

Each service MUST validate the token audience and scope intended for itself before executing an operation.

## 5. Delegated token contract

The exact serialization is implementation-specific, but a conforming token MUST provide equivalent authenticated fields:

| Field | Requirement |
|---|---|
| `iss` | Trusted issuer of the delegated token |
| `sub` | Stable initiating Actor or Workload subject |
| `aud` | Exactly the intended resource/service audience |
| `exp` | Short expiry; maximum lifetime set by security policy |
| `iat` | Issuance time |
| `jti` | Unique token identifier for replay/audit controls |
| `client_id` / equivalent | Authenticated acting Service Principal |
| `act` / delegation chain | Verifiable identity of the acting service and prior delegation |
| `scope` | Narrow, operation-specific permissions |
| `tenant` / `project` | Only if established by trusted membership/authorization data |

A resource MUST reject:
- Wrong issuer or audience.
- Missing/invalid signature or unsupported algorithm.
- Expired token or token issued implausibly in the future.
- Revoked issuer key, subject, service credential, or grant.
- Missing required subject/service identity.
- Invalid delegation chain.
- Scope broader than the resource's allowed policy.
- Tenant/project binding not established by trusted authority.
- Replayed one-time credentials where the operation requires one-time use.

A token's presence is authentication evidence, not an unconditional authorization grant.

## 6. Tenant and Project authority

Tenant and Project are authorization boundaries, not caller-provided labels.

1. The request body MUST NOT be authoritative for tenant or project.
2. A caller-supplied `X-Tenant-ID`, `X-Project-ID`, query parameter, or metadata field MUST NOT override trusted claims or membership records.
3. Tenant/project membership MUST be resolved from a trusted issuer or authoritative membership store.
4. Every read, write, search, update, delete, export, and artifact fetch MUST be tenant/project scoped at the resource boundary.
5. Cross-tenant operations require an explicit, separately audited administrative capability.
6. Missing tenant/project context on a tenant-scoped resource MUST result in denial, not a global/default tenant.
7. Database row-level enforcement SHOULD provide defense in depth after application-level authorization is established.

No schema migration is specified here. The canonical Backend table currently requires a separate reviewed migration plan before any tenant columns, constraints, indexes, or row-level policies are introduced.

## 7. Observed Backend enforcement baseline (source audit)

The following is a source-level observation of the personal Backend fork `mohammadrezayaghoobi123-dev/Master_Brain`, exact `main` HEAD `489d086d38f46165084c7b6c5bf918be83f9fa0a`, reviewed on 2026-12-18. It is not a runtime exploit result.

| Surface | Current source behavior | Identity / isolation consequence |
|---|---|---|
| `POST /api/brain/entries` | Protected by shared `auth`; inserts into `brain_entries` without tenant/project predicate or columns | Service possession is checked; Actor and tenant ownership are not established |
| `GET /api/brain/recent` | Protected by shared `auth`; selects from all `brain_entries`, optional type filter only | No tenant/project row filter |
| `GET /api/brain/search` | Protected by shared `auth`; keyword/full-text conditions operate over all `brain_entries` | Search can cross any future tenant boundary unless query scoping is added |
| `GET /api/brain/stats` | Protected by shared `auth`; aggregate counts and storage stats are global | Aggregate metadata is not tenant-scoped |
| `DELETE /api/brain/entries/:id` | Protected by shared `auth`; deletes by UUID only | No ownership predicate is present |
| Legacy `/memory/*` | Uses the same shared auth middleware; legacy `memory` schema has no tenant/project columns | Legacy API is also not tenant-isolated |
| `GET /api/brain/health` | Public health-only route | Must remain free of data or identity disclosure |

Source-level facts:
- `infra/src/auth.js` validates one configured `API_TOKEN` Bearer secret with a timing-safe comparison. This authenticates possession of a shared credential, not an individual Actor or a cryptographically distinct Service Principal.
- `infra/src/index.js` attaches this middleware to protected Brain routes, but does not construct a verified Actor/Workload/Service identity context.
- `infra/init.sql` and `infra/migrations/002_brain_entries_contract.sql` define `brain_entries` without `tenant_id` or `project_id`; the legacy `memory` table is similarly unscoped.
- `source.user_id` is accepted and stored as caller-provided metadata. It is not a verified subject claim and must never be used for access control.

### Required enforcement change (not yet implemented)

Before enabling multi-tenant use, each tenant-scoped operation MUST receive a verified authorization context and enforce tenant/project scope in the SQL operation itself or through equivalent database-enforced row isolation. In particular:
- Create MUST bind the new row to a tenant/project from trusted authorization context, never request JSON.
- Recent and search MUST scope both returned rows and count aggregates.
- Stats MUST aggregate only within the authorized tenant/project.
- Delete MUST include tenant/project ownership in the mutation predicate and must not reveal cross-tenant row existence.
- Legacy routes MUST be either brought under the same enforcement contract or explicitly isolated/disabled before multi-tenant production use.

This baseline makes the present risk concrete: the shared token currently grants access to the whole Brain dataset to any caller possessing it. Do not claim tenant isolation until the above operations and adversarial tests are implemented.

## 8. Service-to-service operations without a human Actor

Some scheduled or infrastructure operations have no initiating human. These MUST use an explicit workload/service subject and a bounded purpose.

They MUST NOT fabricate a human `sub`, reuse a stale user token, or infer a user from the Service Principal. Policy MUST separately define which service-only actions are permitted and which require an Actor delegation.

## 9. Credential and key lifecycle

- Actor/Workload and Service Principal signing authorities MUST have independent key material and rotation schedules.
- Private signing keys MUST never be copied into application repositories, logs, build artifacts, or client-visible configuration.
- Verification MUST support controlled key rotation with bounded overlap and explicit key status.
- Revocation and emergency key disablement MUST propagate to all resource verifiers within a documented maximum interval.
- Unknown key status MUST deny access.
- Token and credential material MUST be redacted from logs, traces, error messages, and audit exports.

## 10. Replay, idempotency, and request binding

- Each delegated token MUST have a unique `jti`.
- Mutating operations MUST retain receiver-side idempotency semantics; token replay protection MUST NOT replace idempotency.
- Idempotency receipts MUST be scoped to the authenticated tenant/project and operation namespace.
- The request's method, resource, audience, and relevant operation identity SHOULD be bound to the authorization decision.
- Retries after ambiguous side effects MUST remain UNKNOWN until reconciled by durable evidence; they MUST NOT be treated as safe retries merely because a token is short-lived.

## 11. Audit contract

Every authorization decision and consequential operation MUST emit a structured, tamper-evident audit record containing at least:
- request/correlation identifier;
- Actor or Workload subject identifier and type;
- acting Service Principal identifier;
- delegation/token identifier or privacy-preserving digest;
- tenant and project identifiers established by trusted authority;
- resource and action;
- policy version and decision;
- issuer/key identifier and audience;
- decision timestamp and outcome;
- downstream receipt/artifact references where applicable.

Raw bearer tokens, private keys, and secrets MUST NOT be recorded.

## 12. Threat model and mandatory negative tests

| Threat | Required expected result |
|---|---|
| Service attempts to forge Actor subject | Deny; no resource side effect |
| Caller changes tenant in request body | Ignore untrusted value or deny; never cross tenant |
| Caller changes project header | Deny or resolve trusted membership only |
| Actor token presented to wrong audience | Deny |
| Service token presented as Actor token | Deny |
| Delegation chain omits acting service | Deny |
| Expired or revoked signing key | Deny |
| Unknown issuer/key status | Deny |
| Replay of one-time grant | Deny and audit |
| Workload requests human-only action | Deny |
| Missing tenant on tenant-scoped resource | Deny |
| Policy engine unavailable or indeterminate | Deny |
| Backend allows request but Ledger denies | No Ledger side effect; preserve denial evidence |
| Artifact reference points to another tenant | Deny fetch and disclose no metadata |

Tests MUST assert both the response and absence of unauthorized side effects.

## 13. Rollout and compatibility strategy

1. Inventory all current service-to-service calls and their existing credentials.
2. Define issuer metadata, subject types, audiences, scopes, and key lifecycle without choosing a vendor prematurely.
3. Implement verification in shadow/observe mode only where no access is granted based on unverified data.
4. Add enforcement at one isolated resource boundary at a time.
5. Add tenant/project storage enforcement only after a reviewed migration, backfill, and rollback plan.
6. Remove legacy shared-token paths only after telemetry proves all legitimate callers have migrated.
7. No dual-acceptance mode may silently treat a legacy service token as an Actor token.

Any compatibility exception MUST have an owner, expiry date, exact scope, audit marker, and negative test.

## 14. H2 — Tenant / Project Authorization Policy Model

**Status:** Normative policy contract proposal; membership authority and role assignments remain unselected. This section defines the enforcement interface and deny rules, not a production permission grant.

### 14.1 Authority and provenance

1. The Policy Decision Point (PDP) MUST consume a verified identity context produced by the trusted token verifier. It MUST NOT reconstruct identity from request JSON, query parameters, arbitrary headers, MCP tool arguments, or source.user_id.
2. Tenant/project membership MUST be resolved through a pluggable authoritative membership interface. The source of truth remains an explicit open decision; until configured and verified, tenant-scoped access is denied.
3. A request may name a requested tenant/project as a selector, but that selector is untrusted input. The PDP MUST prove the subject's membership and the service's delegated permission for that exact scope before returning ALLOW.
4. A resource MUST derive effective tenant/project from the verified authorization decision, not copy it from caller payload. Conflicting caller-supplied scope MUST be rejected or ignored with an audit event; it MUST never widen access.
5. source.user_id remains non-authoritative metadata. New writes SHOULD persist separate server-derived created_by_subject and created_by_subject_type fields; legacy values MUST NOT be backfilled into authenticated identity fields.

### 14.2 Canonical policy input and decision

The PDP input MUST contain:
- Verified subject identifier and type (actor or workload).
- Verified acting Service Principal identifier.
- Delegation-chain identifier and validated grant.
- Effective tenant and project identifiers, each with provenance.
- Resource type and stable resource identifier, when applicable.
- Canonical action.
- Target service audience and requested scope.
- Authentication assurance / credential status.
- Policy version, request time, and relevant resource state.

The PDP returns exactly one of:
- **ALLOW** — explicit matching policy and membership evidence exist.
- **DENY** — an explicit policy prohibition or failed requirement exists.
- **INDETERMINATE** — membership, policy, key status, resource ownership, or dependency evidence is unavailable or ambiguous.

INDETERMINATE MUST be enforced as DENY. The decision record MUST include a stable decision ID, policy version, evaluated subject/service/scope, reason code, and timestamp. Error responses MUST NOT disclose whether a resource exists in another tenant.

### 14.3 Minimum role/action matrix (proposed baseline)

Roles are tenant/project-scoped grants, not global labels. These names define minimum capabilities for implementation and are not assertions that such roles currently exist.

| Principal / grant | Read recent | Search | Read stats | Create entry | Delete own | Delete others | Cross-tenant admin |
|---|---:|---:|---:|---:|---:|---:|---:|
| Actor: Viewer | Allow | Allow | Allow (scoped) | Deny | Deny | Deny | Deny |
| Actor: Contributor | Allow | Allow | Allow (scoped) | Allow | Allow | Deny | Deny |
| Actor: Maintainer | Allow | Allow | Allow (scoped) | Allow | Allow | Allow (same scope) | Deny |
| Workload: explicitly granted | By scope only | By scope only | By scope only | By scope only | By scope only | Deny by default | Deny |
| Service Principal alone | Deny | Deny | Deny | Deny | Deny | Deny | Deny |
| Break-glass administrator | Deny unless separately granted | Deny unless separately granted | Deny unless separately granted | Deny unless separately granted | Deny unless separately granted | Deny unless separately granted | Deny unless separately granted |

A workload grant MUST name tenant/project, resource, action, purpose, audience, expiry, and issuer. It MUST NOT inherit a human Actor's role merely because it executes on that Actor's behalf. Delegated Actor requests require both the Actor's permission and the Service Principal's permission; effective permissions are their intersection.

Cross-tenant administration is not implied by Maintainer or Service Principal status. It requires a separate high-assurance capability, explicit target scope, short expiry, reason/ticket reference, and immutable audit evidence. No such grant is currently configured.

### 14.4 Backend route-to-policy mapping

| Backend surface | Canonical action | Mandatory scope / ownership enforcement |
|---|---|---|
| POST /api/brain/entries | brain.entry.create | Bind tenant/project from verified context; derive creator subject server-side; reject scope mismatch |
| GET /api/brain/recent | brain.entry.list | Filter rows and all pagination/count metadata by effective tenant/project |
| GET /api/brain/search | brain.entry.search | Apply tenant/project predicate before ranking, result selection, and count aggregation |
| GET /api/brain/stats | brain.stats.read | Aggregate only within effective tenant/project; no global totals for tenant-scoped callers |
| DELETE /api/brain/entries/:id | brain.entry.delete | Mutation predicate MUST include resource ID and effective tenant/project; enforce own-vs-others role |
| Legacy /memory/* | Explicit legacy action per operation | Deny tenant-scoped access until equivalent scope and ownership checks exist; no shared-token bypass |
| GET /api/brain/health | system.health.read | Public health-only response; no tenant data, counts, credentials, or internal exception detail |

Every list/search/stats endpoint MUST scope both primary data and secondary metadata (counts, facets, pagination totals, timing-derived existence signals where feasible). Delete of an out-of-scope identifier MUST produce the same externally observable not-found behavior as a nonexistent identifier.

### 14.5 Resource-boundary invariants

- Backend MUST independently verify audience, signature, expiry, issuer/key status, subject type, acting service, delegation, scope, and policy decision.
- A Hub ALLOW decision is not a Backend authorization receipt. Backend MUST evaluate its own resource boundary.
- Tenant/project predicates MUST be present in the database operation or enforced by a demonstrably equivalent database isolation mechanism. Application-side filtering after a global query is insufficient.
- Create, update, delete, export, search, artifact fetch, and aggregate operations MUST share the same scope semantics.
- Idempotency keys and durable receipts MUST be namespaced by effective tenant, project, action, and resource/service; a collision in another tenant MUST NOT disclose or replay its result.
- Audit events MUST record requested scope separately from effective authorized scope, so attempted scope escalation remains visible.
- Membership or grant revocation MUST have a documented freshness bound. If freshness cannot be established, high-risk writes and deletes fail closed.

### 14.6 Migration and legacy-data rules

1. No existing row may be assigned to a tenant by guessing from source.user_id, timestamps, caller metadata, or current shared-token possession.
2. Rows with unknown ownership remain quarantined / inaccessible to tenant-scoped APIs until a separately evidenced ownership reconciliation is approved.
3. Migration MUST define deterministic mapping, duplicate/orphan handling, indexes, constraints, backup, rollback, and a no-cross-tenant regression suite before execution.
4. During migration, old global endpoints MUST be disabled or isolated from tenant-scoped traffic. There MUST NOT be a compatibility fallback that returns unscoped rows when tenant context is missing.
5. Rollback MUST NOT restore globally readable endpoints or discard ownership/audit evidence.

### 14.7 H2 acceptance tests

H2 is not complete until automated tests demonstrate:
- Actor A cannot list, search, count, read stats for, or delete Tenant B data by changing body, header, query, path ID, or MCP arguments.
- A Contributor cannot delete another Actor's row; a Maintainer can only do so within the same authorized tenant/project.
- Workload without an explicit scoped grant is denied; workload cannot claim an Actor subject or inherit Actor roles.
- Service Principal without a valid Actor delegation or explicit workload grant cannot access Brain data.
- Search ranking, count, pagination, stats, and error behavior do not leak cross-tenant existence or metadata.
- Legacy /memory/* cannot bypass the canonical policy.
- Unknown membership, stale/revoked grant, PDP outage, ambiguous project, invalid audience, or missing tenant all fail closed with no side effect.
- Same idempotency key across two tenants yields isolated receipts and no cross-tenant response replay.
- Every denial and consequential allow has an audit record with decision ID and policy version, without secrets.

**H2 status at this revision:** Specified at contract level; implementation, authoritative membership source, role assignment, migration, adversarial test execution, and runtime isolation evidence remain **UNKNOWN / NOT IMPLEMENTED**.

## 15. Acceptance gates

- **H0 — Trust Model:** two independent identity authorities and threat boundaries approved.
- **H1 — Protocol Contract:** token claims, audiences, delegation, key rotation, revocation, and error semantics specified.
- **H2 — Authorization Model:** policy inputs, tenant/project membership, service permissions, and deny-by-default semantics specified.
- **H3 — Resource Enforcement:** Backend and each downstream service enforce the same contract at their own boundaries.
- **H4 — Adversarial Verification:** negative tests prove no cross-tenant access, actor forgery, replay, or unauthorized side effect.
- **H5 — Integration Evidence:** exact commit SHA, CI run IDs, integration receipts, and deployment evidence (if later authorized) are recorded.

No gate passes by document existence alone. Unknown evidence remains UNKNOWN.

## 16. Current implementation boundary

This is a design contract only. At the time of writing:
- Backend uses one configured `API_TOKEN` Bearer credential for protected Brain routes; the middleware verifies that shared secret but does not establish a distinct Actor/Workload identity or identify the calling service beyond possession of the shared token.
- The canonical `brain_entries` schema has no `tenant_id` or `project_id`; the legacy `memory` table also has no tenant/project boundary.
- The BrainEntry input validator currently permits `source.user_id` as a metadata field and persists it inside the `source` JSON object. This value is caller-supplied and MUST NOT be interpreted as authenticated Actor identity, membership, or authorization evidence. The current route does not derive authorization from it.
- Hub's fail-closed `BRAIN_API_KEY` checks authenticate the Hub-to-Backend shared service boundary only; they do not prove an initiating Actor.
- No identity provider, STS, signing-key custody system, or tenant membership authority has been selected or implemented.
- No database migration, Main change, Production change, merge, or deployment is authorized by this document.

## 17. Decisions intentionally left open

The following require evidence and a later explicit decision:
1. Actor/Workload issuer and federation trust roots.
2. Service Principal credential mechanism (for example workload federation, mTLS, or managed service identity).
3. Token exchange deployment topology and key custody.
4. Maximum token lifetime and revocation propagation SLO.
5. Tenant/project membership source of truth.
6. Database isolation mechanism and migration/backfill strategy.
7. Cross-repository audit event schema and retention.

Until these are resolved, the system MUST NOT claim end-to-end identity federation or tenant isolation.
