# Decision Record: Cloudflare Access SaaS OIDC for Human Identity

**Date:** 2026-12-18  
**Status:** Architecture approved; implementation blocked on Access account activation and runtime configuration  
**Repository:** `mohammadrezayaghoobi123-dev/Chat-gpt`  
**Base snapshot:** `c17d5385a62d2d1ea3be7ff7577b52be7ffafb8b`  
**Decision owner:** Repository owner approval recorded in the associated engineering conversation

## Decision

Use **Cloudflare Access for SaaS with OIDC** as the upstream human identity provider for the Cloud Engineering MCP connector. The only approved interactive sign-in method for the first implementation is **Cloudflare Access One-time PIN (email OTP)**.

Use the existing pinned `@cloudflare/workers-oauth-provider@1.4.0` package as the MCP-facing OAuth 2.1 authorization server. The connector remains the OAuth client of the Access SaaS OIDC application; it must not confuse the upstream Access OIDC grant with the downstream MCP OAuth grant.

## Identity and authorization invariants

1. A human principal is derived only from a successfully validated Access OIDC ID token and the exact `iss + sub` pair. Email is profile data, never the principal key.
2. The exact issuer and client audience must come from the created Access SaaS application and its OIDC discovery document. Do not substitute the account-wide Access issuer or a generic team-domain issuer.
3. Validate the ID-token signature against the configured issuer's JWKS; require an allowed signing algorithm, exact issuer, exact client audience, expiry, issued-at bounds, nonce, and non-empty subject and email.
4. Cloudflare's documented Access SaaS OIDC claims include a unique `sub` under `openid` and an email under `email`. Do **not** assume an `email_verified` claim exists. The internal `emailVerified: true` assertion is permitted only after configuration evidence proves the SaaS application permits the One-time PIN identity provider and excludes other login providers for this app. If that condition cannot be established, reject the login.
5. The Access SaaS application must have an explicit allow policy and an `allowed_idps` configuration restricted to the approved One-time PIN identity-provider ID. Merely enabling OTP at account level is insufficient.
6. Downstream MCP OAuth authorization-code flow must retain PKCE S256, state, exact redirect URI validation, consent, token audience binding, refresh-token rotation, and revocation as provided by the pinned OAuth library.
7. Successful authentication does not create Tenant membership. The existing Tenant Directory remains the sole authority for active membership and project/action/resource authorization. Missing, inactive, mismatched, or unavailable policy is deny.
8. `service:shared-mcp-bearer` remains a service principal only. It must never be upgraded, mapped, or interpreted as a human principal.
9. No credentials, ID tokens, authorization codes, OTPs, cookies, or raw claims may be committed or logged.

## Cross-component principal identifier boundary

The current `tenant-context.js` produces human principal IDs with the versioned prefix `oidc:v1:`. The pinned `@cloudflare/workers-oauth-provider@1.4.0` rejects OAuth `userId` values containing a colon. Therefore, the future authorization callback must **not** pass the Tenant Directory principal ID directly to `completeAuthorization()`.

Instead:
- Derive a separate stable OAuth storage `userId` such as `oidc-v1-<sha256>` (no colon, no email, no raw subject).
- Store only the validated `issuer`, `subject`, `email`, and `emailVerified` identity claims in OAuth Provider `props` (the provider encrypts props).
- At the MCP resource boundary, reconstruct the trusted human Principal through the existing `resolvePrincipal` path from those provider-validated props. Do not accept client-supplied identity headers.
- Never map this human principal to `service:shared-mcp-bearer`. Existing service-only write tools remain service-only until an independent project/action authorization contract explicitly permits a human principal.

## Required Access OIDC configuration

Create a dedicated Access SaaS application for the connector with:

- OIDC authentication type.
- Redirect URI equal to the connector's implemented Access callback endpoint.
- Scopes `openid email profile`.
- One-time PIN as the only allowed identity provider for this application.
- An explicit Access allow policy limited to the intended email identities.
- A confidential client secret stored only as a Cloudflare Worker secret.
- OIDC issuer, authorization endpoint, token endpoint, and JWKS URI taken from the application's discovery document:
  `https://<team>.cloudflareaccess.com/cdn-cgi/access/sso/oidc/<client-id>/.well-known/openid-configuration`.

The current repository's Wrangler configuration already declares the canonical production issuer as `https://chat-gpt111.mohammadrezayaghoobi123.workers.dev` and the protected resource as `https://chat-gpt111.mohammadrezayaghoobi123.workers.dev/mcp`; Staging uses the corresponding `chat-gpt111-staging` hostname. These are source-config values, not proof that the deployed Worker has matching bindings. The callback URI must be fixed in code before creating the SaaS application; the current implementation target is `/oauth/access/callback`, subject to exact route tests. The Access issuer, client ID, identity-provider ID, and secret must be taken from the created app and its discovery document. Do not invent placeholders as live values.

## Live prerequisite check (2026-12-18)

A read-only Cloudflare API request to list Access applications for the connected account returned HTTP 403 with `access.api.error.not_enabled: Access is not enabled`.

A live read-only Worker architecture inspection of `chat-gpt111` on 2026-12-18 found no deployed OAuth KV or Durable Object binding; only the rate-limit resource binding was present. The Worker has its workers.dev hostname, but its deployed version is older than the current source configuration. Thus the source Wrangler declaration of `OAUTH_KV` is not proof of a live binding.

Therefore, the account currently provides no evidence that Access is enabled, that a One-time PIN identity provider exists, that a SaaS OIDC application/policy is configured, or that the deployed Worker has the OAuth KV storage required by the provider. This is an implementation blocker, not a reason to weaken validation.

## Implementation sequence

1. Confirm the canonical connector hostname and exact callback route from the current Worker routing configuration.
2. Enable Cloudflare Access in the account through its supported setup flow.
3. Create or verify the One-time PIN identity provider; record its opaque ID.
4. Create the SaaS OIDC application with only that identity provider allowed; configure its callback, scopes, and explicit allow policy.
5. Retrieve and pin the discovery document's issuer and endpoints as runtime configuration; store the client secret only in Worker secret storage.
6. Implement and test the upstream OIDC authorization-code callback, including state, nonce, PKCE S256 where supported/configured, token exchange, JWKS signature verification, exact issuer/audience checks, time bounds, and replay rejection.
7. Feed only validated claims into the existing `resolvePrincipal` OIDC path. Do not rewrite Tenant Directory or its authorization model without a demonstrated contract defect.
8. Wire the OAuth provider's application-owned `/authorize` handler using the v1.4 helper API (`parseAuthRequest`, `beginUpstream`, `finishUpstream`, consent helpers, and `completeAuthorization`) after validating the exact installed API.
9. Add Worker-level tests proving that no token, invalid token, wrong audience, forged email/header, unapproved identity provider, missing membership, inactive membership, or policy outage cannot reach a side effect.
10. Run Node tests, Workers/Vitest tests, dependency audit, and Wrangler dry-run on the exact PR head. Client interoperability and staging remain separate acceptance gates.

## Scope and safety

- Work only on an isolated feature branch and a Draft PR targeting `main`.
- Do not merge, deploy, provision Cloudflare resources, enable Access, mutate secrets, or change Main/Production as part of this code-only phase.
- Do not mark the identity path operational until the Access application and policy are independently inspected and the exact runtime flow passes.
- Any unknown issuer, hostname, IDP policy, key, audience, claim, or binding remains **UNKNOWN** and fails closed.

## Rejected shortcuts

- Treating the shared MCP bearer as a human login.
- Using email as the immutable principal identifier.
- Accepting client-supplied identity headers or tenant/project selectors as proof.
- Assuming an `email_verified` claim without checking the actual Access OIDC discovery/ID-token behavior.
- Treating OAuth provider metadata endpoints as proof that interactive login works.
- Treating source code or Wrangler declarations as proof of live Cloudflare configuration.
- Deploying or merging merely because unit tests pass.


## Dependency security stack — 2026-12-18

This Draft PR is now stacked on dependency-only PR #739 (base branch fix/semver-redos-7.8.6-20261218, exact base head 4bceae5167d16b3992862d740c440f830d555246). PR #739 changes the transitive semver lockfile resolution from 7.8.5 to patched 7.8.6 and its Cloud Engineering Connector CI passed. This avoids duplicating the lockfile change in the OIDC branch.

The previous OIDC head's connector CI failed at the moderate npm audit gate because of the semver advisory. A new exact-head CI run after this base change is required before claiming that blocker is cleared. The repository-wide full-history Gitleaks gate remains a separate blocker; PR #739's full-history scan failed on historical findings, and no allowlist/suppression is authorized here.

This is branch stacking only. No dependency PR was merged, no Main/Production change was made, and no OIDC runtime, Access application, secret, or Worker deployment was changed.
