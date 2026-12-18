# Cloudflare Access SaaS OIDC — Worker Configuration Contract

**Status:** configuration specification only. No Access application, secret, Cloudflare setting, or deployment was changed by this integration work.

## Worker endpoints

The connector's OAuth authorization server is already configured in `wrangler.toml`:

- Production issuer: `https://chat-gpt111.mohammadrezayaghoobi123.workers.dev`
- Production protected resource: `https://chat-gpt111.mohammadrezayaghoobi123.workers.dev/mcp`
- Production Access callback: `https://chat-gpt111.mohammadrezayaghoobi123.workers.dev/oauth/access/callback`
- Staging issuer: `https://chat-gpt111-staging.mohammadrezayaghoobi123.workers.dev`
- Staging protected resource: `https://chat-gpt111-staging.mohammadrezayaghoobi123.workers.dev/mcp`
- Staging Access callback: `https://chat-gpt111-staging.mohammadrezayaghoobi123.workers.dev/oauth/access/callback`

The existing `OAUTH_KV` bindings are present in both Wrangler environments. The Worker routes OAuth metadata, token/revocation endpoints, `/authorize`, the Access callback, and `/mcp` through the same OAuth provider. The existing shared `MCP_AUTH_TOKEN` remains a separate Service Principal credential.

## Access application requirements

Create/configure the Access SaaS OIDC application separately for Production and Staging:

1. Use the approved **Email One-time PIN** login method as the sole identity provider for v1.
2. Keep the application deny-by-default and configure only the intended Access allow policy. Do not broaden the policy to all users as a convenience.
3. Register the exact callback URI listed above for the corresponding environment.
4. Request the `openid email` scopes. The email claim is optional profile metadata for this connector; it is not the Actor key or an authorization input.
5. Obtain the exact issuer, authorization endpoint, token endpoint, JWKS URI, client ID, client secret, and token endpoint client-authentication method from the Access application configuration/discovery metadata.

Do not infer endpoint paths or choose a client-authentication method from convention.

## Required Worker bindings / variables

The application requires these non-secret variables in each environment:

| Variable | Required value |
|---|---|
| `ACCESS_OIDC_ISSUER` | Exact HTTPS issuer from this Access OIDC application |
| `ACCESS_OIDC_AUTHORIZATION_ENDPOINT` | Exact HTTPS authorization endpoint |
| `ACCESS_OIDC_TOKEN_ENDPOINT` | Exact HTTPS token endpoint |
| `ACCESS_OIDC_JWKS_URI` | Exact HTTPS JWKS URI |
| `ACCESS_OIDC_CLIENT_ID` | Exact client ID |
| `ACCESS_OIDC_TOKEN_AUTH_METHOD` | Exactly `client_secret_basic` or `client_secret_post`, matching the app's advertised/configured method |
| `ACCESS_OIDC_CALLBACK_URI` | Exact Worker callback URI listed above |

The following must be stored as a Worker secret, never committed to source control:

- `ACCESS_OIDC_CLIENT_SECRET`

The Worker fails closed with HTTP 503 and `Cache-Control: no-store` when these values are absent or inconsistent. It rejects non-HTTPS endpoints, endpoint origins that differ from the issuer, and a callback URI that differs from the exact Worker issuer callback.

## Token exchange method

The implementation supports both `client_secret_basic` and `client_secret_post`, but has no default. Set `ACCESS_OIDC_TOKEN_AUTH_METHOD` only after verifying the Access application's discovery/configuration value. Production and Staging may use separate application credentials and may advertise different methods; configure each environment independently.

## Security invariants

- Authorization code flow with PKCE S256 and a cryptographically random nonce.
- Browser-bound, single-use upstream state stored through Workers OAuth Provider transaction helpers.
- Token endpoint requests use HTTPS, bounded JSON responses, and `redirect: "error"`.
- ID tokens are validated for signature, exact issuer, audience, nonce, subject, and time claims.
- OAuth `userId` is a colon-free stable digest of issuer+subject; encrypted OAuth props retain issuer+subject and optional email metadata.
- The Worker re-derives the Actor principal and compares both the protected `ctx.props.principalId` and `ctx.auth.userId` before authorizing any repository read.
- Actor repository reads require Tenant Directory membership and `project.read`; Actor write operations remain denied. `create_change_pr` remains Service Principal-only.
- Shared `MCP_AUTH_TOKEN` is never mapped to an Actor.

## Activation gate

This document does not assert that Access OIDC is configured or live. Before any deployment, the exact discovery metadata, app callback registration, token endpoint auth method, environment variables, and secret must be supplied and reviewed. Then run a staging-only end-to-end sign-in and authorization test. No Production activation is implied.
