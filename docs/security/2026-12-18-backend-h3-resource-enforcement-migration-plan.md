# H3 — Backend Resource-Boundary Enforcement and Tenant Data Migration Plan

**Status:** Design/implementation contract only. This document does not implement a migration, change application code, or authorize deployment.

**Source baseline:** `mohammadrezayaghoobi123-dev/Master_Brain` `main` at `489d086d38f46165084c7b6c5bf918be83f9fa0a`, source inspected 2026-12-18.

## 1. Verified baseline and exact failure surface

The current Backend uses one configured `API_TOKEN` Bearer secret. It does not construct a verified Actor, Workload, or Service Principal context. The canonical `brain_entries` table has no tenant/project columns; the legacy `memory` table is also unscoped.

Observed route behavior at the baseline SHA:

| Route | Current SQL behavior | Required H3 behavior |
|---|---|---|
| `POST /api/brain/entries` | Inserts without tenant/project | Derive tenant/project from verified authorization context and insert them atomically |
| `GET /api/brain/recent` | Global table read; optional type filter | Tenant/project predicate in SQL before ordering/limit |
| `GET /api/brain/search` | Search predicates operate on global table; separate global count | Scope both result query and count query before search/ranking/aggregation |
| `GET /api/brain/stats` | Four global aggregates and global table-size metadata | Scope all row-derived aggregates; do not expose global storage metadata to tenant callers |
| `DELETE /api/brain/entries/:id` | Deletes by UUID only | Delete predicate includes UUID + tenant + project scope + ownership policy |
| `/memory/*` | Legacy global table operations | Disable or isolate until the same scope contract is enforced |
| `GET /api/brain/health` | Public health-only route | Remain public and data-free |

The existing idempotency table uses a globally unique `idempotency_key`. It must be redesigned for tenant/project/action isolation before multi-tenant writes are enabled.

## 2. Non-negotiable safety invariants

1. **No inferred ownership.** Never assign a tenant or project to existing rows from `source.user_id`, `source.project`, timestamps, tags, current shared-token possession, or operator guesswork.
2. **Unknown means quarantined.** Existing rows without independently verified ownership remain inaccessible to tenant-scoped APIs.
3. **No global fallback.** Missing, malformed, expired, revoked, ambiguous, or unavailable identity/membership/policy context returns deny/indeterminate; never run an unscoped query.
4. **DB predicate is mandatory.** Filtering global results in application memory is prohibited.
5. **Independent resource verification.** Backend verifies issuer, signature, audience, expiry, key status, subject type, acting service, delegation, scope, and policy. A Hub-side allow is not a Backend authorization receipt.
6. **Pool safety.** Tenant context is transaction-local and set only after acquiring a DB client; it must not leak across pooled connections.
7. **No legacy bypass.** Legacy `/memory/*` cannot retain a shared-token path that reaches global data.
8. **No destructive migration.** No row deletion, reassignment, or automatic archival is part of the initial migration.

## 3. Required prerequisite interfaces

Before enabling scoped routes, Backend must have explicit interfaces with contract tests:

- `verifyRequestIdentity(request)`: validates trusted issuer/key, signature, audience, expiry, subject type, acting service, and delegation; returns a typed immutable identity context or a typed denial.
- `resolveMembership(identity, requestedScope)`: resolves membership from an authoritative source. No source has been selected yet; until configured, return `INDETERMINATE`.
- `authorize(identity, membership, resource, action)`: returns `ALLOW | DENY | INDETERMINATE`, decision ID, policy version, effective scope, and reason code.
- `withAuthorizedTransaction(pool, decision, callback)`: opens a transaction, installs transaction-local tenant/project context, runs only scoped SQL, commits or rolls back, and always releases the client.

These interfaces are contracts, not permission to invent a local allow-list, default tenant, or static identity. The existing `API_TOKEN` may remain temporarily for a separately bounded legacy service boundary, but it MUST NOT be interpreted as Actor identity or authorize tenant data access.

## 4. Expand/contract migration sequence

Migrations must be additive, separately numbered, reversible where safe, and executed only after backup/restore rehearsal. Do not combine schema expansion, data reassignment, and route cutover into one unreviewable operation.

### M0 — Inventory and preflight (read-only)

- Capture exact database engine/version, schema version, row counts, table sizes, constraints, indexes, and current idempotency receipt counts.
- Produce a signed/exported baseline snapshot and backup identifier.
- Detect duplicate or malformed identifiers, null/invalid timestamps, malformed source JSON, and orphaned idempotency receipts.
- Record whether any external writer bypasses the HTTP API.
- If any inventory is incomplete, stop; do not infer missing values.

### M1 — Additive schema expansion

Proposed canonical fields on `brain_entries`:

- `tenant_id`: nullable during transition; non-null for every newly admitted tenant-scoped write.
- `project_id`: nullable to support tenant-level scope; when present it must be proven to belong to `tenant_id`.
- `created_by_subject`: server-derived verified subject identifier, nullable only for legacy rows.
- `created_by_subject_type`: constrained enum-like value (`actor` or `workload`), nullable only for legacy rows.
- `ownership_state`: constrained values `unassigned`, `verified`, `quarantined`; legacy rows default to `quarantined`, not `verified`.

Constraints:
- `tenant_id IS NULL` is permitted only while a row is `unassigned/quarantined`; a `verified` row requires tenant_id and valid provenance.
- project_id without tenant_id is forbidden.
- A project reference must use a composite tenant/project foreign key once the authoritative tenant/project catalog exists.
- Do not create a fake tenant catalog or seed a default tenant to satisfy constraints.
- Add indexes for tenant/project plus created_at and tenant/project plus type/created_at; use concurrent index creation where supported and document transaction restrictions.
- Apply checks and NOT VALID / VALIDATE CONSTRAINT sequencing where supported to avoid an unbounded blocking table rewrite.

The exact DDL must be reviewed against the deployed PostgreSQL version and real schema before implementation.

### M2 — Quarantine and ownership reconciliation

- Mark every pre-existing unscoped row `quarantined` or retain it in a separately access-restricted legacy partition/table; no row becomes tenant-visible.
- Export a deterministic manifest of legacy row IDs and content digests for reconciliation.
- Ownership can be assigned only from an independently verifiable authoritative record linking the exact row to a tenant/project. Caller-controlled JSON metadata is insufficient.
- Every accepted mapping records evidence reference, verifier, timestamp, and migration batch ID.
- Ambiguous, conflicting, missing, or unverifiable rows remain quarantined.
- Backfill must be idempotent and batch-resumable; every batch records start/end IDs, counts, digest, and errors.
- No automatic destructive cleanup.

### M3 — Scoped idempotency

Replace the globally shared uniqueness domain for new writes with the composite key:
`(tenant_id, project_id, action, idempotency_key)`.

- **Preferred when the deployed PostgreSQL version is 15 or newer:** enforce `UNIQUE NULLS NOT DISTINCT (tenant_id, project_id, action, idempotency_key)`. This makes tenant-level rows with `project_id IS NULL` participate in uniqueness rather than treating each NULL as distinct.
- **Compatibility fallback for older PostgreSQL versions:** add a generated normalized project-scope key and enforce uniqueness over `(tenant_id, normalized_project_scope_key, action, idempotency_key)`. The normalized value must be collision-proof against valid project IDs by a database CHECK/domain constraint; do not use an unreserved magic tenant identifier.
- The deployed PostgreSQL major version and actual project_id type/domain are currently unknown. Select exactly one mechanism only after M0 captures that evidence; do not emit migration DDL before then. A plain UNIQUE constraint over nullable `project_id` is forbidden because ordinary PostgreSQL NULL semantics can permit duplicate tenant-level receipts.
- Request hash must cover canonical request body plus effective tenant/project scope and action.
- A receipt from another tenant/project must never be returned or conflict in a way that reveals its existence.
- Existing global receipts remain in a legacy namespace and are not silently reinterpreted as tenant-scoped receipts.
- Concurrent same-scope replay, conflicting body, ambiguous commit, restart durability, and cross-scope collision tests are mandatory.

### M4 — Resource-boundary cutover

- Enable scoped routes only after identity verification, membership resolution, policy evaluation, and DB transaction scoping are all active.
- For create, derive scope and creator from the authorization decision; reject conflicting caller-supplied scope.
- For recent/search, apply scope predicates in the same SQL statement that selects rows. Count queries and facets must use the identical scope predicate.
- For stats, scope every aggregate. Table-wide physical size is not a tenant metric and must be omitted or replaced by a separately measured tenant-safe metric.
- For delete, use `WHERE id = $id AND tenant_id = $tenant AND project_id IS NOT DISTINCT FROM $project` plus an ownership-aware policy decision; return indistinguishable not-found behavior for absent and out-of-scope IDs.
- Legacy `/memory/*` routes must return a stable unavailable/forbidden response without querying global data until they are migrated or explicitly disabled.
- Health remains public but must not expose counts, identities, tenant metadata, SQL errors, or secrets.

### M5 — Enforce and contract

- Once all callers are migrated and evidence is complete, enforce NOT NULL / foreign-key / ownership-state constraints for newly verified records.
- Remove old global access paths only after usage telemetry and caller inventory prove they are unused.
- Retain quarantined records until a separately approved retention/disposition decision.
- Rollback must not re-enable global reads or discard ownership/audit evidence. If application rollback is needed, keep the deny boundary active.

## 5. Transaction and row-level security requirements

Application SQL must always include explicit tenant/project predicates. PostgreSQL Row-Level Security may be added as defense in depth, not as a substitute for application checks.

If RLS is used:
- The application DB role must not own protected tables and must not have BYPASSRLS.
- Policies must be enabled and forced for the runtime role.
- Tenant/project context must be set with transaction-local settings after `BEGIN`, using a parameterized `set_config(..., true)` or equivalent.
- Every request must use one checked-out client and one transaction for context installation plus protected queries.
- Missing context must evaluate to false/deny.
- Rollback and connection-reuse tests must prove context does not bleed between tenants.
- Migration/maintenance roles must be separate, tightly controlled, and never used by the runtime application.

## 6. Mandatory adversarial and regression tests

Tests must assert both response and absence of unauthorized side effects:

1. Tenant A cannot list, search, count, read stats, or delete Tenant B rows by tampering with body, headers, query, path ID, MCP arguments, or source metadata.
2. A project-scoped Actor cannot access a sibling project unless explicit policy grants it.
3. Tenant-level scope cannot accidentally widen to all projects unless the action explicitly permits tenant-level aggregation.
4. Search results, counts, ordering, facets, timing/error behavior, and pagination metadata do not reveal another tenant's records.
5. A delete of another tenant's UUID is indistinguishable from a nonexistent UUID.
6. Caller-supplied `source.user_id`, `source.project`, `tenant_id`, and `project_id` cannot override verified context.
7. A service principal alone cannot impersonate an Actor; a workload without explicit scoped grant is denied.
8. Unknown membership, stale/revoked key, wrong audience, expired token, PDP outage, malformed claims, or missing tenant all deny with no database side effect.
9. Legacy `/memory/*` endpoints cannot bypass canonical scoped routes.
10. Same idempotency key across tenants/projects yields isolated receipts; same-scope same-body replay returns the original receipt; same-scope different-body replay conflicts.
11. Parallel requests on reused pool connections cannot leak tenant context.
12. Migration rerun, partial batch failure, restore, rollback, and quarantined-row invisibility are deterministic.

## 7. Rollback and release gates

No production rollout until all gates below have exact commit/database migration identifiers and inspectable evidence:

- **H3-A Schema:** migration applies on a production-like restored copy; constraints/indexes verified; no destructive drift.
- **H3-B Data:** every legacy row accounted for as verified-mapped or quarantined; counts and digests reconcile.
- **H3-C Identity:** verifier and membership authority fail closed under unavailable/unknown conditions.
- **H3-D SQL:** all canonical and legacy data routes have tenant/project-scoped SQL or are disabled.
- **H3-E Idempotency:** scoped uniqueness and replay tests pass under concurrency/restart.
- **H3-F Isolation:** RLS/transaction-pool tests pass if RLS is enabled; application SQL isolation tests always pass.
- **H3-G Adversarial:** negative tests prove no cross-tenant reads, aggregates, deletes, or side effects.
- **H3-H Rollback:** restore/rollback rehearsal proves no path returns global access.

Each test result must be tied to exact source SHA, migration checksum, database engine/version, and CI run. A green unit test alone does not establish deployed isolation.

## 8. Open decisions — deliberately unresolved

1. Authoritative tenant/project membership system.
2. Identity issuer, trust roots, service identity mechanism, and token exchange topology.
3. Whether project catalog is internal or externally authoritative.
4. RLS adoption and runtime DB role topology.
5. Ownership evidence source for legacy rows and retention policy for quarantined data.
6. Revocation freshness SLO and audit retention.
7. Whether legacy API is migrated or permanently retired.

No vendor, default tenant, role assignment, migration execution, Main/Production change, merge, or deployment is selected or authorized by this plan.

## 9. H3 disposition

**Current state:** H3 is specified as an ordered, fail-closed implementation plan. It is **not implemented**. Current Backend source still has global SQL paths and a shared Bearer secret. Tenant isolation, ownership reconciliation, identity federation, RLS, and runtime adversarial evidence remain **UNKNOWN / NOT IMPLEMENTED**.


## 10. Cross-repository reconciliation — reuse the existing Tenant Directory

**New source discovery (2026-12-18):** The 'Chat-gpt' repository already contains a Tenant Directory and authorization context implementation on 'main@c17d5385a62d2d1ea3be7ff7577b52be7ffafb8b'. Do not create a second membership/policy authority in the Backend.

Inspected source files:
- 'cloud-engineering-connector/identity/tenant-directory.js'
- 'cloud-engineering-connector/identity/tenant-context.js'
- 'cloud-engineering-connector/identity/tenant-directory-adapter.js'
- 'cloud-engineering-connector/test/tenant-authorization.test.js'
- 'cloud-engineering-connector/cloudflare-test/tenant-directory.test.js'

### 10.1 Existing contract that can be reused

The current implementation provides:
- Tenant membership keyed by tenant_id + principal_id, with membership ID, role, status, and monotonic version.
- Project policy keyed by tenant, project, principal, action, and resource digest.
- Policy decisions bound to principal, tenant, project, action, resource digest, membership ID/version, policy scope epoch, policy rule version, decision ID, and policy version.
- Default-deny behavior for missing membership/policy.
- Membership revocation and stale-membership rejection.
- Policy scope epochs and append-only Tenant Directory audit events.
- Tenant-bound adapters that reject a request whose tenant does not match the adapter's selected tenant.

The identity context module also exposes a trust-boundary pattern:
- resolvePrincipal accepts identity only through a trusted server-side authenticator adapter and returns an opaque principal.
- resolveTenantContext treats tenant selection only as a selector, then resolves actual membership from the authoritative membership store.
- authorizeProjectAction asks the policy authority for an exact project/action/resource decision and validates the returned decision bindings.

### 10.2 Critical integration gap — do not overstate reuse

This is **not yet proof of end-to-end Backend enforcement**:
- The inspected Tenant Directory is a Cloudflare Durable Object implementation in the 'Chat-gpt' repository; its live binding, deployment state, and Backend network access were not established by this source inspection.
- The Backend currently runs Express + PostgreSQL and has no demonstrated authenticated call path to these adapters.
- The Backend's current API_TOKEN middleware does not create the opaque principal required by resolvePrincipal.
- The Tenant Directory adapter is bound to a selected tenant. The Backend must derive the selector from a trusted verified request context and must not treat a caller-provided tenant header/body value as membership proof.
- Existing project policy decisions do not themselves add tenant/project predicates to Backend SQL. The Backend must still enforce the decision at every data access boundary.
- The source tests establish behavior of the isolated identity/Directory modules under their test harness; they do not prove deployed connectivity, Backend integration, or production authorization.

### 10.3 Revised H3 target topology

Use one authoritative membership/policy source:

1. **Identity adapter:** Backend verifies a signed Actor/Workload credential through a separately approved authenticator contract. The current shared API_TOKEN is not accepted as Actor identity.
2. **Principal construction:** Backend creates or obtains a trusted opaque principal using the established resolvePrincipal contract or a formally compatible server-side implementation. Never accept principal IDs directly from request payloads.
3. **Membership lookup:** Backend calls the existing Tenant Directory membership store through an authenticated, tenant-bound adapter. A missing/unavailable Directory is deny/indeterminate.
4. **Project authorization:** Backend requests the existing policy authority's decision for an exact action and resource descriptor. Validate every decision binding, including membership version and policy scope epoch.
5. **DB scope enforcement:** Backend opens a PostgreSQL transaction and applies tenant/project predicates in SQL. The authorization decision is necessary but not sufficient; the DB boundary independently constrains rows.
6. **Audit correlation:** Backend records decision ID, policy version, membership version, policy scope epoch, authenticated principal, resource/action, and result without logging credentials or sensitive content. Correlate with Tenant Directory audit events using stable request/trace identifiers.
7. **Revocation/race control:** Define and test how membership or policy revocation between policy evaluation and DB commit is handled. At minimum, the Backend must have a bounded decision freshness contract and a way to reject stale membership/policy versions before committing sensitive writes. If the Directory cannot provide an atomic cross-system transaction, document the residual race and use short-lived decisions plus revalidation; do not claim atomicity across Durable Object and PostgreSQL.

### 10.4 Route-to-policy action mapping to finalize

The following action names are proposals for an explicit cross-repository contract, not claims that these exact action strings are already provisioned:

| Backend route | Proposed policy action | Required SQL scope |
|---|---|---|
| POST /api/brain/entries | brain.entry.create | Insert verified tenant/project + principal |
| GET /api/brain/recent | brain.entry.list | tenant + project/tenant-level scope |
| GET /api/brain/search | brain.entry.search | Same scope on result and count SQL |
| GET /api/brain/stats | brain.entry.stats | Same scope on every aggregate |
| DELETE /api/brain/entries/:id | brain.entry.delete | ID + tenant + project in DELETE predicate |
| Legacy /memory/* | No allow until explicitly migrated | Disable or isolate; never global fallback |

Tenant-level operations require a separately defined policy action and explicit scope semantics. Do not silently interpret an omitted project as “all projects”.

### 10.5 Revised implementation order

- **H3.0 Contract compatibility:** map Backend identity claims to the existing principal contract; confirm the authenticator implementation and the Directory's live service binding without choosing an IdP.
- **H3.1 Directory adapter:** implement a Backend-side, authenticated adapter to the existing Directory; contract-test missing binding, timeout, malformed response, wrong tenant, stale membership, and policy epoch mismatch.
- **H3.2 SQL scope:** add additive PostgreSQL columns/constraints and tenant/project-scoped query helpers; no data backfill until ownership evidence exists.
- **H3.3 Route cutover:** migrate each canonical route to the exact action + verified decision + scoped SQL predicate; disable legacy global routes.
- **H3.4 Adversarial integration:** test cross-tenant and cross-project denial across the real Backend + Directory boundary, including revocation races and pooled PostgreSQL connections.
- **H3.5 Deployment evidence:** only after exact commit, Directory deployment/version, PostgreSQL migration checksum, and end-to-end evidence are tied together.

### 10.6 Revised disposition

The authoritative Tenant/Project membership and policy mechanism is **already represented in source code** in 'Chat-gpt'; it should be reused rather than duplicated. Backend integration, production availability of the Directory, verified Actor/Workload authentication, PostgreSQL tenant columns/predicates, revocation-race handling, and end-to-end isolation remain **NOT IMPLEMENTED / UNKNOWN** until directly verified.


## 11. Authentication provider audit — the OIDC path is not operational

A further source inspection of 'cloud-engineering-connector/identity/oauth-provider.js' shows that the repository contains an OAuth provider wrapper, but its default authorization handler explicitly returns HTTP 503 for '/authorize' with the message that interactive sign-in is not configured. Its own module documentation states that authorization remains unavailable until the upstream OIDC flow is implemented and verified.

This changes the H3 dependency status:

- The presence of 'resolvePrincipal' is a principal-construction contract; it is not itself a credential verifier.
- 'resolvePrincipal' delegates credential verification to an injected trusted server-side 'authenticator.authenticate' adapter. The inspected module does not supply that concrete verifier.
- The OAuth provider wrapper validates canonical HTTPS issuer/resource URLs and delegates to the Cloudflare provider, but its authorization handler is intentionally unavailable.
- Therefore, the current source does **not** establish a completed end-user OIDC login/token issuance path or a production-ready Backend Actor authenticator.
- Do not connect Backend to the OAuth wrapper and assume that it can verify incoming Actor tokens. First implement and test the upstream OIDC flow, issuer/JWKS trust configuration, signature and algorithm allowlist, issuer/audience/azp validation, expiry/not-before, nonce/state/PKCE as applicable, key rotation/revocation behavior, and token-to-principal mapping.
- Workload/Service Principal authentication remains a separate contract and must not be inferred from the human OAuth flow.

### H3.0 revised gate

H3.0 cannot pass until a concrete authenticator is identified and source-audited, the OAuth authorization handler is no longer the 503 placeholder (or a separately approved OIDC verifier is supplied), and adversarial tests prove invalid issuer, wrong audience, expired token, unknown KID, algorithm confusion, key rotation, replay/state mismatch, and missing configuration all fail closed.

**Disposition:** Tenant Directory membership/policy code exists; the upstream OIDC authorization flow and concrete Backend authenticator remain **NOT IMPLEMENTED / UNKNOWN**. The Backend's shared API_TOKEN remains possession-only and must not be promoted to Actor identity.

## 12. Cloud Connector ingress and tool authorization audit — shared bearer is the only active identity

**Source baseline:** `mohammadrezayaghoobi123-dev/Chat-gpt` `main` at the inspected file blobs below (source inspected 2026-12-18):
- `cloud-engineering-connector/worker.js` blob `8911b4fc7df279ecbea7689506e0f814b2414dff`
- `cloud-engineering-connector/wrangler.toml` blob `29017471a2589d8dfae43318df1dc39418c57d9a`
- `cloud-engineering-connector/identity/tenant-context.js` blob `e37f6db402505f028f367f15294b72d4ccc876f9`
- `cloud-engineering-connector/identity/tenant-directory-adapter.js` blob `a0efff296235b6b52ab6fcd568f1f0858744b84b`

### 12.1 Observed ingress authentication

The active `worker.js` request path does not invoke an OIDC/JWKS verifier. It reads `MCP_AUTH_TOKEN`, compares the incoming Authorization value to the single configured string using a constant-time comparison helper, and for every valid credential constructs the same fixed principal:

- principal ID: `service:shared-mcp-bearer`
- principal type: `service`

This is possession authentication for one shared service credential. It does not identify a human Actor, a distinct workload, a calling installation, or a delegated Actor. Different holders of the same bearer token collapse to the same principal identity.

If `MCP_AUTH_TOKEN` is absent, the worker fails closed unless `PUBLIC_READ_ONLY=true`; in that explicitly configured mode, only the four read-only tools in `PUBLIC_READ_ONLY_TOOLS` are exposed to unauthenticated callers. This public mode is a deliberate read-only surface, not an authenticated identity path.

The Wrangler configuration declares the `TENANT_DIRECTORY` Durable Object binding in the default and Staging environments. This establishes a configured binding declaration in source, not a live deployment or successful network/runtime integration.

### 12.2 Authorization is currently asymmetric across tools

Observed tool paths:

| Tool | Tenant/Project policy check in Worker | Current source-level conclusion |
|---|---|---|
| `project_inspect` | No | Repository metadata read is not tenant/project authorized by the Directory |
| `read_project_file` | No | File read is not tenant/project authorized by the Directory |
| `engineering_standards` | No | Static response; no resource authorization |
| `architecture_review` | No | Static review response; no resource authorization |
| `create_change_pr` | Yes | Resolves membership and checks `project.create_pr` against Tenant Directory before first GitHub API call |

The `create_change_pr` path has a useful fail-closed ordering: it constructs file digests, resolves tenant membership, and obtains a project/action/resource-bound decision before its first GitHub API request. It also writes only a new `assistant/*` branch and opens a Draft PR; it does not merge or deploy.

However, that policy decision is evaluated for the fixed shared service principal, not for a verified human Actor plus acting service. The PR body explicitly records that the requesting principal is a shared bearer and not a human identity. The current code therefore implements a service-only authorization gate for this one write tool; it does not implement the agreed hybrid Actor + Service Principal delegation model.

### 12.3 Security consequences and required correction

1. **No Actor attribution:** requests from different users/agents holding the same shared token are indistinguishable to the authorization layer and audit trail.
2. **No delegation proof:** there is no signed, audience-bound assertion linking an authenticated Actor to the service principal and requested action.
3. **Uneven authorization:** repository read tools bypass Tenant Directory membership and project policy checks, even when the caller is authenticated with the shared bearer.
4. **Do not solve by trusting caller fields:** adding `actor_id`, `tenant_id`, or `project_id` to MCP arguments would not create trusted identity and would be unsafe.
5. **Do not silently remove current service controls:** the shared bearer can remain a separately bounded Service Plane credential during migration, but it must not be relabeled as Actor identity or gain broader privileges.
6. **Resource-boundary requirement:** every tool that reads or mutates tenant-owned resources must receive a verified authorization context and check the exact action/resource before accessing GitHub or another resource. Pure static tools may remain explicitly classified as non-resource operations.

### 12.4 Atomic remediation sequence

- **C0 — Identity contract:** preserve the existing shared bearer as Service Principal authentication only; define an independent Actor token verifier and a signed delegation/token-exchange contract. No provider is selected here.
- **C1 — Typed request context:** construct immutable `ActorContext`, `ServiceContext`, and `DelegationContext` from trusted verification only. Reject caller-supplied identity claims.
- **C2 — Policy coverage inventory:** classify every MCP tool as public-static, service-only, Actor+Service delegated, or deny-by-default. Require an explicit action/resource mapping for each resource-bearing tool.
- **C3 — Enforcement wrapper:** add one centralized authorization boundary around tool execution. It must validate issuer, signature/algorithm, audience, expiry, actor subject, service identity, delegation scope, tenant/project membership, exact action, resource digest, decision ID, policy version, and revocation/freshness constraints. A missing or unavailable dependency denies.
- **C4 — Read-tool cutover:** apply the same authorization boundary to `project_inspect` and `read_project_file` wherever the repository/resource is tenant-owned. If those tools are intentionally global, document the classification and enforce an explicit allowlist rather than relying on absence of checks.
- **C5 — Write-tool migration:** preserve the current pre-GitHub policy-before-side-effect ordering for `create_change_pr`, but require Actor + Service delegation in addition to the service's own least-privilege permission. Do not let the Actor token substitute for GitHub's service credential.
- **C6 — Adversarial proof:** test two distinct Actors using the same Service Principal; Actor A cannot inherit Actor B membership; token audience/issuer/expiry/signature failures deny; altered delegation scope denies; service without Actor delegation cannot perform Actor-only actions; every resource-bearing tool denies on Directory outage; public read-only mode exposes only the documented static/read-only subset; no GitHub side effect occurs before authorization.
- **C7 — Evidence:** bind all test results to exact Worker SHA, test harness version, Directory deployment/version, and exact policy configuration. A Wrangler binding declaration or unit test is not live integration evidence.

### 12.5 Revised disposition

The Worker has a working **shared Service Bearer** ingress path and a Directory-backed project authorization check for `create_change_pr`. It does **not** yet have an operational Actor/OIDC verifier, Actor-to-Service delegation, or consistent Tenant/Project authorization coverage for resource-bearing read tools. Hybrid identity is therefore **PARTIALLY REPRESENTED IN DESIGN / NOT IMPLEMENTED AT INGRESS**. No live deployment, production identity, or end-to-end authorization claim is made by this source audit.

## 13. Public read-only tool boundary — repository resources are not static guidance

**Source baseline:** `cloud-engineering-connector/worker.js` at main blob `8911b4fc7df279ecbea7689506e0f814b2414dff`; `cloud-engineering-connector/test/worker.test.js` at main blob `0103aec66278ff707df242603e1b9ec990a26e9f`.

The inspected public-mode allowlist previously included `project_inspect` and `read_project_file`. Both perform outbound GitHub API requests and return repository metadata or file contents. Therefore “read-only” was incorrectly used as a sufficient public-exposure classification. The existing test suite explicitly asserted that anonymous repository inspection succeeded without a GitHub token.

**Containment submitted separately:** Draft PR [#738](https://github.com/mohammadrezayaghoobi123-dev/Chat-gpt/pull/738), branch `fix/public-read-only-static-tool-boundary-20261218`, restricts unauthenticated public mode to static `engineering_standards` and `architecture_review` responses. Anonymous calls to `project_inspect` and `read_project_file` are rejected before any GitHub request, including when a GitHub token is configured in the Worker environment. The README and negative tests were updated. The PR is not merged or deployed; CI is pending.

**Residual risk is explicit:** authenticated repository reads still rely on the shared Service Bearer and do not yet invoke Tenant Directory policy for the requested repository/resource. PR #738 is anonymous-access containment only, not Actor identity, delegation, or tenant isolation. Before those reads can be treated as tenant-safe, they must either (a) require verified Actor + Service delegation and an exact Tenant Directory action/resource decision before GitHub access, or (b) remain disabled. Caller-supplied tenant/project strings are not authorization evidence.

**Required negative tests:** anonymous list omits both repository tools; anonymous calls to each tool produce zero outbound GitHub requests; an invalid bearer does not fall back to public access; authenticated requests without valid tenant/project policy cannot read a resource; Directory outage denies before GitHub access; no file metadata/content leaks in error responses.

## 14. Connector repository-read policy enforcement implementation record (2026-12-18)

Draft implementation is tracked in [PR #741](https://github.com/mohammadrezayaghoobi123-dev/Chat-gpt/pull/741), based on the composed CI baseline that includes PR #738's anonymous-read containment and the semver 7.8.6 dependency fix from PR #739.

Source changes in PR #741:
- `project_inspect` and `read_project_file` now require explicit `tenant_id` and `project_id`.
- Both resolve the active membership through the existing tenant-bound Tenant Directory adapter and call the shared project authorization boundary before the first GitHub API request.
- Both use action `project.read`; the resource descriptor binds repository and operation, and file reads additionally bind path and ref.
- The same shared `authorizeTenantProjectAction` helper is used by `create_change_pr` (`project.create_pr`) and repository reads, preventing divergent membership/policy handling.
- Successful responses include the policy decision ID, policy version, scope epoch, and resource digest.
- Negative tests assert a denied project policy prevents outbound GitHub requests. A malformed default-branch response is rejected before a follow-up GitHub request.

Identity boundary remains unchanged: the active Worker authenticator still maps the shared bearer to `service:shared-mcp-bearer`. This is service-principal authorization only; it is not OIDC Actor authentication, delegated Actor identity, or per-user authorization. The PR is Draft and not deployed. At the time this note was added, exact-head CI and full-history secret scan were still running; no pass is claimed here.


## 15. Exact-head PR #741 verification and full-history secret-scan disposition (2026-12-18)

**Implementation head:** `a4343f3551dd52f203de398feca0c9d6267af6f7` on `fix/tenant-policy-gated-repository-reads-clean-20261218`; base is the isolated composition branch `ci-base/public-boundary-plus-semver-20261218`, not Production.

**Verified on the exact PR head:**
- npm audit: passed.
- Test suite: 223 passed, 0 failed.
- JavaScript syntax and Wrangler configuration checks: passed.
- SonarCloud Code Analysis: passed.
- Gitar: passed.
- Gitleaks PR-diff scan: passed.
- Post-deploy staging smoke: skipped; no deployment evidence exists.

**Full-history scan: FAILED — do not represent the security gate as green.** Run `50319745504`, job `155219148626`, completed with failure. The merge-resolution scan completed and reported 238 covered merges, 237 eligible merge resolutions, zero unsupported and zero unscanned. The reachable-history baseline scan then scanned 10,146 commits and reported 16 `generic-api-key` findings across historical commits. The workflow stopped because the baseline was not clean.

Initial source-level triage establishes that several findings are likely non-secret test/documentation material (for example, a SHA-256 checksum constant, synthetic scheduler idempotency identifiers, test-only scheduler intake values, and Git object identifiers). This is **not yet a complete adjudication**: every finding still requires exact commit/path/line/column verification and classification. No finding is suppressed or allowlisted by this record. In particular, the signer-assertion finding and all findings whose historical source could not be independently retrieved remain **UNRESOLVED**.

**Required next security step:** produce a reviewed finding manifest containing exact immutable coordinates, source excerpts, classification rationale, and (where relevant) proof that a value is non-operational test data. If any value is or may have been a real credential, treat it as exposed and rotate/revoke it; do not rely on history rewriting as containment. Only after review may narrowly scoped, commit-bound exceptions be considered, with regression tests proving they cannot cover other commits, files, rules, or coordinates.

**Disposition:** PR #741 remains Draft/unmerged and undeployed. Its functional tests and PR-diff scan passed, but the full-history secret-scan gate failed. Tenant Directory checks for the Worker read tools are source/test verified only; live Directory binding, Actor/OIDC authentication, delegation, Backend PostgreSQL tenant predicates, and end-to-end production evidence remain unproven.


## 16. Gitleaks historical finding-by-finding preliminary adjudication (2026-12-18)

**Evidence source:** completed Gitleaks job `155219148626` in run `50319745504`. The job log reports 16 findings under rule `generic-api-key`. The following table records immutable commit/path/line coordinates and the preliminary source-level disposition. This is a triage record, not a scanner suppression.

| # | Commit | File:line:columns | Source-level assessment | Disposition |
|---:|---|---|---|---|
| 1 | `8d00c96d0817be5aa6437be9cf10cc05c7314575` | `security/tests/test_full_history_scan_orchestration.py:315:20-121` | SHA-256 digest constant for the generic-api-key regex used by a test assertion; not a credential. | Likely false positive; retain scan evidence. |
| 2 | `a0eacc025682d4f5dc174a8f1344e3bb67974d23` | `security/tests/test_full_history_scan_orchestration.py:315:22-123` | Same regex-digest assertion in an earlier historical revision. | Likely false positive; retain scan evidence. |
| 3 | `fb79e2eb4ca471356b41a4e605149bc906b7d47f` | `security/tests/test_full_history_scan_orchestration.py:315:22-123` | Same regex-digest assertion in another historical revision. | Likely false positive; retain scan evidence. |
| 4 | `6cb32e784ead2c2e7604093a8490e4d2cede46c0` | `security/validate_gitleaks_allowlists.py:458:2-103` | SHA-256 fingerprint of the Gitleaks generic-api-key rule regex, adjacent to its source-commit metadata. | Likely false positive; not an operational key. |
| 5 | `49fac6b519fcc69f4825d6a4c7cc2b8b6c3c0771` | `cloud-engineering-connector/platform-admission-scheduler/cloudflare-test/intent-queue.test.js:546:8-49` | Synthetic scheduler crash-loop idempotency identifier in a Cloudflare test. | Likely false positive; test identifier. |
| 6 | `49fac6b519fcc69f4825d6a4c7cc2b8b6c3c0771` | `cloud-engineering-connector/platform-admission-scheduler/cloudflare-test/intent-queue.test.js:567:7-49` | Same synthetic idempotency identifier asserted in the test result. | Likely false positive; test identifier. |
| 7 | `3c54bb9e2c7e211c70dfaa1597ad7372e73186c1` | `security/tests/test_gitleaks_allowlist_behavior.sh:11:1-25` | Deliberately synthetic SECRET assignment used by the Gitleaks allowlist behavior test. | Test-only fixture; verify no reuse outside test. |
| 8 | `61b8d4cbab25414695f51fc1569b9e7f2155f003` | `security/tests/test_gitleaks_allowlist_behavior.sh:11:2-42` | Longer deliberately synthetic SECRET assignment in a historical version of the same scanner test. | Test-only fixture; verify no reuse outside test. |
| 9 | `95910c4e8fce4906359eda2593573464c79f88ea` | `cloud-engineering-connector/identity/tenant-directory-signer-assertion.js:222:39-68` | Match is the source expression selecting `CLAIM_KEYS_V1` or `CLAIM_KEYS_V2`; no credential value is present on the matched line. | Likely false positive from claim/key terminology; retain source excerpt. |
| 10 | `3694e1ada1f02acead5eba2e3343153489c00f60` | `docs/project-state/LIVE_REVALIDATION_2026-12-07.md:112:12-75` | Backend auth middleware Git blob SHA recorded as an immutable source reference. | Likely false positive; Git object identifier. |
| 11 | `b571508615f5527871083100ec08c68d764e88fe` | `security/tests/test_gitleaks_allowlist_integrity.py:259:90-145` | Test metadata describes a synthetic scheduler idempotency identifier and records its source coordinates. | Likely false positive; test metadata. |
| 12 | `b571508615f5527871083100ec08c68d764e88fe` | `security/tests/test_gitleaks_allowlist_integrity.py:260:97-152` | Test metadata describes a second synthetic scheduler idempotency identifier. | Likely false positive; test metadata. |
| 13 | `b571508615f5527871083100ec08c68d764e88fe` | `security/tests/test_gitleaks_allowlist_integrity.py:261:105-160` | Test metadata describes a third synthetic scheduler idempotency identifier. | Likely false positive; test metadata. |
| 14 | `da274eb8ed472c543465205384df0572f37f6c0f` | `cloud-engineering-connector/test/platform-admission-scheduler.test.js:118:10-47` | Synthetic scheduler idempotency key in a unit-test fixture. | Likely false positive; test identifier. |
| 15 | `da274eb8ed472c543465205384df0572f37f6c0f` | `cloud-engineering-connector/test/platform-admission-scheduler.test.js:160:10-53` | Synthetic scheduler-fetch idempotency key in a unit test. | Likely false positive; test identifier. |
| 16 | `da274eb8ed472c543465205384df0572f37f6c0f` | `cloud-engineering-connector/test/platform-admission-scheduler.test.js:181:10-54` | Synthetic forged-intake idempotency key in a negative unit test. | Likely false positive; test identifier. |

**Preliminary classification summary:** 14 findings are source-identifiable as regex/hash metadata, synthetic identifiers, test metadata, or Git object IDs; 2 findings are deliberately synthetic test-only `SECRET` fixtures. None of the 16 matched source spans currently demonstrates a live credential. This does **not** prove that the values were never reused elsewhere, nor does it replace credential inventory/rotation checks. The full-history scanner still reports failure until its baseline is adjudicated through the approved repository policy.

**Important distinction:** the signer-assertion finding is no longer source-unresolved: its exact matched text is a conditional expression selecting the allowed claim-key list, not a signed token, private key, or secret. The implementation still needs independent cryptographic review; this Gitleaks false-positive assessment does not certify the signer implementation.

**No suppressions added:** no allowlist, baseline file, ignore rule, or scanner configuration was changed by this triage. The scan remains FAILED in run `50319745504`. A separate credential-reuse check and security-owner disposition are still required before treating the finding set as fully closed.


## 17. Re-run of full-history secret scan on the H3 evidence commit (2026-12-18)

**Exact source commit scanned:** `467e883d662ca8cb04719d1e24ada1eb4798d590`.  
**Workflow:** Full History Secret Scan, run `50325541752`, job `155239326575`.  
**Final result:** **FAILED** at the full-history baseline gate; this is not a clean scan.

### 17.1 Coverage and test evidence

- The PR-diff scan completed successfully.
- Merge-resolution scanner tests completed successfully, including conservative handling of an octopus merge and fail-closed handling of replace refs.
- Git object inventory: SHA-1 object format; 10,501 reachable commits; 238 merge commits; 237 eligible merge resolutions.
- Merge-resolution scan: `complete`; 238 covered, 237 eligible, 0 unsupported, 0 unscanned.
- Repository observation and full-history orchestration unit tests completed successfully.
- The full-history Gitleaks run scanned 10,153 commits (~33.99 MB) and returned 16 `generic-api-key` findings. The workflow correctly stopped because the baseline was not clean.

### 17.2 Finding reconciliation

The 16 findings have the same immutable commit/path/line/column coordinates recorded in §16. The workflow emitted 16 identities, with zero malformed or truncated findings. No additional finding identity appeared in this run.

The two test-only synthetic `SECRET` fixtures remain subject to a repository-wide reuse check. The other 14 source classifications remain preliminary. A source-level false-positive classification is not equivalent to proof that a value was never copied into another file, branch, release artifact, or external system.

### 17.3 Security disposition

- Merge-resolution coverage is now **COMPLETE** for the captured repository snapshot.
- Full-history secret baseline is **FAILED / NOT CLEAN**.
- The 16 findings are **TRIAGED PRELIMINARILY**, not formally closed.
- No allowlist, suppression, ignore rule, or baseline exception was added.
- Do not rewrite history as a substitute for credential containment. If repository-wide reuse checks identify a live or potentially live credential, revoke/rotate it first and preserve evidence.
- Do not claim the H3 identity design or signer cryptography is independently security-certified by this scanner run.

**Next atomic gate:** perform repository-wide exact-value reuse checks for the two synthetic fixtures and any finding whose provenance is not conclusive; classify each finding as confirmed non-secret, confirmed exposed credential, or unresolved. Only confirmed credentials trigger revocation/rotation. Any later exception must be narrowly commit/path/rule/coordinate-bound and separately justified; no blanket baseline acceptance is permitted.


## 18. Follow-up scan on documentation commit aefe95e (2026-12-18)

**Exact commit:** `aefe95e9da1a6e9d91dd9260ce308ede6ea52285`.  
**Workflow run:** `50344902249`; Gitleaks job `155306813196`.  
**Final job result:** **FAILED**, specifically at the full-history baseline gate.

### 18.1 Exact checks

- SonarCloud Code Analysis: SUCCESS.
- Gitar: SUCCESS.
- Gitleaks PR diff and all fetched refs: FAILED.
- All preceding unit/integration test groups in this job passed, including merge-diff behavior, fail-closed merge inventory, Git object observation, exact merge allowlist binding, merge-resolution scanner integration, and full-history orchestration.
- Git object audit: SHA-1; 10,503 reachable commits; 238 merges; 237 eligible merge resolutions.
- Merge-resolution scanner: complete; 238 covered; 237 eligible; 0 unsupported; 0 unscanned.
- Gitleaks full-history scan: 10,155 commits; approximately 33.99 MB; 16 findings; 16 identities emitted; 0 malformed; 0 truncated.
- The 16 finding coordinates are unchanged from §16. The workflow exited with code 2 because the baseline is required to be clean.

### 18.2 Interpretation

The new run confirms that the scanner's merge-coverage and fail-closed test machinery pass on this commit, while the repository's historical secret baseline remains unresolved. It does not establish that the 16 values are all harmless, and it does not establish a newly introduced leak in this documentation-only commit.

No allowlist, suppression, ignore rule, or baseline exception was added. The PR remains Draft and unmerged. This scan does not authorize merge, deployment, or a production migration.

## 19. OIDC optional-email implementation and exact-head verification (2026-12-18)

**Implementation commit:** `54ed0f8d54cc1a7dbc2533ca5247babbe80b1966`.  
**Current PR head:** `2e3bf5e29604e11cf0edcf5d9352dc31ec3130f2` (includes the implementation, tests, and semver dependency repair).

### 19.1 Identity behavior repaired

- OIDC principal identity is derived from verified `issuer + subject`; email is optional profile metadata and is not an authentication or authorization gate.
- Any OIDC marker (`issuer`, `subject`, `email`, or `emailVerified`) enters the OIDC validation branch. Partial OIDC claims cannot fall through to the Service Principal branch.
- A non-empty subject and canonical HTTPS issuer remain mandatory.
- Tests cover absent email, unverified email, stable identity across email changes, distinct subjects, and rejection of partial OIDC claims.

### 19.2 Exact-head CI evidence

Workflow run `50367374295` on exact head `2e3bf5e29604e11cf0edcf5d9352dc31ec3130f2`: **SUCCESS**.
- `npm audit --audit-level=moderate`: SUCCESS after pinning semver 7.8.6 (commit `2e3bf5e29604e11cf0edcf5d9352dc31ec3130f2`).
- Node test runner: 222 passed, 0 failed.
- Vitest: 26 files passed; 191 tests passed.
- JavaScript syntax and Wrangler configuration checks: SUCCESS.
- OIDC optional-email, unverified-email, and partial-claims tests passed (test IDs 64–66).
- Post-deploy staging smoke: SKIPPED; no deployment occurred.

### 19.3 Remaining independent security gate

Full-history scan run `50367374246`: **FAILED** at the historical baseline gate.
- 10,507 reachable commits; 238 merges; 237 eligible merge resolutions.
- Merge-resolution coverage completed: 238 covered, 0 unsupported, 0 unscanned.
- Gitleaks scanned 10,159 commits and emitted the same 16 historical `generic-api-key` findings; 0 malformed and 0 truncated identities.
- PR diff scan and all preceding scanner/coverage/orchestration test groups passed.
- No allowlist, suppression, ignore rule, or baseline exception was added.

### 19.4 Security boundary / interpretation

This implementation changes how an already trusted authenticator's OIDC claims are mapped to a stable Actor ID. It does **not** implement or prove JWT/JWKS verification, upstream interactive OIDC login, token exchange, Actor delegation, live Tenant Directory connectivity, or Backend PostgreSQL tenant isolation. Those remain separate gates. PR #736 remains Draft/open/unmerged; no Main/Production write, migration, or deployment occurred.

## 20. Active ingress identity-path audit (2026-12-18)

**Audited branch:** `spec/hybrid-identity-contract-v1-20261218`.  
**Relevant source blobs:**
- `cloud-engineering-connector/index.js`: `4685b218fad92f8fe5b913c7e710a1067458d3b5`
- `cloud-engineering-connector/worker.js`: `8911b4fc7df279ecbea7689506e0f814b2414dff`
- `cloud-engineering-connector/identity/oauth-provider.js`: `a05ae52df029e3d4e6644a4c21e1470086248ec7`
- `cloud-engineering-connector/test/oauth-provider.test.js`: `f13e5f0da3fe748633762825d788a365a27b7528`

### 20.1 Observed active path

1. `index.js` imports and exports `worker.js` as the default Worker entrypoint.
2. `worker.js` directly authenticates inbound MCP requests using `MCP_AUTH_TOKEN` and a constant-time Bearer comparison.
3. Every valid shared bearer is mapped to the fixed principal `service:shared-mcp-bearer`, type `service`.
4. The Worker does not invoke `createOAuthProvider`, does not validate OIDC JWT/JWKS, and does not receive a verified Actor subject on this path.
5. `oauth-provider.js` constructs an OAuthProvider separately; its default `/authorize` handler returns HTTP 503 with an explicit unavailable message.
6. `oauth-provider.test.js` tests metadata and bearer rejection behavior, but these tests do not establish that the provider is mounted in the active Worker entrypoint or that an upstream identity flow exists.

### 20.2 Root cause and impact

The prior optional-email repair correctly fixes principal normalization for an already trusted authenticator. It cannot create Actor authentication because the active ingress supplies only the shared service bearer identity. The standalone OAuth provider is not connected to the active request path, and interactive authorization is intentionally unavailable.

Consequently, current live-path identity is **Service-only**. It cannot establish the initiating human Actor, and any Tenant Directory decision on this path is a decision about the shared service principal, not the user who initiated the operation.

### 20.3 Required design gate before implementation

Do not simply route all traffic to the standalone OAuthProvider or accept arbitrary JWTs. A focused design must choose and specify one vendor-neutral active-ingress pattern:
- **A — Resource-server validation of an externally issued OIDC access token:** Worker validates configured issuer, JWKS signature, explicit algorithm allowlist, audience, expiry/not-before, token type, scope, and replay/revocation requirements; Actor subject and issuer are passed only from verified claims. This requires an external IdP/client registration and issuer configuration.
- **B — Complete the connector as an OAuth authorization server / broker:** implement the missing authorization handler, trusted upstream OIDC login, state/nonce/PKCE, code exchange, client registration, session and consent controls, token issuance, rotation/revocation, and resource-server validation. This is materially larger and requires selecting an upstream identity authority.
- **C — Hybrid staged boundary:** keep the existing shared bearer exclusively as Service Plane authentication; add a separate optional Actor token path that is accepted only after a fully configured verifier is present. Until then, Actor-required operations remain unavailable/fail-closed. This preserves existing service integration while preventing shared bearer from being interpreted as Actor identity.

### 20.4 Recommendation and non-goals

Recommend **C**, with the first implementation slice limited to a vendor-neutral, injected Actor access-token verifier contract plus a strict Worker ingress split. Do not implement a home-grown authorization server. At the time of this source audit, no IdP decision had yet been recorded; the user subsequently approved Cloudflare Access for SaaS OIDC with Email One-time PIN for v1 (see §22 and PR #737). Service-only compatibility must not authorize Actor-scoped actions. No live issuer, client, key, secret, or production binding is assumed to exist.

Acceptance tests must prove: valid Actor token accepted only for the configured issuer/audience; wrong issuer/audience, unsupported algorithm, bad signature, unknown KID, expired/not-yet-valid token, malformed claims, replayed token where required, and missing verifier/config all fail closed; shared bearer remains Service identity only; a service token cannot create or override Actor claims; and no outbound GitHub/Backend side effect occurs before the relevant authorization decision.

**Status:** source audit complete; implementation not started; user approval of this active-ingress design is required. No runtime identity capability is claimed.


## 21. Canonical Brain Backend v1.2 candidate — service identity boundary (2026-12-18)

The project-selected canonical Backend is now the separate repository Activi-AI/The-Brain. Its current candidate implementation is not the historical PostgreSQL runtime inside Master_Brain/infra.

### 21.1 Exact candidate evidence

- Backend PR #2 code-bearing head: 6b565a24b3c6a4492b1bc7010b78b18c64d51171.
- Backend latest documentation-only head: 21f3797dcd5f780c85cbcdd96fac5d67ac5f5828; the README now documents the Hub credential mapping.
- Hub PR #81 code/test head: b030b5d70e6d849719c6ff49d752f20d9299a494.
- Hub latest documentation-only head: 50f45b34cc60f0b68a14bb3400035d34a85834ae.
- Backend code-bearing CI run 50371110073: SUCCESS on Node 22/24, 33 tests and dependency audit.
- Hub exact-head CI run 50372653918: SUCCESS on Node 22.14/24/26, typecheck, unit tests, native SQLite smoke, build and audit.
- Exact-pair integration run 50372654020: SUCCESS; Hub workflow pinned and verified Backend code-bearing SHA 6b565a24b3c6a4492b1bc7010b78b18c64d51171.

### 21.2 Current service identity semantics

- Backend receives the shared credential as API_TOKEN; Hub receives the same secret value as BRAIN_API_KEY. Hub BRAIN_API_URL points to the Backend base URL.
- The credential authenticates one configured Hub workload/service principal per Backend process. The principal has server-configured organization, user and project IDs.
- Backend ignores caller-supplied identity headers and validates the configured principal against persisted organization/user/project relationships.
- BrainEntry reads, writes and deletes are scoped to that fixed principal's organization/project. Project enumeration is restricted to the configured service project; project creation remains admin-only.
- BrainEntry source.user_id remains provenance metadata only. It is not authenticated Actor identity and cannot select Tenant/Project scope.
- The fixed service principal is a containment boundary for one configured service scope. It does not provide dynamic tenant switching, human Actor identity, delegated user context, or TenantDirectory membership checks.

### 21.3 Impact on H3

The previous historical finding no tenant boundary in the legacy memory schema is partially mitigated for the exact candidate service scope: the new additive schema and scoped queries prevent arbitrary cross-tenant/project access under the configured principal, and the Backend suite includes cross-scope denial tests.

Correct classification:
- Fixed service-principal tenant/project scope: VERIFIED in the candidate implementation.
- Dynamic per-Actor or per-Workload multi-tenant authorization: NOT ESTABLISHED.
- TenantDirectory as an authoritative membership/policy check on Brain API operations: NOT IMPLEMENTED.
- Live connectivity, deployed credentials and runtime policy: UNKNOWN.

### 21.4 Required next identity integration — approved Access OIDC upstream, provider-neutral internal contract

Do not convert the shared Bearer secret or source.user_id into Actor identity. The next identity phase must preserve separate principals:

1. Service identity authenticates the Hub workload to the Backend.
2. Actor identity is independently verified by a trusted issuer; the initiating Actor is preserved through short-lived, audience-bound delegation.
3. TenantDirectory remains the membership/project/action policy authority; Brain operations require explicit actions such as brain.entry.create, brain.entry.read and brain.entry.delete.
4. Backend authorization derives scope only from verified, signed context and authoritative membership/policy evidence. Caller-supplied headers/body fields are not authoritative.
5. Missing issuer, audience, signature, delegation, membership, policy, revocation or replay evidence fails closed before any persistence side effect.
6. Adversarial tests cover cross-Actor, cross-Tenant, cross-Project, expired/revoked delegation, replay and partial dependency failure.

PR #737 contains a separate Draft Cloudflare Access OIDC verifier candidate, but its source is not evidence that the verifier is wired into the active Worker or that live Access configuration exists. The user approved Cloudflare Access for SaaS OIDC with One-time PIN (email OTP) as the sole v1 login method on 2026-12-18. PR #737 records that decision and implements the isolated ID-token verifier candidate. This approval selects the upstream identity provider and login method; it does not establish live Access configuration, callback wiring, deployed secrets, or production operation.

### 21.5 Non-actions

No production credential, Backend database, TenantDirectory binding, OIDC issuer, Worker deployment, Main/default branch or Production resource was changed. Backend PR #2 and Hub PR #81 remain Draft/unmerged. This section records candidate source and CI evidence only; it does not assert end-to-end Actor authentication or production tenant isolation.

## 22. OIDC verifier hardening — exact red/green evidence (2026-12-18)

**PR:** #737 — `feature/access-saas-oidc-contract-20261218`  
**Current verifier commit:** `d2dd1b800c47b95f5706240790f9ac7691db44fe`  
**Verifier source blob:** `c50001680a400f0436e97e81f5b4dfd1249787fe`  
**Regression test blob:** `bcd3d86a8ba8f86667f650ebd84ee0d60b9d9d7c`

### 22.1 Defects reproduced before implementation
Test-only commit `0014ace2ef311f43b747cc77409539b99c5092c8`, CI run `50374843909`:
- Multiple audiences were accepted without an `azp` claim binding the token to the configured client. The test failed with `Missing expected rejection`.
- JWKS size enforcement happened after `response.arrayBuffer()` had already buffered the response. The test confirmed the stream reader was not cancelled after exceeding the cap.

### 22.2 Atomic correction
Commit `d2dd1b800c47b95f5706240790f9ac7691db44fe`:
- Audience claim must be either the exact configured string or a non-empty array of valid strings containing the configured audience.
- When the audience array has more than one entry, `azp` MUST equal the configured audience. Any supplied `azp` must match even for a single audience.
- JWKS response is consumed incrementally through a stream reader. Cumulative bytes are capped at 64 KiB; crossing the cap cancels the reader and rejects before complete buffering.
- Added three regression tests: missing `azp` on multi-audience rejection, valid matching `azp`, and oversized JWKS stream cancellation.

### 22.3 Exact verification
- Red run `50374843909`: expected failure, 2 newly added security tests failed for the reproduced defects; other tests passed.
- Green run `50374946192`: SUCCESS; Node suite 235 passed / 0 failed; Workers/Vitest suite passed; JavaScript syntax and Wrangler configuration checks passed; npm audit passed.
- Post-deploy staging smoke was skipped. This is not live OIDC or deployed runtime evidence.
- Full-history Gitleaks run `50374946608`: FAILED at the historical baseline gate. PR-diff scan passed; all scanner/merge-coverage tests passed; merge-resolution coverage completed (238 covered, 237 eligible, 0 unsupported, 0 unscanned); the full-history pass scanned 10,177 commits and emitted the same 16 historical `generic-api-key` finding identities (0 malformed, 0 truncated). No allowlist/suppression was added. This is a repository-history blocker, not a PR-diff finding.

### 22.4 Remaining implementation gap
This commit hardens the standalone token verifier only. The active Worker ingress still authenticates the shared bearer as `service:shared-mcp-bearer` and does not call `verifyAccessIdToken`. The upstream authorization-code callback, state/nonce/PKCE transaction lifecycle, token exchange, OAuth provider application handler, Access app configuration, and live OAuth KV binding remain unimplemented or unverified. Actor-scoped operations must remain fail-closed until these are integrated and tested.

**Status:** verifier hardening verified at exact PR head; active Actor login path remains NOT IMPLEMENTED; live identity configuration UNKNOWN. No merge, deployment, secret mutation, Main or Production change occurred.
