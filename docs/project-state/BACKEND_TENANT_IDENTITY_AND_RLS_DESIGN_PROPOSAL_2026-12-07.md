# Backend Tenant Identity and RLS Design Proposal

- Document ID: MB-DESIGN-TENANT-001
- Version: 0.1.0-proposal
- Date: 2026-12-07
- Status: PROPOSAL ONLY — no implementation or owner decision
- Related decision: MB-DEC-009 is unrelated; tenant authority remains undecided
- Scope: Backend BrainEntry API and MCP Hub access boundary
- Production authorization: NONE

## 1. Purpose and non-goals

This proposal decomposes the confirmed Backend multi-tenant isolation gap into an implementable, testable design while preserving the existing BrainEntry HTTP request contract.

It does not authorize:
- changing the protected API/data contract;
- accepting client-supplied tenant identifiers as authority;
- adding a permissive fallback to the current shared API token;
- executing a schema migration, data backfill, RLS policy, or live database operation;
- exposing MCP deletion or enabling multi-tenant production use.

## 2. Source facts and constraints

The inspected Backend PR #19 candidate has these relevant properties:

1. `infra/src/auth.js` validates one configured shared Bearer token and calls `next()`; it does not resolve an authenticated principal or tenant.
2. `infra/src/index.js` creates a `pg.Pool`. BrainEntry creation already uses `pool.connect()` and an explicit transaction, but recent/search/stats/delete paths use `pool.query()`; search also issues separate count and result queries, and stats runs parallel pool queries.
3. `infra/migrations/002_brain_entries_contract.sql` creates `brain_entries` and `brain_entry_idempotency` without tenant ownership columns, tenant foreign keys, or RLS.
4. The idempotency key is globally unique rather than tenant-scoped.
5. The optional `source.user_id` is part of caller-supplied source metadata. It is not authenticated identity and must not be used to assign ownership.
6. The Hub's `BrainClient.delete()` exists, but the MCP tool registry does not expose a delete tool. Preserve this restriction until ownership enforcement is proven.

These are candidate-source observations, not live deployment or database claims. See `BACKEND_TENANT_ISOLATION_HOSTILE_AUDIT_2026-12-07.md`.


## 2.1 Cross-repository issuer feasibility check

A bounded repository inventory was performed against the Backend PR #19 candidate tree and the MCP Hub PR #58 candidate tree:

- Backend candidate tree contains 212 paths (recursive tree not truncated). The only path names matching tenant/identity/auth/membership/principal/directory are `infra/src/auth.js` and `infra/test/auth.test.js`. No TenantDirectory, tenant registry, identity issuer, membership resolver, JWT/JWKS verifier, or principal mapping module is present in that candidate tree.
- Backend `infra/.env.example` exposes one `BRAIN_API_TOKEN`; `infra/README.md` documents it as the required API token. The inspected `auth.js` compares the supplied Bearer token against this one configured value and returns `next()` without attaching principal/tenant context.
- MCP Hub candidate tree contains 57 paths (recursive tree not truncated) and no tenant/identity/auth/membership/principal/directory path. Its `.env.example` defines one `BRAIN_API_KEY` and explicitly says to use the same value as Backend API_TOKEN. `src/brain/client.ts` forwards that one configured value as `Authorization: Bearer ...`.
- GitHub code search for `TenantDirectory` in the Master Brain integration repository and tenant identity/membership terms in Backend returned no matches. This is supporting search evidence only; the complete candidate tree inventories above are stronger bounded evidence.

**Conclusion:** no trusted TenantDirectory or signed tenant assertion issuer is evidenced in the inspected Backend and MCP Hub candidate trees. The currently evidenced integration is a shared service credential, not per-principal/per-tenant identity. This does not prove that no external identity provider exists outside these repositories; any such provider must be identified by an exact repository/service, issuer contract, key lifecycle and deployment configuration before it can be accepted as authoritative.

**Implementation consequence:** do not wire a speculative `TenantDirectory` interface or invent an issuer. T0 remains blocked until an existing external authority is evidenced or an explicit owner-approved identity issuer is designed and provisioned. The Hub must not derive tenant authority from tool arguments, source metadata or its own process-wide API key.


## 2.2 Existing platform TenantDirectory and authentication integration

A second source review against the PR #606 base Main commit `c17d5385a62d2d1ea3be7ff7577b52be7ffafb8b` found an existing TenantDirectory in the Cloud Engineering Connector. This materially changes the architecture recommendation: do not create a second tenant membership/policy authority.

Exact source artifacts:

- `cloud-engineering-connector/identity/tenant-directory.js` blob `2551e635a9189702dd5dfadabef62e783ee15571`: Durable Object with tenant memberships, active/suspended/revoked status, membership versions, project policy rules, policy scope epochs, default-deny decisions, and append-only audit events.
- `cloud-engineering-connector/identity/tenant-context.js` blob `e37f6db402505f028f367f15294b72d4ccc876f9`: `resolvePrincipal` accepts only an injected trusted authenticator result; supports an OIDC issuer+subject-derived human principal shape and an explicitly separate service-principal adapter. `resolveTenantContext` checks active membership and version; `authorizeProjectAction` binds a policy decision to principal, tenant, project, action, resource digest and membership version.
- `cloud-engineering-connector/identity/tenant-directory-adapter.js` blob `a0efff296235b6b52ab6fcd568f1f0858744b84b`: resolves a Durable Object stub by selected tenant and checks every call against the bound tenant.
- `cloud-engineering-connector/identity/tenant-directory-assertion.js` blob `a97a1504b6bed1d1a6fbc1548d5ba0462ee1bc3f`: HMAC assertion is specifically for privileged TenantDirectory provisioning operations (`upsertMembership`, `revokeMembership`, `upsertProjectPolicy`), audience `tenant-directory`, subject `tenant-directory-provisioner`, with target digest and 60-second lifetime. It is **not** a user authentication token or a Backend runtime tenant grant and must not be repurposed as one.
- `cloud-engineering-connector/worker.js` blob `8911b4fc7df279ecbea7689506e0f814b2414dff`: `create_change_pr` uses the Directory for the authenticated service principal, membership and exact project policy before the first GitHub API call. The tenant selector comes from tool arguments but is only a selector; the Directory remains authoritative for membership.
- `cloud-engineering-connector/index.js` exports the TenantDirectory Durable Object; `wrangler.toml` blob `29017471a2589d8dfae43318df1dc39418c57d9a` declares TenantDirectory bindings in production and Staging config. This is source configuration, not proof of deployed bindings or live data.
- `cloud-engineering-connector/identity/oauth-provider.js` blob `a05ae52df029e3d4e6644a4c21e1470086248ec7` is an OAuth provider scaffold. Its default `/authorize` handler returns HTTP 503 with “Interactive sign-in is not configured yet.” Its source comment explicitly says upstream OIDC sign-in is not implemented. This is an OAuth 2.1 authorization-server wrapper, not an OIDC relying-party verifier or proven identity issuer. The inspected Worker entrypoint does not import or call `createOAuthProvider`; repository code search returned no call site.
- The active Worker request path currently validates one `MCP_AUTH_TOKEN` and maps it to `service:shared-mcp-bearer`. It does not derive a human principal from OIDC. The OIDC-shaped branch in `resolvePrincipal` is a reusable contract, not evidence that an upstream OIDC verifier is wired.
- The existing MCP Hub independently uses one process-wide `BRAIN_API_KEY` equal to Backend `BRAIN_API_TOKEN`; it does not propagate per-caller identity to Backend.

**Refined conclusion:** TenantDirectory is an existing project membership/policy authority in the Cloud Engineering Connector and is already code-wired for one privileged project operation under a shared service principal. It is not currently an end-to-end human identity provider, nor is it integrated with Backend BrainEntry authorization or the MCP Hub's static Backend credential. The gap is therefore **identity authentication and assertion propagation across Worker → MCP Hub/Backend**, not absence of a TenantDirectory implementation.

### 2.3 Refined target integration (proposal, not approved)

1. Reuse the existing TenantDirectory as the canonical membership and project-policy authority; do not create a duplicate tenant registry in Backend or Hub.
2. Select and implement a real upstream human-authentication authority and verification path. The current OAuth 2.1 wrapper does not implement OIDC authentication; its `/authorize` is unavailable. Until issuer/JWKS validation, consent, token lifecycle and Worker integration are implemented and tested, the only evidenced Worker principal remains `service:shared-mcp-bearer`.
3. After trusted authentication, use `resolveTenantContext` and Directory policy checks to bind a request to one active principal, tenant, project/action and membership/policy versions. The caller-supplied tenant selector is never authority.
4. The current TenantDirectory returns a plain structured policy-decision object (including principal/tenant/action/resource digest, membership version, policy epoch/rule version and decision ID); it does not sign that decision. Define a separate, short-lived, request-bound assertion from the trusted Worker/gateway to Backend. It must bind issuer, audience, principal, tenant, scopes/action, HTTP method, canonical path, body/request digest, membership ID/version, policy decision ID/version/epoch, issued-at, expiry and unique JTI. Backend verifies it before any BrainEntry operation and derives tenant only from the verified assertion.
5. Prefer an asymmetric signing design (Ed25519 is a viable candidate because Cloudflare Workers Web Crypto documents `sign`, `verify`, key generation and import/export support) so Backend receives verification keys but cannot mint tenant grants. The existing `tenant-directory-assertion.js` uses HMAC-SHA-256 and one shared key set for privileged Directory provisioning; it is narrowly scoped to `tenant-directory-admin` / `tenant-directory`, a fixed provisioner subject and three admin operations. It is not a Backend runtime grant and must not be reused or silently broadened. Define a separate key pair, issuer, audience and claim contract. Key custody, rotation, revocation, issuer identity, canonical serialization, cross-runtime signature interoperability and replay semantics must be explicitly designed and tested. A valid signature alone does not prevent replay: Backend must atomically consume a unique `jti` (or an equivalent request nonce) with bounded retention and fail closed on duplicate, expired, unknown-kid or revoked-key assertions.
6. Replace the Hub's static process-wide Backend credential with a request-scoped trusted assertion handoff, or route Brain API operations through a gateway that enforces the same assertion. A process-wide shared API token cannot establish per-user isolation.
7. Only after the trust bridge is proven, implement tenant-scoped DB persistence/query/RLS and legacy-data quarantine in Backend. TenantDirectory authorization does not by itself protect a directly reachable Backend API.
8. Keep the existing BrainEntry body contract stable where possible; any Authorization semantics, new header, gateway route or token audience change requires explicit protected-contract review and additive migration/compatibility tests.

This proposal does not claim that cross-Worker/Backend assertion signing, live OIDC, or a request-scoped Hub handoff currently exists.

## 2.4 Conditional identity-provider candidate: Cloudflare Access

Cloudflare Access is a technically plausible edge-authentication candidate for the existing Workers-based control plane, but it is NOT selected, configured, or proven in this project.

Evidence from current Cloudflare documentation (reviewed 2026-12-07):
- Access sends a signed application JWT in `Cf-Access-Jwt-Assertion`; its public JWKs are published at the account's `/cdn-cgi/access/certs` endpoint. Verification must enforce the configured issuer, application audience, expiry and not-before claims, and trusted key selection by `kid`. Cloudflare documents automatic signing-key rotation every six weeks and a seven-day overlap for the prior key. Do not trust an issuer/key URL supplied by the incoming token or treat decoded claims as authentication.
- Cloudflare Workers can read `ctx.access` for a directly Access-authenticated Worker invocation. Cloudflare explicitly states that this context does not propagate through Service Binding HTTP requests or RPC. The current repository search found no `ctx.access`, `Cf-Access-Jwt-Assertion`, `TEAM_DOMAIN`, or `POLICY_AUD` integration in the project source.
- Cloudflare's own identity-gated design requires the application boundary to validate identity and map the verified subject to application permissions; Access admission alone does not replace application authorization.
- Cloudflare documents a Free Zero Trust plan for teams under 50 users, but its onboarding instructions still require payment details even when selecting Free. Given the project's no-card constraint, a new Zero Trust organization must not be assumed feasible. Account entitlement and an already-existing Zero Trust organization have not been checked.
- Cloudflare Managed OAuth for MCP clients is documented as Beta. It must not become a core production dependency until beta suitability, client compatibility, token lifecycle and account availability are independently accepted.
- Cloudflare recommends distinct credentials per workload and explicitly warns against using a service token to represent every end user. Keep service principals separate from human principals.

Conditional target flow, only if an eligible existing Zero Trust organization is verified:
1. Protect the actual Worker ingress with an explicit Access application and deny-by-default policies; separately verify that no alternate hostname/origin bypass reaches the Worker.
2. At the trusted Worker boundary, verify Access identity (either trusted `ctx.access` on direct invocation or the signed JWT header with fixed issuer/audience/JWKS configuration). Do not trust arbitrary forwarded email or identity headers.
3. Map the verified stable issuer+subject pair to the existing TenantDirectory principal. Resolve tenant membership and operation scope server-side; email is a mutable display/contact attribute, not the identity key.
4. Because Access context does not cross Service Bindings, have the trusted gateway explicitly issue a short-lived asymmetric internal assertion for Backend, with fixed issuer, Backend audience, principal subject, server-derived tenant, minimal scopes, `iat`, `exp`, `jti`, and `kid`. Backend must verify signature, issuer, audience, lifetime, key status, scope and replay policy before opening the tenant-scoped DB transaction.
5. Give autonomous workloads distinct service principals/credentials and explicit Directory policy; never map a shared service token to a human tenant.
6. Keep Backend RLS and transaction-local tenant enforcement as the final data boundary; Access is not a substitute for DB isolation.

Hard blockers / acceptance gates:
- Verify whether the user's Cloudflare account already has an active Zero Trust organization and whether it can be used without new payment details. No account lookup or configuration change was performed in this audit.
- Confirm the actual Worker ingress is protected, all alternate paths are closed, and JWT claims/issuer/audience match the intended application.
- Prove key rotation, revoked sessions, missing/expired/forged tokens, IdP MFA and account recovery behavior.
- Prove identity continuity through the actual Worker → MCP Hub → Backend path; do not rely on `ctx.access` propagation through Service Bindings.
- Evaluate MCP client support without depending on Managed OAuth Beta unless explicitly accepted.
- Complete two-tenant adversarial tests and DB RLS acceptance gates in Sections 5–7.

Sources:
- Cloudflare JWT validation: https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/
- Cloudflare Workers Access context and Service Binding limitation: https://developers.cloudflare.com/workers/configuration/cloudflare-access/
- Cloudflare identity-gated edge guidance: https://developers.cloudflare.com/reference-architecture/design-guides/identity-gated-edge/
- Cloudflare secure MCP server approaches and Managed OAuth Beta context: https://developers.cloudflare.com/cloudflare-one/access-controls/ai-controls/secure-mcp-servers/
- Cloudflare Zero Trust pricing: https://www.cloudflare.com/plans/zero-trust-services/
- Cloudflare Zero Trust onboarding/payment-details requirement: https://developers.cloudflare.com/cloudflare-one/setup/

Status: CONDITIONAL_CANDIDATE_ONLY / NOT_OWNER_APPROVED / NOT_CONFIGURED / NO_DEPLOYMENT_PROOF.

## 2.5 Conditional upstream OIDC candidate: Logto Cloud Free

A bounded provider comparison was performed against official vendor pricing and protocol documentation on 2026-12-07. **Logto Cloud Free is the leading no-card candidate for evaluation as a human OIDC issuer only if the Worker can be registered as a first-party Traditional Web application within the Free tier's three-app allowance.** The paid OIDC/OAuth third-party-app capability is excluded from this candidate path: Logto defines third-party apps as external services not owned by the service operator. The Master Brain Worker is our own first-party service, so it must not be registered as a third-party app. The existing Cloud Engineering Connector TenantDirectory remains the canonical membership and project-policy authority. This is a candidate recommendation only; no Logto tenant, application, account, credential, or integration was created.

### Provider comparison

| Candidate | Verified free-tier facts | Fit to the current architecture | Decision status |
|---|---|---|---|
| Logto Cloud Free | Official pricing states $0, no credit card required, up to 50,000 MAU, 50,000 tokens, user authentication, up to three applications and one M2M application. | Suitable to evaluate as an upstream human OIDC issuer. Its Free tier excludes provider-side RBAC, Organizations/multi-tenancy, custom token claims and registered OIDC/OAuth third-party applications (the pricing page lists third-party apps as a paid per-app item). Logto documents first-party Traditional Web applications separately; the Worker is eligible for evaluation only as our own first-party server-side application, not as an external third-party app. Those excluded features are not required for the proposed authentication-only role because TenantDirectory already owns membership/policy and the Worker→Backend assertion is separately designed. | LEADING_CANDIDATE_FOR_EVALUATION / NOT_CONFIGURED |
| ZITADEL Cloud Free | Official pricing states $0, unlimited users and organizations, service users/agents, all security features and 100 daily active users. Its detailed pricing table lists no payment method for Free, but does not explicitly state “no credit card required.” Free-tier audit history is one day and logs are retained for 30 minutes. | Strong technical alternative if provider-side organizations or service accounts become necessary. The no-card signup condition is not proven, and its 100-DAU limit is materially lower than Logto's published MAU allowance. | ALTERNATIVE / NO-CARD_STATUS_UNVERIFIED |
| Keycloak self-hosted | Apache-2.0 open-source IAM; supports OIDC, OAuth 2.0 and SAML. | Avoids an identity-vendor subscription, but requires a separately available, durable, internet-reachable host, operational patching, backups, monitoring and key lifecycle. No qualifying free hosting resource is established in this audit. | SELF_HOSTED_FALLBACK / HOSTING_NOT_ESTABLISHED |
| Cloudflare Access | Free Zero Trust plan is advertised for teams under 50 users, but onboarding documentation requests payment details even for Free. | Technically plausible at Worker ingress, but conflicts with the explicit no-card constraint unless an already-existing eligible Zero Trust organization is verified. | DEPRIORITIZED / ACCOUNT_ENTITLEMENT_UNKNOWN |

### Why Logto is only an authentication candidate

- Logto documents OIDC discovery at `/oidc/.well-known/openid-configuration` and publishes its JWKS URI and issuer there. Its token-validation guidance requires signature verification, exact issuer, API audience, expiration and scope checks. These are compatible with the provider-neutral OIDC principal contract in `tenant-context.js`.
- The Free tier's lack of Organizations, RBAC and custom claims is not a reason to duplicate those features in Logto: the existing TenantDirectory already provides tenant membership, membership versions, project-policy decisions, default-deny behavior and append-only audit events.
- Do not trust an `organization_id`, tenant selector, email address, user metadata, or custom claim as tenant authority. The Worker must derive the stable principal from the verified issuer+subject pair, then resolve exactly one active membership and operation policy through TenantDirectory.
- Do not use the single included M2M application as a substitute for per-user identity or as a universal service credential. Autonomous workloads must remain distinct service principals.
- Do not assume that Logto's 50K token allowance is equivalent to 50K users or unlimited token issuance. Monitor actual token consumption and stop before any paid upgrade or usage charge; no paid plan is authorized.

### First-party versus third-party application boundary

Logto's pricing page lists “OIDC/OAuth 3rd party apps” as a paid per-application item and excludes it from Free. Its documentation defines these third-party applications as external services or partner applications not owned by the Logto tenant operator. By contrast, the ordinary application catalog includes first-party applications, and Logto's Traditional Web quick start documents a server-side OIDC application that stores a client secret and uses the authorization-code flow. Therefore the proposed Worker must be registered as a first-party Traditional Web application, not as a Logto Third-party app. There are two separate OAuth relationships in this architecture: (1) the Worker is an OIDC relying party/client to Logto for human authentication; (2) external MCP clients are OAuth clients of the Worker’s own MCP authorization server. Logto’s paid Third-party app feature applies when Logto itself acts as IdP for an external partner app; it does not mean every MCP client must be registered as a Logto third-party app in this design. The Worker’s OAuth Provider must handle MCP client registration/metadata, consent and token issuance, while Logto authenticates the human upstream. This distinction is essential to preserving the no-card constraint and must be checked in the actual Free console before any credentials are created.

Sources:
- Logto pricing and third-party app pricing: https://logto.io/pricing/
- Logto definition of third-party apps as external services: https://docs.logto.io/integrate-logto/third-party-applications
- Logto first-party Traditional Web application guide: https://docs.logto.io/quick-starts/traditional-web

### Existing MCP client-discovery configuration and remaining gap

Source inspection confirms the repository has already enabled the intended Client ID Metadata Document (CIMD) mechanism in the OAuth scaffold:

- `identity/oauth-provider.js` blob `a05ae52df029e3d4e6644a4c21e1470086248ec7` sets `clientIdMetadataDocumentEnabled: true`.
- `wrangler.toml` blob `29017471a2589d8dfae43318df1dc39418c57d9a` sets `compatibility_flags = ["global_fetch_strictly_public"]` and declares `OAUTH_KV` for Main and Staging source configuration.
- `package.json` blob `cfe6270b65598c65080c9f05ea2c74e2a25e7e17` pins `@cloudflare/workers-oauth-provider@1.4.0`.
- The scaffold does not set `clientRegistrationEndpoint`, so RFC 7591 Dynamic Client Registration (DCR) is not enabled. CIMD is the intended client-registration mechanism; DCR should be added only if compatibility with legacy MCP clients is an explicit requirement.

The library requires `global_fetch_strictly_public` for CIMD URL fetches to protect against SSRF; the flag is already present in source. Its v1.4.0 default last-good CIMD metadata fallback can retain a validated client document for up to 24 hours during selected network/server failures. Define revocation behavior before activation: a client metadata host should return `410 Gone` to withdraw a document, or the fallback should be shortened/disabled if faster revocation is more important than availability. The current Worker does not import/call `createOAuthProvider`, its `/authorize` handler returns 503, and no CIMD, callback, OIDC validation or token-issuance flow has been exercised. Source configuration is not live binding evidence.

Official references:
- https://github.com/cloudflare/workers-oauth-provider/releases (v1.4.0 release)
- https://github.com/cloudflare/workers-oauth-provider/blob/main/docs/authorization-server.md (CIMD, DCR and fallback behavior)
- https://developers.cloudflare.com/agents/model-context-protocol/protocol/authorization/ (MCP OAuth authorization flow)

### Required integration shape (proposal only)

1. Verify the no-card signup flow, then register the Worker as a first-party Traditional Web application (server-side confidential client) within the three included applications. Do not select Logto's separately billed Third-party app (OIDC/OAuth) application type; the Worker is owned and operated by this project.
2. Implement the Worker as a relying party using Authorization Code + PKCE (S256), state and nonce. Discover issuer/JWKS from the fixed configured Logto tenant endpoint; never accept issuer or JWKS URLs from request parameters or token claims.
3. Validate ID-token signature using an explicit algorithm allowlist, trusted `kid`, exact issuer, exact client audience, nonce, expiry and relevant time bounds. Refresh JWKS safely on unknown `kid`; test key rotation and provider outage behavior. Validate email only as optional profile data; principal identity is issuer+subject, not email.
4. Reconcile the current `resolvePrincipal` contract before implementation: its OIDC branch currently requires a syntactically valid, verified email even though it derives the principal ID from issuer+subject. Decide whether verified email is a required product admission rule or merely optional profile data; do not silently make email a permanent identity key.
5. Pass the resulting opaque authenticated principal to `resolveTenantContext`. The user-selected tenant is only a selector; TenantDirectory membership and project-policy checks remain authoritative and default-deny.
6. Implement a separate request-bound asymmetric assertion from the trusted Worker/gateway to Backend. Bind issuer, Backend audience, principal, server-derived tenant, action/scopes, HTTP method, canonical path, request digest, membership/policy versions, `iat`, `exp`, `jti` and `kid`. Backend must verify it before any BrainEntry operation. Never reuse TenantDirectory's HMAC admin-provisioning key set or the Orchestrator Ledger's HMAC signer.
7. Replace MCP Hub's process-wide shared Backend key with an explicitly designed request-scoped identity handoff or a gateway-enforced equivalent. No direct Hub-to-Backend path may retain a multi-tenant bypass through the legacy shared token.
8. Keep the existing MCP OAuth authorization-server wrapper as a distinct protocol boundary. Its `/authorize` handler currently returns 503 and `createOAuthProvider` is not wired into the Worker entrypoint. A custom upstream-Logto login/consent bridge, callback, token exchange and client-binding behavior must be implemented and adversarially tested; the Logto OIDC client integration alone does not make MCP OAuth operational.

### Verified OAuth bridge capability and limitation

A further source check confirms that the repository pins `@cloudflare/workers-oauth-provider` to version `1.4.0` in both `package.json` and `package-lock.json`. The library's official authorization-server documentation explicitly states that it is **not an identity provider**: the application's own `/authorize` handler must parse the MCP OAuth request, authenticate the user, present consent, and complete authorization. The v1.4.0 API includes `beginConsent()`, `approveConsent()`, `beginUpstream()`, and `finishUpstream()` helpers. The documented upstream flow binds consent and `state` to the browser, stores the pending request server-side, makes the transaction single-use with a ten-minute lifetime, and returns the original request at the callback.

These helpers establish a practical bridge for redirecting an MCP client through Logto after consent, but **they do not establish or perform Logto OIDC ID-token verification**. The Worker application must still implement the upstream authorization-code exchange and independently validate the resulting OIDC ID token (trusted issuer, JWKS signature and algorithm, exact client audience, nonce, expiry/time bounds and key rotation) before treating the returned subject as authenticated. Do not copy the documentation's GitHub example's `user.id` trust pattern without an OIDC-specific verifier.

Repository evidence:
- `cloud-engineering-connector/package.json` pins `@cloudflare/workers-oauth-provider: 1.4.0`; package-lock resolves the same version.
- `wrangler.toml` declares `OAUTH_KV` in Main and Staging configuration. This establishes a source binding declaration, not a live deployment binding or an active OAuth flow.
- `identity/oauth-provider.js` still supplies `unavailableAuthorizationHandler()`, which returns 503 for `/authorize`.
- The Worker entrypoint does not import or call `createOAuthProvider`.
- Existing OAuth tests cover discovery metadata, missing/invalid MCP bearer rejection, and fail-closed behavior when KV is absent; they do not cover upstream OIDC, consent, callback, ID-token verification, refresh/revocation, or TenantDirectory mapping.

Therefore the correct status is not “OAuth support absent from the dependency” and not “OIDC implemented.” The dependency contains the consent-bound upstream OAuth bridge primitives; the project has not implemented the application-owned OIDC verifier and bridge. This is a bounded implementation gap with explicit acceptance tests, not runtime proof.

### Hostile-review risks and acceptance gates

- A valid OIDC ID token authenticates a principal; it does not prove TenantDirectory membership, tenant ownership, BrainEntry authorization or DB isolation.
- Issuer+subject must be stable and issuer-specific. Never key users by email, username, display name or a client-supplied principal ID.
- Verify state/nonce/PKCE binding, authorization-code replay, redirect URI exact-match, client-secret custody, issuer/audience confusion, multi-audience tokens, unknown/rotated `kid`, JWKS cache poisoning, clock skew, expired/revoked sessions, account suspension, provider outage and callback replay.
- Define how logout and provider-side session revocation affect already-issued Worker/MCP tokens. A valid but stale downstream token must not silently outlive the accepted revocation window.
- Test missing or unverified email separately from authentication validity; do not let an optional profile claim accidentally become the principal identifier.
- Verify the live Logto Free signup flow without entering payment details, confirm tenant region/domain and application limits, and ensure the workload remains within free quotas. If a card is requested or the required protocol feature is paid, stop and do not upgrade.
- Only after these gates pass may Logto move from candidate to selected issuer. This proposal does not authorize registration, secret creation, code changes, API contract changes, migration or deployment.

Sources (official vendor documentation reviewed 2026-12-07):
- Logto Free pricing and feature matrix: https://logto.io/pricing/
- Logto OIDC/JWKS validation requirements: https://docs.logto.io/authorization/validate-access-tokens
- Logto organization and add-on scope: https://docs.logto.io/organizations/understand-how-organizations-work
- ZITADEL Free and detailed payment/usage limits: https://zitadel.com/pricing and https://zitadel.com/pricing/detail
- ZITADEL OIDC authorization-code + PKCE and service-account guidance: https://zitadel.com/docs/guides/integrate/login/oidc/oauth-recommended-flows and https://zitadel.com/docs/guides/integrate/service-accounts/authenticate-service-accounts
- Keycloak project and protocol support: https://www.keycloak.org/ and https://github.com/keycloak/keycloak

Status: CONDITIONAL_CANDIDATE_ONLY / LEADING_NO_CARD_EVALUATION_CANDIDATE / NOT_OWNER_APPROVED / NOT_CONFIGURED / NO_DEPLOYMENT_PROOF.

## 2.6 Backend assertion signing boundary — source-grounded refinement

The current platform's signing primitive must not be mistaken for the proposed Worker-to-Backend trust bridge.

### Existing source facts

- `cloud-engineering-connector/identity/tenant-directory-assertion.js` blob `a97a1504b6bed1d1a6fbc1548d5ba0462ee1bc3f` implements HMAC-SHA-256 with a shared key set, fixed issuer `tenant-directory-admin`, audience `tenant-directory`, subject `tenant-directory-provisioner`, a 60-second maximum lifetime, and only `upsertMembership`, `revokeMembership`, and `upsertProjectPolicy`. It binds a target digest and key ID. This is a privileged provisioning assertion, not an end-user identity token and not a Backend runtime authorization grant.
- `cloud-engineering-connector/identity/tenant-context.js` blob `e37f6db402505f028f367f15294b72d4ccc876f9` derives a human principal identifier from the pair `issuer + subject`, then resolves an active membership and checks its version. The email address is excluded from the principal identifier, but the current OIDC-shaped adapter contract also rejects identities unless a syntactically valid email is present and `emailVerified === true`. This is a current admission constraint, not an OIDC protocol requirement.
- `cloud-engineering-connector/identity/tenant-directory-adapter.js` blob `a0efff296235b6b52ab6fcd568f1f0858744b84b` binds a Durable Object stub to the selected tenant ID and rejects mismatched tenant arguments. The selector chooses the Directory instance; it does not prove membership.
- `cloud-engineering-connector/worker.js` blob `8911b4fc7df279ecbea7689506e0f814b2414dff` currently maps the configured `MCP_AUTH_TOKEN` to `service:shared-mcp-bearer`. It calls Directory membership and project-policy checks only for the existing `create_change_pr` path. The current OAuth wrapper remains unwired and is not used to authenticate MCP requests.

### Separate Worker-to-Backend assertion contract (candidate)

Use a distinct signed envelope; do not extend the Directory admin assertion's audience or key set. Candidate protected claims:

- `iss`: exact, configured Worker/gateway issuer identifier; never accepted from an untrusted request.
- `aud`: exact Backend Brain API audience, not a generic service audience.
- `sub`: opaque principal ID derived from trusted issuer + subject; never email or caller metadata.
- `tenant_id`, `membership_id`, `membership_version`: resolved by TenantDirectory for this request.
- `scope` / `action`: allowlisted Brain operation; no wildcard or caller-selected authority.
- `policy_decision_id`, `policy_version`, `policy_scope_epoch`, `policy_rule_version`: exact decision provenance returned by the Directory.
- `method`, canonical `path`, `body_sha256`: bind the grant to the exact HTTP operation and payload; reject method/path/body mismatch.
- `iat`, `exp`: short validity window with explicit clock-skew policy.
- `jti`: cryptographically random, unique request identifier consumed atomically by Backend.
- `kid`, `alg`: key identifier and one pinned algorithm; reject algorithm substitution and unknown keys.

The signature should cover a versioned canonical serialization with strict duplicate-key, type, size and encoding rules. Backend must verify signature, exact issuer/audience, expiry/not-before policy, route/action allowlist, body digest, and tenant/membership/policy claims before opening or executing a BrainEntry operation. It must atomically record/consume `jti` so replay cannot execute a second write. For retryable creates, use a tenant-scoped idempotency key distinct from the assertion `jti`; replaying the same HTTP request must not bypass idempotency or become a cross-tenant collision.

Ed25519 is technically available in Cloudflare Workers' documented Web Crypto surface, including signing, verification, key generation and import/export. This is platform capability evidence only: no Worker runtime signing test, Backend verifier, public-key distribution, secret binding, or rotation protocol has been implemented. Validate interoperability using the exact Worker compatibility date and the Backend's actual runtime before selecting the algorithm. Source: https://developers.cloudflare.com/workers/runtime-apis/web-crypto/

### Existing Ed25519 admission-signing implementation in PR #603 candidate

A further cross-branch source inspection found that the project already has a substantial Ed25519 signing implementation in the unmerged PR #603 candidate. This changes the preferred engineering approach: do not create a second generic signing stack before evaluating this existing one.

Exact candidate-branch artifacts (PR #603 head `8e1776aac0cf2fc9649f43b51614e304b355bfe2`; PR remains OPEN / DRAFT / UNMERGED):

- `cloud-engineering-connector/orchestrator-admission.js` blob `81c7abb2005225697ce649cb4f43f9535d43bcce`: creates and verifies Ed25519-signed Task Admission Grants. Its strict claims include issuer, audience, principal, tenant, project, task, action, resource digest, idempotency/input/task/request digests, membership ID/version, policy scope epoch, policy rule version/resource digest, policy decision ID, admission ID, keyset version, JTI and issued/expiry times. It enforces canonical JSON, fixed algorithm, key ID and public/private JWK shape.
- `cloud-engineering-connector/platform-admission-signer/worker.js` blob `f0e28a28c9f49cd73ccc4862b8534b6622e9e3a5`: validates active signer key configuration and separate Scheduler/Directory proof-key status sets, verifies both proofs before issuing, caps grant lifetime at 300 seconds, tracks keyset versions/fingerprints, supports active/verify_only/revoked key states and a 30-day maximum key grace, and uses an issuance registry to atomically consume grant, scheduler and Directory JTIs.
- `cloud-engineering-connector/orchestrator-worker-identity.js` blob `5d01fb66f876ed44940a5cad737775c0a8183b85`: a separate Worker→Ledger assertion format using HMAC-SHA-256, 60-second lifetime, strict operation/tenant/project/task claims and JTI. The Ledger has a transactionally consumed-JTI table for these worker assertions. This is not the Ed25519 Admission Grant and is not the proposed Backend assertion.
- `cloud-engineering-connector/orchestrator-ledger.js` blob `47b94988bd86515ea5f1caf6bf4db6739a689078`: validates the Admission Grant against its own expected task, tenant, project, principal, membership/policy and request digests before task admission. This is a Task/Lease authority contract, not BrainEntry API authorization.

### Corrected integration trace: Task Admission Directory receipt producer and caller

The earlier inspection searched only the public MCP Worker entrypoint and did not inspect the separate Scheduler and Directory Policy Signer Workers. That was an incomplete search boundary. The exact candidate chain is now source-traced:

- `platform-admission-scheduler/worker.js` calls the `DIRECTORY_POLICY_SIGNER` service at `/internal/v1/authorize`, stores the returned receipt under its active queue lease, then calls `PLATFORM_ADMISSION_SIGNER` at `/internal/v1/issue`.
- `platform-admission-directory-signer/worker.js` verifies the Scheduler assertion, resolves active TenantDirectory membership and project policy, validates the decision against the requested principal/tenant/project/action/resource, then signs a `pdr1` Ed25519 receipt with issuer `tenant-directory`, audience `platform-admission-signer`, membership/policy provenance, JTI and expiry.
- `platform-admission-scheduler/wrangler.toml` defines both service bindings and matching Staging service names. The Directory Signer Wrangler config binds the existing TenantDirectory Durable Object; the Platform Admission Signer config defines its issuance registry.
- `platform-admission-signer/worker.js` verifies Scheduler and Directory proofs against configured trusted public-key sets before issuing a narrowly scoped Task Admission Grant and atomically consuming the associated JTIs in the issuance registry.

**Corrected conclusion:** the PR #603 candidate has a complete source/config-level Task Admission proof chain from Scheduler → Directory Policy Signer → Platform Admission Signer → issuance registry. The earlier statement that the `pdr1` producer/caller was not source-traced is superseded. The public MCP Worker entrypoint is not expected to call the signer directly; it submits an intent to the Scheduler, which owns admission.

This does **not** prove deployed Workers, provisioned private/public key material, correct live keyset state, Staging service health, end-to-end task creation in the Orchestrator Ledger, or runtime execution. The existing Task Admission Grant remains scoped to issuer `platform-admission-signer` and audience `orchestrator-ledger`; it is not a Backend BrainEntry assertion and must not be accepted by Backend. A separate Backend assertion profile, audience, claim set and atomic replay-consumption path remain unimplemented and unapproved.

### Reuse boundary and revised recommendation

The PR #603 Ed25519 implementation is a strong implementation precedent for canonical claims, key rotation/status, issuer/audience separation, proof chaining and signing-key custody. Its current token must **not** be accepted by Backend or repurposed as a generic BrainEntry bearer: issuer `platform-admission-signer`, audience `orchestrator-ledger`, task-specific action/claims and issuance lifecycle are intentionally narrow. Its current JTI registry prevents duplicate admission-proof issuance; it does not by itself prove atomic one-time consumption of a separate HTTP assertion by Backend.

Preferred next design step: compare two bounded approaches before any code:
1. Extend the existing platform-admission-signer with a strictly separate Backend-assertion profile: separate issuer/audience, keyset or explicitly segregated key purpose, allowlisted BrainEntry operations, exact method/path/body digest, TenantDirectory membership/policy provenance, short lifetime, and a Backend-side atomic replay ledger. Existing Task Admission behavior and key trust must remain unchanged.
2. Build a dedicated Backend assertion issuer/verifier using the same proven Ed25519/key-lifecycle patterns, if extending the signer would violate service ownership, blast radius or operational isolation.

Do not choose between these until the PR #603 candidate's signer trust boundaries, deployed binding, private-key custody, and test coverage are reconciled against the Backend threat model. The candidate code is not in Main, is not deployed evidence, and no existing signer endpoint is authorized for BrainEntry requests.



### Live Cloudflare deployment reconciliation — connected account only

A read-only Cloudflare API inventory was performed on 2026-12-07 and is recorded as MB-EV-035. The connected account returns exactly three Worker scripts: `chat-gpt111`, `chat-gpt111-staging`, and `master-brain-cloud-agent`. The two MCP Workers have no live Service Bindings, no `TENANT_DIRECTORY`, no `ORCHESTRATOR_LEDGER`, no `KNOWLEDGE_STORE`, and no live `OAUTH_KV`; Staging has only the separate `WRITE_CONTROL` Durable Object among those application state bindings. The source `cloud-engineering-connector/wrangler.toml` declares these Main/Staging bindings, so the connected account's deployed configuration is materially behind the source snapshot. No Scheduler, Directory Policy Signer or Platform Admission Signer Worker exists in this connected account inventory. Therefore the PR #603 Task Admission source/config/test chain is **not deployed in the connected account**; it remains candidate-branch evidence only. This finding is account-scoped and does not establish whether resources exist in another Cloudflare account. No secret values were read and no configuration or resource was changed.

### Backend assertion profile decision — source-grounded hostile comparison

The exact Task Admission proof chain is now source/config traced, but the code is **not reusable as a BrainEntry authorization contract without a separate profile**. The following source facts constrain the design:

- Directory Policy Signer `platform-admission-directory-signer/worker.js` (blob `1d708daba2287e3620cf76b382dfb742f07cd801`) exposes only `POST /internal/v1/authorize`. Its request requires `expected` plus a Scheduler assertion; the expected object is task-shaped (task/admission identifiers and task/resource/input/idempotency digests). It resolves active TenantDirectory membership and project policy, then emits a `pdr1` receipt with issuer `tenant-directory`, audience `platform-admission-signer`, and expiry bounded by the Scheduler proof and 120 seconds.
- Scheduler `platform-admission-scheduler/worker.js` (blob `a7450221bebc22707f9b1d86877bf06663f9859f`) calls that Directory endpoint, persists the receipt with the leased admission intent, and then calls Platform Admission Signer `POST /internal/v1/issue`.
- Platform Admission Signer `worker.js` (blob `f0e28a28c9f49cd73ccc4862b8534b6622e9e3a5`) verifies both Scheduler and Directory proofs, enforces task-specific expected claims and a maximum 300-second grant, then uses its Durable Object issuance registry to atomically consume the grant, Scheduler and Directory JTIs during grant issuance. The grant's fixed issuer/audience are `platform-admission-signer` / `orchestrator-ledger`; `orchestrator-admission.js` (blob `81c7abb2005225697ce649cb4f43f9535d43bcce`) enforces that exact trust domain.
- The Directory Signer Wrangler config (blob `f62b583d94304fc22bf4ac9f4b8b104bf15e4b6e`) binds the TenantDirectory Durable Object. The Platform Signer config (blob `1193dabead270338d064038503ba0a6bccd277f4`) binds its admission issuance registry. These are source/config facts, not live deployment proof.
- Backend PR #19 source is still shared-token based: `infra/src/auth.js` blob `3ca59b1b1463ec99c383810a7016deeefae43e69` validates one configured `API_TOKEN` and calls `next()`; it does not attach an authenticated principal or tenant. `infra/src/index.js` blob `2af03c436e04f9a522abd81d06e7ad79eeb976b5` uses a checked-out transaction for BrainEntry create, but recent/search/stats/delete use direct `pool.query()`; search count and rows are separate pool queries. `infra/migrations/002_brain_entries_contract.sql` blob `dc71907fbc5ceb18b025489339eb225f25b37032` has no `tenant_id`, owner principal, tenant FK or RLS, and its idempotency key is globally unique.

**Hostile conclusion:** neither `pdr1` nor the Task Admission Grant can authorize Backend BrainEntry calls. The current Platform Admission Signer endpoint is not a generic assertion issuer, and its Durable Object issuance registry is not a substitute for Backend-side transactional replay consumption. Extending it without a separate trust profile would couple BrainEntry access to task admission, import the wrong issuer/audience and task claims, and expand the blast radius of a service whose existing contract is intentionally narrow.

**Preferred architecture candidate (not owner-approved and not implementation authorization):**

1. Keep TenantDirectory as the single membership and project/operation-policy authority; do not duplicate tenant membership or policy in a second identity provider.
2. Keep the existing Task Admission Directory/Platform Signer endpoints and keys unchanged. Reuse their proven Ed25519 canonicalization, key-status/rotation, strict JWK validation and hostile-test patterns as implementation precedent only.
3. Add a separately scoped Backend authorization profile at the TenantDirectory trust boundary. It may be a new isolated endpoint/Worker owned by the Directory authority; choose co-location versus a separate Worker only after reviewing deployment isolation and key custody. It must not reuse the Scheduler assertion, `pdr1` receipt, Task Admission grant, Task Admission issuer/audience, or their signing keys.
4. Require an authenticated gateway caller envelope to the internal Directory endpoint. Bind its fixed issuer/audience, principal issuer+subject, HTTP method, canonical route, action, request-body digest, request time and unique JTI. A Service Binding is a transport path, not by itself proof that arbitrary caller-supplied principal claims are authentic; verify the caller identity cryptographically and test that no public route bypasses the intended gateway.
5. The Directory authority independently resolves exactly one active membership and authorizes an explicit Brain operation (candidate action taxonomy: `brain_entry:create`, `brain_entry:read`, `brain_entry:search`, `brain_entry:stats`, `brain_entry:delete`). It then issues a distinct short-lived Ed25519 Backend assertion with a dedicated issuer, exact Backend audience, principal, server-derived tenant, membership/policy versions and decision ID, operation scope, method/path/body digest, `iat`, `exp`, `jti`, `kid` and pinned algorithm.
6. Backend verifies the assertion before any BrainEntry SQL, recomputes method/path/body digest, and consumes `jti` in the **same PostgreSQL transaction** as the protected operation. Do not rely on the Platform Admission Signer's issuance registry: consuming a token in a separate Durable Object and then failing the SQL transaction creates a split-brain retry/side-effect boundary. For POST, keep the assertion JTI separate from the tenant-scoped idempotency key; record both atomically with the inserted row. For reads and deletes, consume the assertion in the same transaction as the read/delete.
7. Convert every protected BrainEntry route to a checked-out client transaction. Set transaction-local tenant context only after assertion verification; move all result/count/subquery/statistics operations to the same client. Eliminate direct `pool.query()` bypasses on recent/search/stats/delete. Make statistics tenant-scoped and remove or explicitly gate global physical table-size metadata.
8. Add `tenant_id` and immutable owner principal to BrainEntry rows only through a staged expand/quarantine/enforce migration. Do not infer ownership from `source.user_id`. Scope idempotency by tenant (and, if owner policy requires, principal); retain old unowned rows in a quarantine inaccessible to ordinary runtime roles. Apply RLS with both `USING` and `WITH CHECK`, FORCE RLS, a non-owner runtime role without `BYPASSRLS`, and connection reset/discard guarantees.
9. Keep the custom-GUC limitation explicit: `set_config('app.tenant_id', ..., true)` plus RLS protects against omitted predicates and ordinary query mistakes, but an application DB role that can set the GUC can forge context under arbitrary SQL/process compromise. If that adversary is in scope, require tenant-specific DB roles or a database-side identity assertion the runtime role cannot forge.

**Why this is preferred:** it reuses the already-proven TenantDirectory authority and cryptographic engineering patterns while keeping the Task Admission and BrainEntry trust domains, audiences, claims, keys, replay semantics and failure modes separate. It avoids both a second independent membership system and unsafe reuse of the task token. It is still a design candidate: no endpoint, key, assertion, Backend API, schema, migration or deployment has been implemented.

**Blocking owner decisions:** tenant granularity; exact Brain operation-to-policy mapping; whether delete is tenant-wide or principal-owned; legacy-row disposition/retention; gateway caller identity mechanism; assertion issuer/service ownership; revocation freshness and clock skew; whether arbitrary SQL/application compromise is in the DB threat model; and the approved break-glass path.

### Admission policy: email versus principal identity

Keep `issuer + subject` as the immutable principal key. Do not make email the identity key and do not silently equate a changed email with a new or existing principal. Before implementation, explicitly decide whether verified email is required for account invitation/initial enrollment only, or required on every authentication. The safer default to evaluate is: OIDC signature/issuer/audience/nonce validation establishes identity; TenantDirectory membership and invitation policy establish access; verified email is optional profile data unless an owner-approved invitation/recovery workflow explicitly requires it. If email is required for enrollment, enforce it at enrollment and preserve the immutable issuer+subject binding afterward. Test missing email, unverified email, email change, duplicate email across issuers, subject stability and issuer migration.

### Mandatory replay and key-lifecycle tests

- duplicate `jti` sent concurrently to two Backend instances: exactly one accepted;
- same signed assertion with changed method, path, body, tenant, scope or audience: rejected;
- expired, future-issued, unknown-`kid`, revoked-key, malformed and oversized assertions: rejected;
- old/new key overlap during rotation, then retirement of the old key;
- Backend compromise cannot mint assertions because it has only public verification keys;
- Hub cannot alter a Worker-signed assertion or substitute its own principal/tenant claims;
- Directory membership revocation or version increment invalidates stale grants according to a bounded revocation-latency contract;
- Backend direct access without a valid assertion fails closed, including legacy shared-token-only requests after the approved cutover;
- replay protection storage outage fails closed for protected writes; no fallback to the shared API token.

This section is a design refinement only. It does not approve an algorithm, owner identity policy, key provisioning, protected API change, source implementation, migration, or deployment.

## 3. Trust model — decision still required

### 3.1 Invariants

- Tenant identity is derived exclusively from a trusted server-verified credential.
- Principal identity and tenant membership are distinct: a principal may belong to one or more tenants, but each request resolves exactly one active tenant context.
- Tenant membership, credential status, expiry, revocation and scopes are checked on every request.
- Tenant context is immutable for the lifetime of a request and transaction.
- Missing, malformed, expired, revoked, ambiguous, or unrecognized identity fails closed.
- The backend never trusts `tenant_id`, `X-Tenant-ID`, `source.user_id`, or any body/query field as proof of tenant membership.

### 3.2 Candidate identity mechanisms

| Mechanism | Description | Advantages | Risks / prerequisites |
|---|---|---|---|
| A. Tenant-bound credential registry | Keep the existing `Authorization: Bearer` header shape; resolve the presented opaque credential through a server-side registry to an immutable principal, tenant, scopes, expiry and revocation state. Store only a strong one-way verifier/hash of the secret. | Additive to the HTTP contract; no tenant field from the caller; simple migration path for service-to-service clients. | Requires credential issuance, secure storage, rotation, revocation, per-tenant lifecycle and a plan to retire the global shared token. |
| B. Signed identity assertion | A trusted identity authority issues a short-lived signed assertion containing issuer, audience, subject, tenant, scopes, issued-at, expiry, token ID and key ID. Backend validates signature, algorithm allowlist, issuer, audience, time bounds, revocation policy and tenant membership. | Strong separation of identity from application data; short-lived credentials; central membership and key rotation. | Requires a proven issuer, signing-key lifecycle, JWKS/key distribution, clock-skew policy and revocation semantics. Existing platform TenantDirectory must not be assumed to issue such assertions until source evidence proves it. |

**Recommendation (refined):** reuse the existing platform TenantDirectory for membership and policy; do not duplicate it. First select and implement a trusted human-authentication integration. The existing OAuth Provider wrapper is only an OAuth 2.1 authorization-server scaffold: its `/authorize` handler returns 503, and its own source states that upstream OIDC sign-in is not implemented. It is not an OIDC verifier or an established identity issuer. After a real upstream identity verifier is selected and proven, design a request-bound signed assertion from the trusted Worker/gateway to Backend and replace the Hub's process-wide shared Backend token with request-scoped identity propagation. Mechanism A (tenant-bound credentials) remains a possible service-client compatibility path only if independently approved. Mechanism B must be an actual verified OIDC issuer, not the current OAuth scaffold. No option is owner-approved. The legacy global token must not silently remain a multi-tenant bypass.

### 3.3 Required owner decisions before implementation

1. Tenant granularity: individual user, workspace/team, organization, or a formally defined hierarchy.
2. Which service is the authoritative issuer and membership source.
3. Whether mechanism A is transitional, permanent for service clients, or rejected in favor of mechanism B.
4. Whether existing unowned BrainEntry records are quarantined indefinitely, assigned only through independently verifiable evidence, or exported under a separately authorized single-tenant recovery process.
5. Which operators, if any, may use a separately audited break-glass path.

## 4. Request authentication and tenant resolution

The authentication middleware should produce a trusted immutable request context, conceptually:

- `principal_id`: stable identity from verified credential;
- `tenant_id`: server-resolved active tenant;
- `scopes`: least-privilege permissions;
- `credential_id` / `token_id`: non-secret audit reference;
- `issuer`, `issued_at`, `expires_at`: verification provenance.

The route handler must receive this context only after complete validation. Tenant selection must be explicit in the trusted identity mechanism; if one principal belongs to multiple tenants, the issuer or credential must bind the request to exactly one tenant. Do not accept an untrusted client header as the selector.

The legacy global `API_TOKEN` must be disabled for tenant-scoped BrainEntry routes when multi-tenant mode is enabled. A single-tenant compatibility mode, if required, must be an explicit deployment profile with one configured tenant and a documented retirement gate — never an implicit fallback.

## 5. Database ownership and row-level security

### 5.1 Expand / quarantine / enforce migration sequence

1. Inventory all existing BrainEntry and idempotency rows, constraints, indexes, roles, grants, table ownership, backup state and migration tooling.
2. Create or identify a canonical tenant registry with immutable tenant IDs and lifecycle state.
3. Add nullable `tenant_id` columns and supporting indexes first; do not immediately mark historical rows as belonging to any tenant.
4. Backfill only where an independently verifiable ownership mapping exists. `source.user_id`, source tool, session ID, project name, timestamps, or request metadata alone are insufficient.
5. Move rows with no proven owner into a restricted quarantine/recovery set or leave them inaccessible under a deliberately deny-by-default policy. Preserve bytes, original IDs, timestamps and provenance; do not silently delete or assign them to a default tenant.
6. Require `tenant_id NOT NULL` only after a reconciled row-count and ownership report proves every live row has an authorized owner or has been quarantined.
7. Add tenant-scoped uniqueness for idempotency: the logical key is `(tenant_id, idempotency_key)`, and request-hash conflict behavior remains unchanged within a tenant.
8. Enable and FORCE RLS on both tenant-owned tables. The runtime role must not own these tables and must not have `BYPASSRLS`.
9. Rehearse migration and rollback against a restored copy before any live deployment.

### 5.2 Transaction-local context is mandatory

Use one checked-out PostgreSQL client for each tenant-scoped request:

1. authenticate and resolve trusted `tenant_id`;
2. `client = await pool.connect()`;
3. `BEGIN`;
4. set transaction-local context using parameterized `SELECT set_config('app.tenant_id', $1, true)` (or equivalent `SET LOCAL`);
5. execute every protected read/write/count/subquery on that same client;
6. `COMMIT`;
7. on every error, `ROLLBACK` before releasing the client;
8. release the client in a `finally` block; if rollback fails or protocol state is uncertain, destroy/discard the connection (for node-postgres, release it with the error) rather than returning a potentially contaminated session to the pool.

The third `set_config` argument must be transaction-local. Session-level settings are prohibited because pooled connections can be reused by another tenant. Missing context must fail closed in both middleware and RLS policies.

**Critical refactor requirement:** `pool.query()` must not be used for tenant-owned BrainEntry operations once RLS depends on transaction-local context. Convert recent/search/stats/delete to the same checked-out-client transaction pattern as create. Search count and result queries must share one transaction and tenant context. Stats subqueries must use the same client/context; `Promise.all(pool.query(...))` is not acceptable. Non-tenant health probes may remain separate only if they cannot read tenant rows or tenant-sensitive aggregates.

### 5.3 RLS policy properties

- `USING` and `WITH CHECK` both require the row tenant to equal the transaction tenant.
- Empty/missing tenant context evaluates to deny; no default tenant.
- Use `FORCE ROW LEVEL SECURITY` so table-owner bypass is not accidentally relied upon.
- Runtime DB role is non-owner and lacks `BYPASSRLS`, superuser, schema-owner and migration privileges.
- Migration/administrative roles are separate from runtime roles and never used by the application pool.
- Test connection-pool reuse after both successful and failed transactions, including rollback failure and client discard behavior.

## 6. Route-by-route enforcement matrix

| Route / operation | Required enforcement |
|---|---|
| POST `/api/brain/entries` | Derive tenant from trusted context; insert tenant_id; tenant-scope idempotency claim/read/update; never trust source.user_id. |
| GET `/api/brain/recent` | Tenant filter plus RLS; filters, ordering and limit operate only inside the tenant. |
| GET `/api/brain/search` | Tenant filter plus RLS for both count and result query; tag subqueries and full-text matching remain tenant-scoped. |
| GET `/api/brain/stats` | All counts and groupings are tenant-scoped. Table-level physical storage size is global metadata and must not be presented as tenant-specific; resolve whether to omit, label, or gate it without silently changing the protected response contract. |
| DELETE `/api/brain/entries/:id` | Require delete scope and tenant ownership; cross-tenant IDs return the same externally observable result as nonexistent IDs. Keep MCP delete unexposed until this is proven. |
| Health endpoints | May remain tenant-neutral only for bounded liveness/DB connectivity checks; no row content, tenant counts, or sensitive aggregates. |

## 7. Adversarial acceptance suite

At minimum, test two isolated tenants A and B with distinct principals and credentials:

- A cannot read, search, count, infer, delete or overwrite B's records.
- B cannot read, search, count, infer, delete or overwrite A's records.
- A caller-supplied forged `source.user_id`, `tenant_id`, or `X-Tenant-ID` never changes the resolved tenant.
- Missing, malformed, expired, revoked, wrong-audience, wrong-issuer, invalid-signature and insufficient-scope credentials fail closed.
- A's idempotency key cannot replay or conflict with B's request; same-tenant replay semantics remain deterministic.
- Search count, result rows, tags, subqueries, pagination and statistics are tenant-isolated.
- A connection used by A is reused for B after commit, rollback, timeout, cancellation and database error without context leakage.
- Concurrent revocation, token rotation, membership removal and request execution have a defined linearization point and fail-closed outcome.
- Legacy rows without proven ownership are invisible to both tenants and ordinary runtime roles.
- Runtime DB role cannot bypass RLS, disable policies, change tenant context outside the transaction, or access quarantine.
- Delete tests cover guessed UUIDs and ensure no cross-tenant existence oracle.
- Migration rehearsal validates row counts, tenant assignment, quarantine totals, indexes, constraints, backup/restore and rollback.

## 8. Staged implementation plan (not authorized yet)

| Stage | Atomic deliverable | Exit evidence |
|---|---|---|
| T0 | Confirm tenant granularity, trusted issuer, and legacy-data disposition | Owner decisions and issuer source evidence |
| T1 | Identity resolver + negative auth tests, preserving Bearer header shape | Unit/integration tests for issuer, tenant, scope, expiry, revocation and rotation |
| T2 | Expand schema with nullable tenant_id, tenant registry and quarantine mechanism | Migration dry-run, row inventory and rollback rehearsal |
| T3 | Transaction wrapper and tenant context propagation | Tests proving every protected route uses one client/transaction and no pool.query bypass |
| T4 | RLS policies, forced RLS, least-privilege runtime role | Catalog/grant inspection and DB-level two-tenant isolation tests |
| T5 | Tenant-scoped idempotency and route-level negative tests | Replay/cross-tenant and route matrix suite |
| T6 | Staging two-tenant E2E and recovery rehearsal | Request/result read-back, revocation, rollback and audit evidence |
| T7 | MCP Hub integration and optional delete exposure review | Hub tests against verified tenant identity; delete remains disabled until owner/tenant checks pass |

## 9. Stop conditions

Stop and leave the feature unavailable if any of the following is true:

- trusted issuer or tenant granularity is unresolved;
- an authenticated request has no unique active tenant;
- a runtime role can bypass RLS;
- any BrainEntry query runs outside the transaction-local tenant context;
- any row's ownership is guessed rather than proven;
- a pooled connection can retain a previous tenant context;
- cross-tenant reads, counts, search results, idempotency conflicts or deletion can be observed;
- migration/rollback or backup restoration is not demonstrated.

## 10. Hostile review — unresolved risks

- A signed token can be valid but stale after membership revocation unless revocation/cache semantics are explicit.
- A credential registry can become a central secret-verification bottleneck; cache TTL and revocation propagation must be bounded and measured.
- RLS is not sufficient if the application role owns tables, has BYPASSRLS, or can set arbitrary tenant context outside a trusted transaction boundary.
- A helper that uses `pool.query()` can silently bypass transaction-local settings even if most routes use a checked-out client.
- A custom PostgreSQL GUC such as `app.tenant_id` is settable by the application DB role. RLS based on that GUC protects against omitted tenant predicates and ordinary application query mistakes, but it is not an independent security boundary against arbitrary SQL execution or compromise of the application process/DB credential. If that stronger adversary is in scope, use tenant-specific DB roles or a database-side identity assertion that the runtime role cannot forge; do not overstate GUC-based RLS.
- Global table statistics such as physical table size can leak cross-tenant metadata.
- Backfilling from caller-supplied metadata creates permanent ownership corruption.
- Quarantine can become an unbounded data-retention risk; define retention, access and audit policy before implementation.
- A tenant identifier in logs, cache keys, idempotency keys, metrics labels or object-storage paths must be consistently scoped and protected from spoofing.
- Tests must include actual database roles and RLS, not only mocked SQL or application-level filters.

## 11. Final status

The design is sufficiently decomposed for owner review and future atomic implementation, but it is **not approved for implementation**. No API contract, Backend source, migration, database, credential, MCP tool surface, Main branch, Staging, or Production resource was changed. The multi-tenant BrainEntry capability remains NOT_ESTABLISHED and release-blocking.
