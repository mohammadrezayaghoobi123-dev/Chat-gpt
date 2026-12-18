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

## 14. Acceptance gates

- **H0 — Trust Model:** two independent identity authorities and threat boundaries approved.
- **H1 — Protocol Contract:** token claims, audiences, delegation, key rotation, revocation, and error semantics specified.
- **H2 — Authorization Model:** policy inputs, tenant/project membership, service permissions, and deny-by-default semantics specified.
- **H3 — Resource Enforcement:** Backend and each downstream service enforce the same contract at their own boundaries.
- **H4 — Adversarial Verification:** negative tests prove no cross-tenant access, actor forgery, replay, or unauthorized side effect.
- **H5 — Integration Evidence:** exact commit SHA, CI run IDs, integration receipts, and deployment evidence (if later authorized) are recorded.

No gate passes by document existence alone. Unknown evidence remains UNKNOWN.

## 15. Current implementation boundary

This is a design contract only. At the time of writing:
- Backend uses one configured `API_TOKEN` Bearer credential for protected Brain routes; the middleware verifies that shared secret but does not establish a distinct Actor/Workload identity or identify the calling service beyond possession of the shared token.
- The canonical `brain_entries` schema has no `tenant_id` or `project_id`; the legacy `memory` table also has no tenant/project boundary.
- The BrainEntry input validator currently permits `source.user_id` as a metadata field and persists it inside the `source` JSON object. This value is caller-supplied and MUST NOT be interpreted as authenticated Actor identity, membership, or authorization evidence. The current route does not derive authorization from it.
- Hub's fail-closed `BRAIN_API_KEY` checks authenticate the Hub-to-Backend shared service boundary only; they do not prove an initiating Actor.
- No identity provider, STS, signing-key custody system, or tenant membership authority has been selected or implemented.
- No database migration, Main change, Production change, merge, or deployment is authorized by this document.

## 16. Decisions intentionally left open

The following require evidence and a later explicit decision:
1. Actor/Workload issuer and federation trust roots.
2. Service Principal credential mechanism (for example workload federation, mTLS, or managed service identity).
3. Token exchange deployment topology and key custody.
4. Maximum token lifetime and revocation propagation SLO.
5. Tenant/project membership source of truth.
6. Database isolation mechanism and migration/backfill strategy.
7. Cross-repository audit event schema and retention.

Until these are resolved, the system MUST NOT claim end-to-end identity federation or tenant isolation.
