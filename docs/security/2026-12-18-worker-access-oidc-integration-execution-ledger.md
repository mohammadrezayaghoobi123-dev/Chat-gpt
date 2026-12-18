# Worker Access OIDC Integration — Execution Ledger

**Plan:** `docs/superpowers/plans/2026-12-18-worker-access-oidc-actor-integration.md`  
**Branch:** `integration/worker-access-oidc-actor-20261218`  
**Base:** `042e09bbc6c0e03985d6e281662c72f1fca63613`  
**Latest recorded head:** `02ba6cad65afb8d5deaa222c6dd1e3c698514042`  
**Execution mode:** isolated GitHub branch with GitHub Actions verification; no local worktree tool was available in this session.

## Global safety invariants

- No `main` or Production writes, merge, deployment, Cloudflare Access activation, secret creation, or live configuration changes.
- No Gitleaks suppression, allowlist, or historical necessity-manifest changes.
- Actor identity derives only from trusted OIDC `issuer + subject`; email is optional profile metadata.
- Shared `MCP_AUTH_TOKEN` remains a Service Principal credential and cannot become an Actor credential.
- Repository-backed reads require Tenant Directory membership and an exact `project.read` decision before the first GitHub request.
- Unknown/live integration status remains unknown; unit and CI tests do not establish live Access login.

## Task 1 — Approved identity contract and stable Actor principal

**Status:** COMPLETE

**Commits / evidence**
- Test-first commit: `083d0ad2284618b80d48a4aeceb0e89e609a52b5`
- Approved contract documents imported from PR #736:
  - `docs/security/2026-12-18-hybrid-identity-contract-v1.md`
  - `docs/security/2026-12-18-backend-h3-resource-enforcement-migration-plan.md`
- Implementation commit: `068ee2cad9cb611a90f29d96c2a7b9522f97f685`
- Final test commit: `7f16f7fe59ef0c895dafe40679b46a96876371d6`

**RED:** CI run `50379432785` failed exactly on the two new cases:
- OIDC issuer+subject with no email.
- OIDC issuer+subject with `emailVerified: false`.

The failure was `AUTHENTICATION_FAILED`; 221 tests passed and 2 failed. This established the pre-existing email requirement as the defect.

**GREEN:** Exact-head CI run `50379570761`:
- Node tests: 222 passed, 0 failed.
- Workers/Vitest: passed.
- `npm audit --audit-level=moderate`: passed.
- JavaScript syntax and Wrangler configuration checks: passed.
- Production and Staging Wrangler dry-runs: passed.
- Staging smoke: skipped; no live deployment claimed.

**Result:** Human Principal identity is derived from the stable `issuer + subject` pair. Email and email verification are not prerequisites for principal creation and are not used as authorization keys. Partial OIDC markers cannot fall through to the service-principal branch.

## Task 2 — Tenant Directory-gated repository reads

**Status:** COMPLETE

**Commits / evidence**
- Test-first Worker tests: `8e255cdd1b1e3ae7ae5d79bdfc392f29fa63fd2b`
- Deterministic Tenant Directory test fixture: `4c1d1f62c3ce607a0f098b77a11faf3dac1bafc2`
- Worker authorization implementation: `366adeaf15a0c8831fb5edc03cfdf3cd25c0c42e`
- Test harness alignment for the new scoped-read contract:
  - `05fd17d11ff4b4dc0eba636cd1c7e7560c83c8e0`
  - `c43263327a0971228d94001a38d9695d87e3111c`

**RED:** CI run `50379879525` failed on the un-gated integration base. The new tests established failures for missing selectors, membership denial, and policy-scope mismatch; repository reads had no tenant/project authorization boundary.

**Root-cause correction to test harness:** The first post-port CI run `50379969491` had 11 failures in pre-existing credential-matrix and upstream-error-redaction tests. The failing tests reached input validation without the newly required tenant/project selectors and Tenant Directory binding. The implementation path was not weakened. The fixtures were updated to supply a valid test tenant/project and a deterministic allow Directory, preserving the original assertions about GitHub credential forwarding and error redaction.

**GREEN:** Exact-head CI run `50380123414`:
- Node tests: 228 passed, 0 failed.
- Workers/Vitest: passed.
- `npm audit --audit-level=moderate`: passed.
- JavaScript syntax and Wrangler configuration checks: passed.
- Production and Staging Wrangler dry-runs: passed.
- Staging smoke: skipped; no live deployment claimed.

**Verified boundary**
- `project_inspect` and `read_project_file` require `tenant_id` and `project_id`.
- Tenant Directory active membership is resolved before project policy.
- `project.read` policy is evaluated against a canonical repository descriptor and the exact operation, branch, path, and ref.
- Denied membership, denied policy, missing selectors, and mismatched decision scope are rejected before any GitHub API request.
- Successful read responses include decision ID, policy version, policy scope epoch, and resource digest.
- `create_change_pr` remains Service Principal-only and uses the same Tenant Directory authorization helper.

**Branch hygiene:** PR #741's Worker and tests were selectively ported. No Gitleaks configuration, necessity manifest, historical scan orchestration, or suppression change was imported.

## Rulings

1. **OAuth library API wording:** The pinned `@cloudflare/workers-oauth-provider@1.4.0` source contains both the exported `getOAuthApi(options, env)` helper and an instance `OAuthProvider.getOAuthApi(env)` method. The plan's implication that no instance method exists is inaccurate. Continue using the exported helper as the explicit, immutable-options integration seam specified by the plan; do not claim the instance method is absent. **Cost if wrong:** minor API-choice divergence; the selected exported API is still an official v1.4.0 contract.
2. **Email claim conflict:** PR #737's historical Access decision note describes email as required in the upstream ID token, while the approved HIA contract and PR #736 principal contract define identity as `issuer + subject` and email as optional metadata. The identity contract governs principal construction. The Access callback must still validate issuer, subject, signature, audience, nonce, and time claims; any email-specific Access policy must not turn email into the stable principal key. **Cost if wrong:** if Access guarantees an email claim under the deployed OTP-only configuration, treating it as optional only relaxes profile completeness, not authentication or authorization.

## Task 3 — Access ID-token verifier aligned to issuer+subject identity

**Status:** COMPLETE

**Commits / evidence**
- Imported hardened verifier from PR #737: `ce0154641f93d2312c6adec8a3d18d8d7444ba7f`
- Imported verifier security suite: `3b0e5d54a9f39756e4ef3591482d6a0884e6012f`
- Optional-email failing tests: `950ba0dde7ace6e5695b187682690adee25bde1d`
- Verifier correction: `6fd9e7ee2774ae01bb02b9ac178bf328841a28b1`

**RED:** CI run `50380442738` failed exactly on four optional-email cases:
- no `email` and no `email_verified`;
- valid `email` without `email_verified`;
- malformed optional email;
- `email_verified: false`.

All four failed with `OIDC token rejected`; 244 tests passed and 4 failed.

**GREEN:** Exact-head CI run `50380555621`:
- Node tests: 248 passed, 0 failed.
- Workers/Vitest: passed.
- `npm audit --audit-level=moderate`: passed.
- JavaScript syntax and Wrangler configuration checks: passed.
- Production and Staging Wrangler dry-runs: passed.
- Staging smoke: skipped; no live deployment claimed.

**Metadata rule:** A valid email is retained as optional profile metadata. Missing or malformed email is omitted without invalidating issuer+subject. `email_verified` is retained only when it is a boolean; false is metadata, not an authentication failure. The verifier continues to enforce signature, issuer, subject, audience, nonce, `exp`, `iat`, optional `nbf`, RS256/ES256 allowlisting, multi-audience `azp`, bounded JWKS streaming (64 KiB), and `redirect: "error"`.

## Task 4 — Access SaaS OIDC upstream authorization transaction

**Status:** COMPLETE (code and automated verification; live Access configuration remains unverified)

**Commits / implementation**
- Added `identity/access-upstream.js`: explicit consent, browser-bound transactions, PKCE S256, bounded token response, explicit token endpoint client-auth method, ID-token verification, stable colon-free OAuth user ID, encrypted identity props.
- Updated `identity/oauth-provider.js`: shared provider-options factory, explicit `scopesSupported`, application-owned default handler, exported `getOAuthApi(options, env)` usage.
- Test suite: `test/access-upstream.test.js`.

**RED / integration debugging**
- CI run `50381273536` failed the new consent/callback route tests while the provider still had its unavailable `/authorize` handler.
- First implementation CI exposed that the test KV adapter did not implement the v1.4.0 `get(key, { type: "json" })` contract. The test fixture was corrected; production code was not weakened.
- A separate test verified the OAuth provider package's actual API contract and exposed that v1.4.0 has both an instance `OAuthProvider.getOAuthApi(env)` and exported `getOAuthApi(options, env)`; this integration deliberately uses the exported helper.

**GREEN:** Exact-head CI run `50382291526`:
- Node tests: 258 passed, 0 failed.
- Workers/Vitest: passed.
- `npm audit --audit-level=moderate`: passed.
- JavaScript syntax and Wrangler configuration checks: passed.
- Production and Staging Wrangler dry-runs: passed.
- Staging smoke: skipped; no live deployment claimed.

**Security behavior exercised**
- Missing Access config returns 503 with `Cache-Control: no-store`.
- Exact registered client redirect URI is validated before consent.
- OAuth client consent is explicit; deny redirects only to the stored registered URI.
- Nonce and PKCE verifier are held in the OAuth provider's encrypted, browser-bound, single-use upstream transaction; state replay and cookie mismatch fail.
- Authorization URL uses configured endpoint/client/callback, `openid email`, random nonce, and PKCE S256.
- Callback rejects OAuth errors, missing code, replayed/mismatched state, malformed transaction data, and missing ID token before authorization completion.
- Both explicitly configured token endpoint methods are tested: `client_secret_post` and `client_secret_basic`; there is no default method.
- Valid callback test signs an RS256 ID token and verifies the token exchange, issuer, audience, nonce, JWKS, and redirect back to the registered client.
- OAuth user ID is `oidc-v1-<sha256>`, with issuer+subject and optional email stored in encrypted OAuth props; `completeAuthorization` is called only after ID-token verification.

**Configuration boundary:** The code requires explicit `ACCESS_OIDC_TOKEN_AUTH_METHOD` and exact Access issuer/authorization/token/JWKS/client/callback configuration. The actual method and endpoints from a live Access SaaS application have not been supplied or verified. No Access app, client secret, KV binding, or Cloudflare configuration was changed.

## Task 5 — Single Worker routing and Actor / Service Principal separation

**Status:** COMPLETE (code and automated verification; live Access configuration remains gated)

**Commits / implementation**
- Canonical shared OIDC identity derivation: `f4c9a38d6231353358cf5c0f523089e8b206d717`
- Access callback uses the same canonical derivation: `16e38ba99c60f9da79d1a08586043446a8817c7f`
- Single Worker OAuth routing and distinct auth branches: `84fb168a85a26edac06b601f2bc7cfe157dc02e2`
- Test harness canonical resource host and rate-limit client identity fixes: `62504f7d836062722e9f1ddfae5d1b9f701b385b`, `ec0fc1546d07dffedecd3131de1931713f8c3323`
- Additional isolation tests: `3d4c108509e161ae588a449064ced76837c3a75c`
- Access configuration contract: `cloud-engineering-connector/docs/access-oidc-configuration.md` (commit `b67d2a9ef78a0e072dc9fa33e29fc2284a1022c4`)

**RED / fixture findings**
- CI run `50383052685` established the missing single-Worker OAuth route and Actor context boundary.
- The first integrated tests used a request host different from the canonical OAuth resource; the OAuth provider correctly rejected the audience. Tests were corrected to target the exact resource URL.
- The next run exposed a missing deterministic `cf-connecting-ip` in the new test helper; the rate limiter correctly failed closed. The helper was corrected. Production rate limiting was not weakened.

**GREEN:** Exact code-head CI run `50383919513`:
- Node tests: 266 passed, 0 failed.
- Workers/Vitest: passed.
- `npm audit --audit-level=moderate`: passed.
- JavaScript syntax and Wrangler configuration checks: passed.
- Production and Staging Wrangler dry-runs: passed.
- Staging smoke: skipped; no live deployment claimed.

**Verified boundary**
- One Worker dispatches OAuth metadata, token/revocation endpoints, `/authorize`, Access callback, and protected `/mcp` through the OAuth provider.
- The existing shared bearer path is an explicit separate Service Principal branch; forged OAuth context passed alongside the shared bearer is ignored.
- OAuth Actor identity is reconstructed only from protected OAuth `ctx.props`; `ctx.auth.userId` and the re-derived canonical principal ID must match.
- The shared service secret is not required for OAuth Actor access; Actor access works without `MCP_AUTH_TOKEN`.
- Partial OAuth issuer/resource configuration fails closed; no fallback to the old bearer path occurs.
- Actor reads require `mcp:read`, trusted issuer+subject, active Tenant Directory membership, and `project.read` policy before GitHub calls.
- Missing/tampered props, userId mismatch, body/header identity spoofing, membership denial, and policy denial are rejected before GitHub calls.
- `create_change_pr` is Service Principal-only, even when Actor has a valid OAuth token and GitHub write credentials are present.
- Public unauthenticated static allowlist remains only `engineering_standards` and `architecture_review`.

**Repository/config findings**
- `index.js` needed no modification: it already exports the default Worker and Durable Object classes.
- `wrangler.toml` already contains Production and Staging `OAUTH_KV`, `OAUTH_ISSUER`, and `MCP_RESOURCE_URL` bindings/vars.
- Access-specific variables and `ACCESS_OIDC_CLIENT_SECRET` are not configured. `/authorize` and callback therefore return fail-closed 503 until exact Access app values are supplied.
- No live Access application, secrets, KV bindings, Cloudflare settings, or deployments were changed.

## Remaining tasks

- Task 3: Align the Access ID-token verifier with the approved optional-email identity contract.
- Task 4: Implement the Access SaaS OIDC upstream authorization transaction.
- Task 5: Wire the Worker routes while preserving Actor / Service Principal separation.
- Task 6: Adversarial review and final evidence matrix.

No claim of live Access activation, live end-to-end sign-in, or production readiness is made.
