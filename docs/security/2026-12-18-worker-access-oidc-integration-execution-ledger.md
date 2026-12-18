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

## Remaining tasks

- Task 3: Align the Access ID-token verifier with the approved optional-email identity contract.
- Task 4: Implement the Access SaaS OIDC upstream authorization transaction.
- Task 5: Wire the Worker routes while preserving Actor / Service Principal separation.
- Task 6: Adversarial review and final evidence matrix.

No claim of live Access activation, live end-to-end sign-in, or production readiness is made.
