# Human OIDC Identity and TenantDirectory Admission Grant Implementation Plan

> **For agentic workers:** Use the host's available task-by-task implementation workflow. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a fail-closed, provider-agnostic OIDC human identity path and a TenantDirectory-owned Ed25519 Task Admission Grant issuer that feeds the existing independently verifying Runtime and Ledger boundaries.

**Architecture:** The pinned Cloudflare OAuth provider owns MCP authorization-code validation, browser-bound consent/state, and resource-bound access tokens. A configured OIDC issuer authenticates the human; a maintained JOSE library verifies ID tokens; the Worker derives an opaque Principal from issuer+subject. TenantDirectory then signs a short-lived Grant from current membership/policy state, and the existing Runtime/Ledger chain verifies it independently.

**Tech Stack:** JavaScript ES modules, Cloudflare Workers, Durable Objects/SQLite, `@cloudflare/workers-oauth-provider@1.4.0`, Web Crypto with strict bounded JWT parsing, Node test runner, Vitest/Cloudflare Workers test plugin, Wrangler dry-run.

## Global Constraints

- All changes are based on PR #788 exact head `f690ec275be2b366dd376988f3f76fac59b974f0` and remain on a feature branch with a Draft PR.
- Never write Main/default or Production; never merge, deploy, force-push, or rewrite history.
- Do not provision secrets, edit Cloudflare bindings, mutate namespaces, or change environment values.
- No caller-supplied `principalId` is trusted. Human identity comes only from a verified OIDC ID token and authenticated OAuth-provider `ctx.props`.
- The existing shared bearer remains a service Principal, never a human identity.
- Missing configuration, issuer errors, invalid signatures/claims, missing keys, policy denial, or ambiguous identity all fail closed.
- Do not add a Scheduler-wide admission gate or silently decide the separate Scheduler-originated Task policy.
- Cross-Durable-Object atomicity is not claimed. Keep Runtime recheck and Ledger transaction semantics intact.
- Never claim live OIDC, live key provisioning, or authenticated Staging E2E without actual approved configuration and execution evidence.

---

### Task 1: Provider-agnostic OIDC authentication and trusted MCP Principal propagation

**Files:**
- Create: `cloud-engineering-connector/identity/oidc-authentication.js`
- Create: `cloud-engineering-connector/identity/oauth-authorization-handler.js`
- Create: `cloud-engineering-connector/test/oidc-authentication.test.js`
- Modify: `cloud-engineering-connector/identity/oauth-provider.js`
- Modify: `cloud-engineering-connector/worker.js`
- Modify: `cloud-engineering-connector/test/oauth-provider.test.js`
- Modify: `cloud-engineering-connector/test/worker.test.js`

**Interfaces:**
- OIDC adapter consumes configured issuer/client ID/client secret/allowed endpoint origins and an injectable fetch implementation for deterministic tests.
- OIDC adapter produces a verified identity object containing only `issuer`, `subject`, `email`, and `emailVerified: true`.
- Authorization handler consumes OAuth provider helpers (`parseAuthRequest`, `beginConsent`, `approveConsent`, `denyConsent`, `beginUpstream`, `finishUpstream`, `completeAuthorization`) and returns only safe redirects or local errors.
- OAuth resource handler consumes identity from provider-authenticated `ctx.props` and scope from `ctx.auth`; it does not read identity from the request body or arbitrary headers.

- [x] **Step 1: Add focused OIDC and identity-boundary tests**

Cover valid ID token; wrong signature; wrong issuer/audience/nonce; expired/future token; missing subject; unverified email; unsupported algorithm; unknown `kid`; discovery issuer mismatch; disallowed endpoint origin; redirect response; oversized body; timeout; state replay; wrong browser binding; and PKCE verifier mismatch. Add Worker tests proving a body/header `principalId` cannot override provider identity, OIDC tokens produce a human Principal, and the legacy shared bearer remains a service Principal.

- [ ] **Step 2: Verify red**

Run: `npm run test:node -- --test-name-pattern="OIDC|OAuth|Principal|identity"`

Expected: focused tests fail only because the OIDC verifier/authorization handler and trusted `ctx.props` path do not yet exist.

- [x] **Step 3: Implement OIDC discovery, code exchange, ID-token verification, and authorization handler**

Use platform Web Crypto for RS256 signature verification; no custom signature primitive is implemented. The current token-endpoint client authentication profile is client_secret_basic; other methods fail closed. Require canonical HTTPS issuer, exact discovery issuer match, explicit HTTPS endpoint-origin allowlist, no redirects, bounded network time/body, S256 PKCE, random nonce, exact issuer/audience/subject/time/nonce claims, and verified email. Use the Cloudflare OAuth provider's browser-bound one-time consent/upstream helpers. Derive `userId` through the existing `resolvePrincipal` algorithm. Store only minimal identity claims in provider-encrypted props; never persist upstream credentials or raw ID tokens.

- [x] **Step 4: Wire OAuth resource handling without breaking the service bearer**

Route OAuth authorization/token/discovery/callback endpoints through the configured provider. Route existing shared-bearer MCP requests through the legacy service-principal path. Route OAuth-protected MCP requests through the provider API handler and pass only its authenticated identity props and scopes into the request handler. Enforce `mcp:read` baseline and require `mcp:write` for `create_change_pr`. Missing OIDC/OAuth configuration returns non-cacheable 503; no downgrade to caller-supplied identity.

- [x] **Step 5: Verify green and regressions**

Run the identical focused command, then `npm run test:node`. Expected: all OIDC, OAuth-provider, Worker, tenant-context and existing Node tests pass. Run `node --check` for every changed module.

- [x] **Step 6: Commit the independently passing deliverable**

`feat: authenticate MCP human principals through OIDC`

---

### Task 2: TenantDirectory-owned Task Admission Grant issuer

**Files:**
- Modify: `cloud-engineering-connector/identity/tenant-directory.js`
- Modify: `cloud-engineering-connector/identity/tenant-directory-adapter.js`
- Modify: `cloud-engineering-connector/cloudflare-test/tenant-directory.test.js`
- Modify: `cloud-engineering-connector/wrangler.toml` only for non-secret comments documenting the required secret names; do not add secret values or bindings.

**Interfaces:**
- Add `TenantDirectory.issueTaskAdmissionGrant(input)`.
- Add adapter `admissionGrantStore.issueTaskAdmissionGrant(input)`.
- Input: `principalId`, `tenantId`, Task projection, `idempotencyKey`, `inputHash`, and `expectedMembershipVersion`. TenantDirectory derives time from its own clock and rejects any caller-supplied timestamp.
- Output: `{ grant, admissionId, expiresAt, keyId, auditEventId }`; do not return private key material or store the raw Grant.
- Key config: `TENANT_DIRECTORY_ADMISSION_SIGNING_PRIVATE_KEYS` and `TENANT_DIRECTORY_ADMISSION_ACTIVE_KID`.

- [x] **Step 1: Add focused Durable Object tests**

Provision test-only Ed25519 JWK keys inside the test instance. Prove a Grant can be issued only for active membership and an exact `task.create` allow decision; decode and verify every claim; prove deny/default-deny, stale membership, malformed digest, wrong tenant/project, missing key config, invalid active kid and invalid timestamp fail closed. Prove two Grants have distinct JTIs and raw Grant/private key are absent from durable tables and audit rows.

- [ ] **Step 2: Verify red**

Run: `npm run test:do -- --run cloudflare-test/tenant-directory.test.js`

Expected: the new tests fail because TenantDirectory and its adapter do not yet expose Grant issuance.

- [x] **Step 3: Implement issuer using existing canonical Grant contract**

Reuse `createTaskAdmissionGrant` from `orchestrator-admission.js`; do not create a second token format. Re-read membership and policy through the existing authoritative TenantDirectory decision path, bind the exact membership/policy snapshot, generate admission ID/JTI server-side, cap lifetime at 300 seconds using the TenantDirectory clock, reject caller-supplied time, and sign outside `transactionSync`. Missing private key configuration fails closed. Keep raw Grant transient and do not write new schema or durable Grant rows.

- [x] **Step 4: Verify green**

Run the identical focused command, then `npm run test:do`. Expected: the new issuer tests and all existing TenantDirectory migration, policy epoch, audit immutability and tenant-isolation tests pass.

- [x] **Step 5: Commit the independently passing deliverable**

`feat: issue Task Admission Grants from TenantDirectory`

---

### Task 3: Runtime→Ledger delivery contract and exact-head conformance

**Files:**
- Modify: `cloud-engineering-connector/cloudflare-test/orchestrator-runtime-worker.test.js`
- Modify: `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-admission-receipt.test.js`
- Modify: `cloud-engineering-connector/docs/specs/2026-12-24-human-oidc-principal-admission-grant-design.md`
- Modify: `cloud-engineering-connector/docs/plans/2026-12-24-human-oidc-principal-admission-grant.md`

**Interfaces:**
- Runtime continues to receive the original `admissionGrant` only in the `createTask` request.
- Runtime continues to verify the Grant and current TenantDirectory decision.
- Ledger continues to receive the same original Grant only as a transient private `createTask` argument and independently verifies it.
- No new caller or Scheduler path is assumed unless a concrete source call site is discovered and tested.

- [x] **Step 1: Add cross-component TenantDirectory→Runtime test**

Issue a real test Grant from the TenantDirectory Durable Object and send the original token through the Runtime Worker. Assert the exact token reaches a Ledger stub only as the transient createTask argument, is absent from the Orchestrator assertion, and Runtime rechecks the real TenantDirectory policy. Ledger's independent verification/atomicity is separately covered by PR #788; this integration test does not claim a live Ledger commit.

- [ ] **Step 2: Verify red**

Run: `npm run test:do -- --run cloudflare-test/orchestrator-runtime-worker.test.js cloudflare-test/orchestrator-ledger-admission-receipt.test.js`

Expected: cross-component test fails before the TenantDirectory issuer exists. Execution note: a clean red run for this Task 3 test was not captured; the test was added after the issuer implementation.

- [x] **Step 3: Inspect for the internal handoff; do not invent a route when no source caller exists**

Wire the TenantDirectory issuer adapter into the existing authenticated orchestration caller path only if that exact path exists in source and its caller identity is independently verified. Do not invent a public route or trust Scheduler-supplied `principalId`. If no real source caller exists, retain the tested issuer API and explicitly classify end-to-end delivery as not implemented rather than adding an unsafe route.

- [x] **Step 4: Verify green and complete repository checks**

Run focused tests, then `npm test`, `npm run check`, `npm audit`, Wrangler dry-runs for connector, Staging config and private Runtime. Confirm exact PR head CI and secret-scan status after all commits.

- [x] **Step 5: Commit and update Draft PR**

`test: prove TenantDirectory Grant delivery through Runtime and Ledger`

---

## Explicit unresolved decisions and release gates

- The concrete OIDC provider is chosen through operator-supplied `OIDC_ISSUER` and client registration; no provider is assumed and no client secret is provisioned in this change.
- TenantDirectory private signing key and Runtime/Ledger public verification keys are not provisioned here.
- Authenticated Staging OIDC sign-in and real Task Admission E2E require separate explicit authorization after code review.
- Whether Scheduler-originated Tasks outside the authenticated MCP path require a human TenantDirectory Grant remains undecided.
- Repository-wide source inspection found no production source caller that obtains the TenantDirectory Grant and forwards it to Runtime. The Staging ORCHESTRATOR_RUNTIME binding exists, but no source call site was found. No public create_task route or Scheduler role was invented; production delivery remains NOT IMPLEMENTED.
- The cross-DO policy-revocation race is bounded by the short Grant lifetime and Runtime recheck, not eliminated.

## Execution record — 2026-12-24

- Branch: feat/oidc-human-principal-admission-grant-20261224; Draft PR #792: https://github.com/mohammadrezayaghoobi123-dev/Chat-gpt/pull/792.
- Code-bearing exact head: 9ebd2f1f79368459fb06e0e780246ced3c89f48a; first docs-only head: 96214b9bfd39933579ddd7e69518a49bef799d49; latest verified docs-only head at this record: 1a6032b61a66e79e824d2c97ca48eeff84646854; base is PR #788 exact head f690ec275be2b366dd376988f3f76fac59b974f0.
- Cloud Engineering Connector CI runs 51611341239 (head 96214) and 51611666744 (head 1a603): SUCCESS, 255/255 tests each; npm audit zero vulnerabilities; syntax and Wrangler dry-runs pass. Full History Secret Scan runs 51611341236 (head 96214) and 51611666766 (head 1a603): SUCCESS; latest baseline found no leaks; 11,743 reachable commits reconciled, 11,358 eligible commits scanned, and 268 merge-resolution scans completed (267 eligible, zero unsupported, zero unscanned). Allowlist necessity remains UNKNOWN / NOT RUN; no necessity PASS is claimed. Staging smoke is skipped.
- OIDC implementation, OAuth resource identity binding, scope enforcement, TenantDirectory Grant issuer/adapter, audit digest, and real TenantDirectory→Runtime test with Ledger stub are source implemented.
- A red-phase failure was not captured for the new TenantDirectory issuer and Runtime integration tests before implementation; do not claim a complete red/green TDD cycle for those tasks.
- No production Task creation caller was found; no new route was invented. Live OIDC, key provisioning, Runtime/Ledger public-key provisioning, authenticated Staging E2E, and key-custody isolation remain unresolved.
- TenantDirectory and MCP ingress share one Worker script; Worker secrets are not per-DO isolated. Resolve this before provisioning the signing key.
- No Main/Production writes, merge, deploy, secret provisioning, binding mutation, migration, force-push, or history rewrite.
