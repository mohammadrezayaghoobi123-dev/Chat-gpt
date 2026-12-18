# Worker Access OIDC Actor Integration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Connect Cloudflare Access SaaS OIDC login to the existing single Worker OAuth authorization server, creating a verifiable human Actor identity that is distinct from the existing shared-token Service Principal and is authorized by Tenant Directory before repository reads.

**Architecture:** Keep the existing `OAuthProvider` as the single Worker OAuth authorization server and resource server. The Worker-owned authorization route uses the package's exported `getOAuthApi(providerOptions, env)` helpers for consent and single-use upstream transactions; Access handles the user-facing Email One-time PIN login and returns an authorization code, which the Worker exchanges and verifies with `verifyAccessIdToken`. The MCP API handler reconstructs the Actor only from OAuth-provider-protected `ctx.props`, checks the provider's `ctx.auth.userId` against a stable colon-free encoding of issuer+subject, and then uses Tenant Directory membership and project policy. The shared `MCP_AUTH_TOKEN` remains a separate Service Principal path.

**Tech Stack:** Cloudflare Workers, `@cloudflare/workers-oauth-provider@1.4.0`, Node test runner, Vitest/Workers tests, Cloudflare Access SaaS Generic OIDC, existing Tenant Directory Durable Object.

**Spec:** `docs/security/2026-12-18-hybrid-identity-contract-v1.md` and `docs/security/2026-12-18-backend-h3-resource-enforcement-migration-plan.md` (approved identity model and H3 gates; bring these exact documents from PR #736 before implementation).

## Global Constraints

- All PRs remain Draft and unmerged; no Main/Production writes, deployment, live Access application changes, secret creation, or Cloudflare resource activation.
- Never accept Actor identity from request headers, query parameters, JSON bodies, caller-supplied `user_id`, or the shared `MCP_AUTH_TOKEN`.
- `MCP_AUTH_TOKEN` is Service Principal authentication only; it must never be mapped to a human Actor.
- Actor identity is the stable pair `issuer + subject`; email is optional profile metadata and is not an authorization key.
- Tenant selection is not proof of membership; Tenant Directory is authoritative for membership and project policy.
- Fail closed for missing configuration, invalid/replayed state, nonce/PKCE mismatch, issuer/audience/signature/time failures, principal mismatch, membership/policy errors, or unavailable stores.
- Keep write tools, including `create_change_pr`, Service Principal-only until a separately approved Actor write policy and adversarial test suite exist.
- Do not import PR #741's Gitleaks history exception/necessity-manifest commits into this integration branch. Port only the tenant-gated Worker and test behavior, with a separate review of those changes.
- Do not claim live Access, end-to-end staging login, or production readiness from unit/Workers tests.

## Review Focus

1. OAuth state or callback replay: every upstream transaction is single-use and browser-bound; test duplicate callback and missing/altered state.
2. Cross-client or redirect confusion: exact OAuth redirect URI, Access callback URI, issuer, audience, and PKCE S256 must remain bound; test mismatch and open-redirect attempts.
3. Identity conflation: shared service bearer, OAuth user ID, Actor subject, and Tenant Directory principal ID must not be interchangeable; test both directions.
4. Partial or absent profile claims: missing email is not an authentication failure; invalid supplied email is rejected or omitted, and no authorization depends on email.
5. Directory/policy outage or scope drift: no GitHub request occurs before successful membership and exact project-action authorization.

---

### Task 1: Establish a clean integration base and import the approved contracts

**Files:**
- Create: `docs/security/2026-12-18-hybrid-identity-contract-v1.md` (from PR #736)
- Create: `docs/security/2026-12-18-backend-h3-resource-enforcement-migration-plan.md` (from PR #736)
- Modify: `cloud-engineering-connector/identity/tenant-context.js`
- Test: `cloud-engineering-connector/test/tenant-authorization.test.js`

**Interfaces:**
- Consumes: approved HIA contract; PR #736's correction that email is optional metadata.
- Produces: Actor principal derived from trusted `issuer + subject`, independent of email.

- [x] Import the two approved contract documents from PR #736 without importing unrelated branch history.
- [x] Add a failing test proving a trusted OIDC identity with valid issuer+subject and no email can resolve to the same stable human principal as the same identity with email metadata.
- [x] Run the Node CI suite and verify the new tests fail specifically because email/email_verified are currently required (CI run 50379432785).
- [x] Apply the minimal PR #736 tenant-context correction; email is optional metadata and is not used to derive the principal ID or authorize access.
- [x] Run `npm test`; exact-head CI 50379570761 passed 222/222 Node tests, Workers/Vitest, npm audit, syntax checks, and Wrangler dry-runs.
- [x] Commit the contract files, tenant-context implementation, and its tests; see execution evidence ledger.

### Task 2: Port Tenant Directory-gated repository reads without Gitleaks history changes

**Files:**
- Modify: `cloud-engineering-connector/worker.js`
- Modify: `cloud-engineering-connector/test/worker.test.js`
- Create or reuse: `cloud-engineering-connector/test/fixtures/tenant-directory.js`

**Interfaces:**
- Consumes: `resolvePrincipal({ credential, authenticator })`, `resolveTenantContext({ principal, tenantSelector, membershipStore })`, `authorizeProjectAction({ principal, tenantContext, projectSelector, action, resource, authorizationStore })`, and `createTenantDirectoryAdapters(namespace, selectedTenantId)`.
- Produces: repository `project_inspect` and `read_project_file` operations that require `tenant_id`, `project_id`, active membership, and explicit `project.read` policy before the first GitHub request.

- [x] Add failing tests for missing tenant/project selectors, denied membership, denied policy, policy scope mismatch, and zero GitHub calls on every denial.
- [x] Run the worker CI suite and confirm the expected failures on the ungated integration base (CI run 50379879525).
- [x] Port the intended Worker and test changes from PR #741 selectively; no `.gitleaks.toml`, necessity manifest, or historical-scan suppression files were imported.
- [x] Verify successful responses carry decision ID, policy version, scope epoch, and resource digest through the authorization summary and tests.
- [x] Verify canonical repository binding and exact branch/path resource descriptors through the Worker policy tests.
- [x] Run `npm test` and `npm run check`; exact-head CI 50380123414 passed 228/228 Node tests, Workers/Vitest, npm audit, syntax checks, and both Wrangler dry-runs.
- [x] Commit the Worker authorization boundary and its tests separately; see execution evidence ledger.

### Task 3: Make the Access ID-token verifier match the approved identity contract

**Files:**
- Modify: `cloud-engineering-connector/identity/access-oidc.js`
- Modify: `cloud-engineering-connector/test/access-oidc.test.js` (or the existing verifier test file identified on the branch)

**Interfaces:**
- Consumes: configured exact Access issuer, client audience, nonce, and same-origin JWKS URI.
- Produces: verified immutable identity facts `{ authenticated: true, issuer, subject, email? }`; email is optional metadata.

- [x] Add failing tests for missing email, absent `email_verified`, malformed optional email, invalid signature, wrong issuer/audience/nonce, expired/not-yet-valid token, missing `azp` for multi-audience tokens, oversized JWKS, and JWKS redirects.
- [x] Run the full Node CI suite; the four new optional-email cases failed with `OIDC token rejected` on the pre-fix verifier (CI run 50380442738).
- [x] Adjust the verifier so `iss`, `sub`, signature, audience, nonce, `exp`, `iat`, and optional `nbf` remain mandatory/validated; email is not an identity or authorization requirement. Valid email is retained as metadata; malformed/missing email is omitted; `email_verified` is retained only when boolean.
- [x] Preserve existing RS256/ES256 allowlisting, exact issuer/audience checks, multi-audience `azp` enforcement, 64 KiB bounded JWKS streaming, and `redirect: "error"`.
- [x] Run the full Node suite; exact-head CI 50380555621 passed 248/248 Node tests, Workers/Vitest, npm audit, syntax checks, and both Wrangler dry-runs.
- [x] Commit verifier and tests; test-first red/green evidence is recorded in the execution ledger.

### Task 4: Implement the Access SaaS OIDC upstream transaction

**Files:**
- Modify: `cloud-engineering-connector/identity/oauth-provider.js`
- Create: `cloud-engineering-connector/identity/access-upstream.js`
- Modify: `cloud-engineering-connector/test/oauth-provider.test.js`
- Create: `cloud-engineering-connector/test/access-upstream.test.js`

**Interfaces:**
- Consumes: `OAuthProvider` configuration, exported `getOAuthApi(providerOptions, env)` helper from package v1.4.0, and `verifyAccessIdToken`.
- Produces: application-owned authorization/callback handlers that complete OAuth authorization only after a verified Access identity.

- [x] Inspect the pinned v1.4.0 package contract and test harness before implementation. The package exposes both exported `getOAuthApi(options, env)` and an instance `OAuthProvider.getOAuthApi(env)` method; this implementation deliberately uses the exported helper with the exact provider options. No `env.OAUTH_PROVIDER` injection is assumed.
- [x] Add failing tests for `/authorize` parsing, exact redirect validation, explicit OAuth client consent, denial, browser-bound single-use `beginUpstream`/`finishUpstream` state, and absent OIDC configuration returning a no-store fail-closed response.
- [x] Run the Node CI suite before the Access handler existed; the consent/callback route tests failed on the unavailable authorization handler (CI run 50381273536).
- [x] Build authorization URL using only configured Access authorization endpoint, client ID, exact callback URI, `response_type=code`, `openid email` scopes, cryptographically random nonce, and PKCE S256 challenge.
- [x] Use `beginConsent`/`approveConsent` and `denyConsent` for explicit OAuth client consent; no silent auto-approval.
- [x] Use `beginUpstream(authRequest, { data, headers })` and `finishUpstream(request)` for the Access state transaction; nonce and PKCE verifier are stored only in the library-managed encrypted transaction data.
- [x] On callback, reject OAuth error, missing code, invalid/replayed state, cookie mismatch, and malformed transaction data before token exchange.
- [x] Exchange the authorization code using the configured token endpoint and an explicitly required `ACCESS_OIDC_TOKEN_AUTH_METHOD` (`client_secret_basic` or `client_secret_post`); no default or guess is made. Require TLS and `redirect: "error"`. The actual deployed method remains unverified until Access configuration is supplied.
- [x] Verify the returned ID token with the configured exact issuer, audience, nonce, and JWKS URI; reject missing or invalid ID token.
- [x] Derive OAuth `userId` as `oidc-v1-` plus the stable digest of verified `issuer + subject` (colon-free). Store verified issuer+subject and optional email as encrypted OAuth `props`.
- [x] Call `completeAuthorization` only after verification; userId, props, metadata, and approved scopes come from the validated transaction, never from callback parameters.
- [x] Run full `npm test`; exact-head CI 50382291526 passed 258/258 Node tests, Workers/Vitest, npm audit, syntax checks, and both Wrangler dry-runs. Staging smoke remained skipped.

### Task 5: Wire the single Worker while keeping Actor and Service Principal paths separate

**Files:**
- Modify: `cloud-engineering-connector/worker.js`
- Modify: `cloud-engineering-connector/index.js`
- Modify: `cloud-engineering-connector/identity/oauth-provider.js`
- Modify: `cloud-engineering-connector/test/worker.test.js`
- Modify: `cloud-engineering-connector/test/oauth-provider.test.js`

**Interfaces:**
- Consumes: Task 2's tenant-gated read tools, Task 3's verified Access identity, Task 4's authorization handlers.
- Produces: one Worker route table for `/authorize`, Access callback, OAuth protocol endpoints, and `/mcp`, with independent human and service authentication.

- [x] Add failing tests proving `/authorize` and callback are routed to the Access upstream handler, OAuth metadata/token routes remain provider-owned, and `/mcp` is protected.
- [x] Add failing tests proving a valid shared `MCP_AUTH_TOKEN` can only produce the existing Service Principal; it can never produce an OIDC Actor.
- [x] Add failing tests proving OAuth `ctx.props` is accepted only when issuer+subject re-derive the same Actor principal and the provider `ctx.auth.userId` equals the colon-free stable OAuth user ID.
- [x] Add failing tests for missing/tampered props, userId mismatch, request-body identity spoofing, header identity spoofing, and cross-tenant membership/policy denial before GitHub calls.
- [x] Run the pre-integration CI suite and confirm the expected route/Actor failures (CI run 50383052685). Subsequent failures were traced to test requests using a non-canonical resource host and missing the required deterministic client IP; fixtures were corrected without weakening assertions.
- [x] Implement the single-Worker route dispatch. `createOAuthProviderOptions` is the shared options factory used by the provider and exported OAuth helper integration.
- [x] Keep the service bearer authenticator and OAuth Actor authenticator as disjoint branches; no fallback occurs between failed/partial OIDC identity and Service Principal.
- [x] Reconstruct Actor identity from OAuth-protected props using the trusted authenticator adapter; compare both `ctx.auth.userId` and derived principal ID; then invoke Tenant Directory membership and policy checks.
- [x] Keep `create_change_pr` Service Principal-only; allow Actor `project_inspect` and `read_project_file` only after `project.read` authorization.
- [x] Preserve unauthenticated static guidance allowlist only: `engineering_standards`, `architecture_review`.
- [x] Run full `npm test` and `npm run check`; exact code-head CI 50383919513 passed 266/266 Node tests, Workers/Vitest, npm audit, syntax checks, and both Wrangler dry-runs. Staging smoke was skipped. `index.js` required no change because it already re-exports the default Worker; the configuration contract is documented in `cloud-engineering-connector/docs/access-oidc-configuration.md`.

### Task 6: Adversarial review and evidence ledger

**Files:**
- Create: `docs/security/2026-12-18-worker-access-oidc-integration-evidence.md`
- Modify: PR body / implementation handoff only after evidence is collected.

- [x] Add a traceability matrix from each security invariant to its test name, source file, commit, and CI run (`docs/security/2026-12-18-worker-access-oidc-integration-evidence.md`).
- [x] Run adversarial tests for state replay, nonce mismatch, PKCE downgrade, issuer/audience confusion, JWT algorithm/key confusion, JWKS redirect/oversize, missing optional email, forged Actor props, service-token-to-Actor confusion, cross-tenant reads, and GitHub-call-before-authorization. Added final Actor scope test: `mcp:write` and `offline_access` rejected; initial CI red (`50385243304`, 268/269) exposed production allowlist defect; corrected to `mcp:read` only and exact-head CI green (`50385473695`, 269/269).
- [x] PR-diff Gitleaks passed with 30 commits scanned and no leaks (`50385479004`); no Access secret, OAuth client secret, token, nonce, or verifier was added. Full-history scan reports 17 baseline findings outside PR diff; see evidence matrix.
- [x] Ran full-history Gitleaks without suppressions or necessity exceptions (`50385479004`): 10,255 commits, 17 baseline findings, malformed=0, truncated=0. This job remains failed on baseline findings; PR-diff scan passed. All 17 exact commit/path/line matches were manually reviewed and classified as documentation prose, rule fingerprints/regex definitions, public commit identifiers, or deterministic test fixtures/idempotency values; no production credential was identified. The scanner failure remains recorded as failure; no suppression or history rewrite was added.
- [x] PR #744 remains Draft/open; no PR merged, no Access app configured, no secret created, no deploy or Production change.
- [x] Supported/rejected/disputed/unknown outcomes and live activation gate recorded in the evidence matrix.

## Execution Order and Branch Hygiene

- Integration branch starts from `042e09bbc6c0e03985d6e281662c72f1fca63613` (the clean public-boundary + semver candidate base), not from PR #741's latest head, because that branch also contains unrelated Gitleaks-history exception commits.
- Selectively port PR #741's tenant-policy-gated Worker/test behavior; selectively bring PR #736's approved identity contract and optional-email principal change; selectively bring PR #737's Access verifier and tests. Do not merge the diverged PR branches wholesale.
- Keep the existing PRs #736, #737, #741, and dependency PRs open and Draft. The integration branch is a separate candidate until exact-head CI and adversarial review are complete.
- Each task is one atomic commit with its own red/green evidence. Stop if a test reveals a design contradiction; do not weaken the test or bypass the gate.
