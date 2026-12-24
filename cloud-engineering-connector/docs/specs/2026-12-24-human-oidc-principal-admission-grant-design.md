# Human OIDC Identity and TenantDirectory Task Admission Grant — Design v1

**Status:** USER APPROVED — IMPLEMENTATION AUTHORIZED  
**Date:** 2026-12-24  
**Base:** PR #788 exact head `f690ec275be2b366dd376988f3f76fac59b974f0`  
**Scope:** `cloud-engineering-connector` identity, TenantDirectory, and Runtime→Ledger Task Admission boundary.

## 1. Decision

Implement a provider-agnostic OpenID Connect (OIDC) relying-party flow using the already pinned `@cloudflare/workers-oauth-provider` 1.4.0 helpers for MCP authorization-code state, browser binding, consent, and PKCE. The configured OIDC issuer authenticates the human. The connector derives an opaque stable Principal ID from the exact issuer and subject; client-supplied `principalId` is never an identity source.

TenantDirectory remains the policy authority and sole Task Admission Grant issuer. It signs a short-lived Ed25519 Grant from an authenticated Principal and a current membership/policy snapshot. The existing Runtime independently verifies the Grant and rechecks current TenantDirectory policy before calling Ledger. Ledger PR #788 independently verifies the original Grant again and atomically consumes its JTI with Task, Receipt, and Audit.

The existing shared MCP bearer remains a distinct service Principal for compatibility. It is never upgraded or relabeled as a human identity.

## 2. Observed repository facts

- `identity/tenant-context.js` already exposes `resolvePrincipal`, `resolveTenantContext`, and `authorizeProjectAction`. Its OIDC identity branch hashes the exact issuer+subject pair and requires verified email.
- `identity/oauth-provider.js` constructs the pinned Cloudflare OAuth provider, but its current `/authorize` handler deliberately returns 503. It does not yet authenticate users.
- The main `worker.js` currently authenticates `MCP_AUTH_TOKEN` as `service:shared-mcp-bearer`; the request body is not an authenticated user identity source.
- `identity/tenant-directory.js` has authoritative membership/policy reads and policy epochs, but no Task Admission Grant issuance method.
- `identity/tenant-directory-adapter.js` exposes membership and authorization adapters, but no admission-grant issuer adapter.
- `orchestrator-runtime/worker.js` requires `admissionGrant`, validates it against `TASK_ADMISSION_PUBLIC_KEYS`, and rechecks the exact `task.create` policy before Ledger admission.
- PR #788 adds independent Ledger-side signature verification and transient Grant forwarding into Ledger `createTask`; its description explicitly records that the TenantDirectory issuer path is missing.
- OAuth provider library documentation states that the application owns `/authorize`; its helpers provide `parseAuthRequest`, consent, `beginUpstream`, `finishUpstream`, and `completeAuthorization`. The library is not itself an identity provider.

## 3. Trust boundaries and data flow

1. **MCP client → OAuth authorization server:** The provider validates the client, exact redirect URI, response type, resource, and PKCE. Consent is per client and bound to the browser. The application then redirects to the configured OIDC issuer.
2. **OIDC issuer → callback:** The callback validates one-time state and browser binding via `finishUpstream`, exchanges the code using the stored PKCE verifier, and verifies the ID token signature and claims against the configured issuer's discovered JWKS.
3. **Identity → OAuth grant:** Require exact issuer, non-empty subject, audience/client ID, nonce, valid issued/expiry times, supported signing algorithm, and verified email. Derive the stable Principal ID with `resolvePrincipal`. Store only the minimal identity claims needed by the resource handler in OAuth-provider encrypted `props`; never store upstream access/refresh tokens unless a separate feature explicitly requires them.
4. **OAuth access token → MCP Worker:** The OAuth provider validates the resource-bound access token before invoking the API handler. The API handler obtains identity only from provider-authenticated `ctx.props`, never from JSON-RPC arguments or arbitrary headers. Scope checks distinguish read from write operations.
5. **Authenticated Principal → TenantDirectory:** The Worker resolves membership and project policy using the opaque Principal ID. Tenant/project selectors choose scope but do not prove membership.
6. **TenantDirectory → Grant:** TenantDirectory rechecks the active membership and `task.create` policy, binds the resulting membership/policy snapshot to the Task digests, and signs a Grant using its own Ed25519 private-key ring. The Grant is short-lived (maximum 300 seconds), single-purpose, audience-bound to Runtime/Ledger, and carries a unique JTI.
7. **Runtime → Ledger:** Runtime receives the original Grant only as a transient `createTask` argument, verifies the Grant and current policy, then forwards it privately to Ledger. Ledger independently verifies signature and claim binding and atomically consumes JTI with Task, Admission receipt, and Audit.

## 4. OIDC protocol and validation

- Configuration is runtime-only: `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `OIDC_ALLOWED_ENDPOINT_ORIGINS`, `OAUTH_ISSUER`, and `MCP_RESOURCE_URL`. Existing `OAUTH_KV` remains required for provider state and grants.
- Discovery is fetched only from the configured canonical HTTPS issuer. The returned `issuer` must exactly equal the configured issuer. Authorization, token, and JWKS endpoints must use HTTPS and an explicitly configured origin allowlist; redirects are refused and network/body limits are enforced.
- Use the OIDC authorization-code flow with S256 PKCE, a cryptographically random nonce, and the OAuth provider's one-time browser-bound state. No implicit flow or password grant.
- Verify the ID-token signature with the platform Web Crypto API using the issuer's trusted JWKS. The implementation uses only RS256 with RSA keys of at least 2048 bits and exponent 65537; it does not implement a signature primitive. JWT header and claims JSON are parsed with duplicate-member rejection, bounded byte sizes, strict base64url decoding, and a fixed algorithm allowlist. Validate `iss`, `aud`, `azp` when present/required, `sub`, `exp`, `iat`, `nonce`, `email`, and `email_verified === true`.
- Do not trust decoded JWT claims until signature verification succeeds. Do not follow discovery, JWKS, or token endpoint redirects. Do not expose upstream tokens, authorization codes, client secret, nonce, verifier, or raw ID token in logs, errors, MCP props, Task, Receipt, or Audit.
- Missing or invalid OIDC configuration fails closed. There is no fallback from an OIDC failure to the shared bearer or to a caller-supplied Principal.

## 5. TenantDirectory Grant issuer

Add a narrowly scoped `issueTaskAdmissionGrant(input)` operation to TenantDirectory and a matching adapter. It accepts only the authenticated Principal ID and the exact Task binding material required by the existing Grant contract: tenant, project, Task projection, idempotency key, input hash, and expected membership version. TenantDirectory derives the issuance timestamp from its own clock; caller-supplied timestamps are rejected.

TenantDirectory:
- re-reads the active Membership and current `task.create` policy through its authoritative storage transaction;
- returns a generic deny for missing, inactive, stale, or mismatched membership/policy;
- binds the current membership ID/version, policy scope epoch, policy rule version/resource digest, and decision ID;
- generates admission ID, unpredictable JTI, and issuance timestamp server-side;
- signs with `TENANT_DIRECTORY_ADMISSION_SIGNING_PRIVATE_KEYS` and `TENANT_DIRECTORY_ADMISSION_ACTIVE_KID`;
- caps lifetime at 300 seconds and returns the original Grant only to the trusted caller;
- never persists the raw Grant or private key.

Signing-key material is independent of Orchestrator assertion keys and Ledger verification keys. Public-key distribution to Runtime and Ledger is a separate, explicitly authorized Staging configuration operation; this implementation must not provision secrets or mutate bindings.

## 6. Atomicity and revocation semantics

- TenantDirectory's policy snapshot and local reads are transactionally consistent inside its own Durable Object.
- Cryptographic signing occurs outside `transactionSync`; no asynchronous crypto is placed inside a synchronous SQLite transaction.
- Cross-Durable-Object atomicity is not claimed. Runtime performs a second policy/membership check immediately before Ledger admission. Ledger's own transaction remains the atomic boundary for Task, Receipt, Audit, and JTI consumption.
- A policy change can still race after Runtime's recheck and before Ledger commit. The Grant's short expiry and signed policy epoch bound the stale authorization window but do not eliminate it. The residual race remains explicitly documented until a cross-DO authority protocol is separately designed.

## 7. Compatibility and scope boundaries

- Preserve the existing shared bearer as `service:shared-mcp-bearer`; it is not a human Principal and must not mint human Task Admission Grants.
- Preserve existing public-read-only behavior and fail-closed checks.
- Do not impose a new Scheduler-wide admission gate or change direct Scheduler-originated Task policy in this phase. That remains an explicit unresolved policy decision.
- Do not change schemas, deploy, provision keys, edit Worker bindings, or alter Main/Production.
- No merge, deploy, force-push, or history rewrite. All code changes remain on a feature branch and Draft PR.

## 8. Required tests

### OIDC and MCP identity
- Valid signed ID token creates the stable issuer+subject Principal and stores only minimal identity claims.
- Invalid signature, wrong issuer/audience/nonce, expired/future token, missing subject, unverified email, unsupported algorithm, unknown key, discovery mismatch, disallowed endpoint origin, redirect response, oversized response, and network timeout all fail closed.
- Authorization state replay, missing browser-binding cookie, wrong state, and missing PKCE verifier are rejected.
- Caller-supplied `principalId` in JSON-RPC arguments or headers cannot change the Principal.
- OAuth access token reaches MCP handler with identity only from authenticated `ctx.props`; shared bearer remains service type.
- Read/write scopes are enforced at the tool boundary; a read-only token cannot call `create_change_pr`.

### TenantDirectory issuer
- Grant is issued only for active membership and an exact `task.create` allow decision.
- Membership version, policy epoch/rule version/resource digest/decision ID, tenant/project/task/digests, audience, issuer, expiry, and JTI are bound exactly.
- Missing/invalid signing key, stale membership, deny/default-deny, mismatched digest, invalid timestamp, or malformed input fails closed.
- Two issued Grants receive distinct JTIs; raw Grant/private key never enters durable storage or audit records.
- Rotation accepts the configured active key only and does not silently trust unknown key IDs.

### Runtime and Ledger
- Runtime accepts the exact original Grant and rejects missing, tampered, wrong-tenant, wrong-project, wrong-task, wrong-digest, wrong-audience, expired, or replayed Grants.
- Runtime's current-policy recheck rejects changed membership or policy snapshot.
- Ledger independently rejects a forged Grant even with a valid Orchestrator assertion.
- Replay of the same Grant cannot create a second Task; Task/Receipt/Audit/JTI effects remain atomic.
- Existing exact committed retry behavior remains unchanged.

## 9. Rollback and release

Rollback is a code revert on the feature branch only; no production rollback action is authorized or needed because this work does not deploy. Keep OIDC endpoints unavailable (503) unless every required configuration item is present and validated. Keep Grant issuance unavailable until private signing key configuration is present. Public key provisioning and live Staging E2E require separate explicit authorization after code review and CI.

## 10. Explicit unresolved items

- The concrete OIDC provider and its issuer/client registration are operator configuration, not assumed by this implementation.
- No OIDC client credentials or TenantDirectory signing keys are currently provisioned in this change.
- Public-key provisioning to Runtime and Ledger and authenticated Staging E2E are separate approvals.
- Whether Scheduler-originated Tasks outside the authenticated MCP path require a human TenantDirectory Grant remains undecided.
- The cross-DO revocation race remains bounded, not eliminated.
- Any Task creation call site outside the inspected Runtime path must be discovered and proven before claiming end-to-end issuance/delivery.

## 11. Acceptance states

A source/CI implementation may be marked **implemented at exact commit** only after exact-head tests pass. OIDC sign-in is **live-proven** only after approved issuer configuration and authenticated Staging browser/OIDC E2E. Task Admission is **end-to-end-proven** only after a real authenticated Principal receives a TenantDirectory-signed Grant, Runtime verifies and forwards the exact token, Ledger independently verifies it, and replay/atomicity tests pass. No missing evidence is a pass.
