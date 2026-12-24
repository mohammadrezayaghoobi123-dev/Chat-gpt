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
- Verify the ID-token signature with the platform Web Crypto API using the issuer's trusted JWKS. The implementation uses only RS256 with RSA keys of at least 2048 bits and exponent 65537; it does not implement a signature primitive. The current token-endpoint client authentication profile is client_secret_basic; unsupported advertised methods fail closed. JWT header and claims JSON are parsed with duplicate-member rejection, bounded byte sizes, strict base64url decoding, and a fixed algorithm allowlist. Validate `iss`, `aud`, `azp` when present/required, `sub`, `exp`, `iat`, `nonce`, `email`, and `email_verified === true`.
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
- appends an immutable issuance audit event containing the Grant digest and JTI, never the raw Grant or private key.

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

## 12. Executed implementation record (2026-12-24)

**Code candidate:** Chat-gpt PR #792, branch feat/oidc-human-principal-admission-grant-20261224, code-bearing exact head 9ebd2f1f79368459fb06e0e780246ced3c89f48a; first docs-only PR head 96214b9bfd39933579ddd7e69518a49bef799d49; latest verified docs-only PR head at this record 1a6032b61a66e79e824d2c97ca48eeff84646854, based on PR #788 exact head f690ec275be2b366dd376988f3f76fac59b974f0. PR #792 remains OPEN / DRAFT / UNMERGED.

**Implemented at source level:**
- OIDC authorization-code and callback handler using the pinned OAuth provider helpers; strict bounded discovery/JWKS/token fetch; S256 PKCE; nonce and browser-bound state; RS256 ID-token signature and claim validation; stable issuer+subject Principal.
- OAuth API handler accepts identity only from provider-authenticated props and verifies ctx.auth.userId matches the derived Principal. mcp:read and mcp:write are enforced; human PR creation still passes through TenantDirectory project policy. Shared bearer remains a service Principal.
- TenantDirectory has issueTaskAdmissionGrant and a scoped adapter. It accepts only oidc:v1: human Principal IDs, recomputes Task and idempotency digests, derives time from its own clock, signs a maximum-300-second Grant, rechecks Membership/Policy snapshot before appending an issuance audit event, and returns the raw Grant only to the caller. Audit stores Grant digest and JTI, not token bytes.
- A test issues a Grant from the real TenantDirectory Durable Object and sends the exact token through Runtime Worker to a Ledger stub. Runtime's current policy recheck is exercised; raw Grant is not embedded in the Orchestrator assertion. This test does not claim a live Ledger commit.

**Exact-head evidence:** Cloud Engineering Connector CI runs 51611341239 (head 96214) and 51611666744 (head 1a603) SUCCESS; each 255/255 tests, zero failures; npm audit zero vulnerabilities; JavaScript syntax checks and Wrangler dry-runs for connector, Staging config and private Runtime SUCCESS. Full History Secret Scan runs 51611341236 (head 96214) and 51611666766 (head 1a603) SUCCESS; latest baseline found no leaks; 11,743 reachable commits reconciled, 11,358 eligible commits scanned, and 268 merge-resolution scans completed (267 eligible, zero unsupported, zero unscanned). Allowlist necessity remains UNKNOWN / NOT RUN; no necessity PASS is claimed. Staging post-deploy smoke is SKIPPED.

**Not implemented / not proven:**
- Repository-wide source inspection found no production call site that issues the Grant and delivers it to Runtime. The Staging ORCHESTRATOR_RUNTIME service binding exists in configuration, but no current MCP Worker source call uses it. No new public Task-creation route or Scheduler role was invented. Production issuance/delivery therefore remains NOT IMPLEMENTED; the integration test is test-only.
- OIDC client credentials, TenantDirectory signing private key, Runtime TASK_ADMISSION_PUBLIC_KEYS, and Ledger ORCHESTRATOR_LEDGER_ADMISSION_VERIFY_PUBLIC_KEYS are not provisioned. No live OIDC login or authenticated Staging E2E is proven.
- TenantDirectory Durable Object and MCP ingress are hosted by the same Worker script. Cloudflare secrets are Worker-scoped, not per-DO-class isolated; a TenantDirectory signing secret would be technically accessible to all code in that Worker environment. The current implementation provides logical code-path ownership, not environment-level key isolation. Resolve this custody boundary before key provisioning: explicitly accept the trust model or move TenantDirectory behind a separately deployed Worker with isolated secrets.
- Supported OIDC profile is RS256 plus client_secret_basic; Client ID Metadata Documents were not exercised in this change. The Node test harness logged CIMD as disabled, while the Wrangler configuration includes global_fetch_strictly_public; no live CIMD behavior is claimed. The tested path uses a registered OAuth client. OIDC provider registration is not configured.
- Scheduler-originated Task admission policy remains unresolved. Cross-DO revocation race remains bounded, not eliminated.

**Classification:** PR792_OIDC_HUMAN_IDENTITY_SOURCE_IMPLEMENTED / TENANTDIRECTORY_GRANT_ISSUER_SOURCE_IMPLEMENTED / REAL_TENANTDIRECTORY_TO_RUNTIME_TEST_WITH_LEDGER_STUB_PASS / EXACT_HEAD_255_TESTS_PASS / NPM_AUDIT_ZERO_VULNERABILITIES / FULL_HISTORY_SCAN_PENDING / OIDC_AND_SIGNING_KEYS_NOT_PROVISIONED / WORKER_SCOPE_KEY_CUSTODY_NOT_ISOLATED / NO_PRODUCTION_TASK_CREATION_CALLER / NO_LIVE_STAGING_E2E / PR792_OPEN_DRAFT / NO_MAIN_OR_PRODUCTION_CHANGE.
