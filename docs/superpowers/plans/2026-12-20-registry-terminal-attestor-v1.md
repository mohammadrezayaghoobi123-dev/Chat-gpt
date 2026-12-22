# Registry Terminal Attestor v1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add an independently keyed Registry Terminal Attestor and complete the fail-closed Directory ACK, TenantRegistry Resolution, and Directory lock-release saga without changing Task-level v2.

**Architecture:** The Attestor runs in a separate Cloudflare account and fetches evidence over HTTPS from a narrowly scoped, Access-Service-Auth-protected Evidence Gateway in the existing connector account. The gateway alone holds the source-account Ledger and TenantDirectory DO bindings. The Attestor validates the evidence, signs a canonical Ed25519 assertion under its own key, and persists issuance idempotently. TenantDirectory consumes that assertion to append a terminal ACK; TenantRegistry verifies the ACK and assertion before resolving and releasing its own lock; Directory releases its lock only after reading TenantRegistry's durable Resolution receipt. Cross-DO transitions are separate idempotent steps, not a fictional distributed transaction.

**Tech Stack:** JavaScript ES modules, Cloudflare Workers, SQLite-backed Durable Objects, WebCrypto Ed25519, Wrangler, Vitest, GitHub Actions.

**Spec:** `docs/superpowers/specs/2026-12-20-registry-terminal-attestor-v1.md`

## Execution Rulings

- The first RED test was placed at the real TenantRegistry trust boundary: a fabricated Directory terminal receipt without an independent Attestor signature was accepted and released the Registry lock. Exact observed RED: PR test run on `01da92ad138c2806d2f0c3ec43d80c8b30375498`, 510 passing / 2 failing, both failures were the expected unsafe acceptance.
- The canonical assertion module already had a test contract in `test/registry-terminal-attestation.test.js`; the first run exposed the missing module import. The module was implemented to satisfy those tests, then TenantRegistry's temporary inline verifier was refactored to use the shared module.
- Task 1 is complete: shared Ed25519 create/verify primitives, strict claim/JWK/key-status checks, TenantRegistry enforcement, missing/tampered-attestation regression coverage. Push CI and PR CI succeeded on exact HEAD `d2e638810a7efac5a8e4b61e8fa7d9d8978c5971`; Full History Secret Scan was still running at ledger update.
- No native local Git worktree/terminal is exposed in this session. The existing PR branch is being used as the isolated remote workspace; no other branch or base branch was modified.
- No Cloudflare secret, deployment, production migration, merge, or main-branch change has been made.

## Global Constraints

- Work only on `integration/registry-historical-proof-terminal-v2-20261220` / PR #760.
- Never write to `main`, merge, deploy, provision Cloudflare secrets, or mutate live data.
- Preserve Task-level `getTerminalTaskReceipt` v2 exactly.
- Keep Registry-specific evidence in `getHistoricalRegistryAdmissionProof` and the new Attestor protocol.
- The Attestor private key must never be available to Ledger, Directory, TenantRegistry, tests outside generated fixtures, or logs.
- Neither direction may use direct cross-account DO or Service RPC bindings. Attestor-to-source evidence is fetched through the source-account HTTPS Evidence Gateway; TenantRegistry-to-Attestor issuance is also HTTPS with a distinct Access Service Token.
- A separate Cloudflare account under the same profile is account-level isolation only; distinct administrator identity and key custody are required for administrative independence.
- Do not accept caller-supplied evidence claims; the Attestor fetches evidence itself.
- Only `COMPLETED` is eligible in v1; other terminal states remain held for adjudication.
- Directory and TenantRegistry locks are distinct. Each release requires its own authoritative receipt.
- Append-only history is retained; mutable active-lock projections are separate.
- Every behavior change follows RED → GREEN → REFACTOR with the exact focused test run before production code.
- Timeout, unavailable dependency, expired assertion, unknown state, and integrity failure are fail-closed.
- No artifact authenticity claim without an independent Artifact Verifier receipt.

## Schema lineage reconciliation (approved)

- The PR #760 branch currently starts TenantDirectory at schema v17; it does not contain reservation-key snapshot migrations.
- The prerequisite v18 reservation-key snapshot migration is sourced from the validated PR #706 lineage; v19 public-only SQLite JWK enforcement is sourced from PR #712.
- Port both migrations in order, preserving their data/trigger semantics and exact tests. Do not copy unrelated branch changes or retarget PR #760 to PR #706/#712.
- Update all current-schema integrity checks and rollback fixtures to recognize schema v19 while preserving explicit v17/v18 historical migration fixtures.
- Only after the v19 baseline is proven may terminalization use v20 scope lifecycle, v21 ACK, and v22 Directory release.
- The v18/v19 port is a compatibility/security prerequisite, not evidence that terminalization is operational.

## Review Focus

1. Concurrent duplicate attestations or ACKs for the same operation must converge on one durable receipt; different evidence digests must conflict.
2. Attestor key rotation/revocation during retries must not let expired or revoked keys authorize a new ACK.
3. A crash between Registry Resolution commit and Directory release must leave Directory's active lock held and recover on retry.
4. A released scope must remain historically verifiable while allowing a later operation to acquire the same scope.
5. A migration failure or partially upgraded v17 database must not create an unlocked scope or destroy historical reservation evidence.

---

### Task 1: Canonical Registry Terminal Attestation contract

**Files:**
- Create: `cloud-engineering-connector/identity/registry-terminal-attestation.js`
- Test: `cloud-engineering-connector/test/registry-terminal-attestation.test.js`
- Modify: `cloud-engineering-connector/package.json` only if a dedicated test script is required.

**Interfaces:**
- Produces `createRegistryTerminalAttestation(privateJwk, kid, claims, nowMs)`.
- Produces `verifyRegistryTerminalAttestation(assertion, publicKeys, keyStatus, expected, nowMs)`.
- Assertion prefix: `rta1`; issuer `master-brain-registry-terminal-attestor`; audience `tenant-directory-and-registry`; subject `service:registry-terminal-attestor`; operation `attestRegistryTerminalization`.
- Exact claims bind `jti, iat, exp, iss, aud, sub, operation, v, environment, tenantId, projectId, taskId, operationId, outboxId, admissionId, attemptNumber, terminalState, ledgerReceiptDigest, directoryAcceptanceDigest, directoryAcceptanceEventId, registryLinkageDigest`.
- v1 terminalState is exactly `COMPLETED`; assertion lifetime is at most 900 seconds; key IDs and all identifiers/digests are strictly validated.
- Historical verification validates key status at assertion issuance time and bounded verify-only grace; revoked keys always fail.

- [x] **Step 1: Write the failing tests**
  - `creates and verifies a canonical Ed25519 assertion for the exact expected scope`.
  - `rejects unknown/missing claims, noncanonical JSON, wrong audience/issuer/subject/operation, and non-COMPLETED state`.
  - `rejects altered signature, wrong public key, expired assertion, excessive lifetime, revoked key, and expired verify-only key`.
  - `rejects expected-scope mismatch and malformed JWK key operations`.

- [x] **Step 2: Verify RED**
  Run: `cd cloud-engineering-connector && node --test test/registry-terminal-attestation.test.js`
  Expected: test runner reports missing module/export or missing verifier behavior; no syntax/setup error.

- [x] **Step 3: Implement the minimum assertion contract**
  - Follow the canonical JSON, Ed25519, strict JWK, base64url, and historical key-status patterns in `identity/registry-admission-reservation-assertion.js`.
  - Do not reuse the reservation issuer, audience, subject, operation, prefix, key ID, or key ring.
  - Do not add a generic arbitrary-claims signing API.

- [x] **Step 4: Verify GREEN**
  Run: `cd cloud-engineering-connector && node --test test/registry-terminal-attestation.test.js`
  Expected: all focused tests pass with no warnings.

- [x] **Step 5: Run affected checks**
  Run: `cd cloud-engineering-connector && node --check identity/registry-terminal-attestation.js`
  Expected: exit 0.

- [x] **Step 6: Commit**
  `feat: define independent registry terminal attestation contract`

### Task 2: Independent Attestor Worker and durable issuance registry

**Files:**
- Modify: `cloud-engineering-connector/index.js` to add the source-account Registry Evidence Gateway route.
- Test: `cloud-engineering-connector/cloudflare-test/registry-evidence-gateway.test.js`.
- Create: `cloud-engineering-connector/registry-terminal-attestor/worker.js`
- Create: `cloud-engineering-connector/registry-terminal-attestor/attestation-registry.js`
- Create: `cloud-engineering-connector/registry-terminal-attestor/wrangler.toml`
- Create: `cloud-engineering-connector/registry-terminal-attestor/vitest.config.js`
- Test: `cloud-engineering-connector/registry-terminal-attestor/cloudflare-test/attestor.test.js`
- Test: `cloud-engineering-connector/registry-terminal-attestor/cloudflare-test/attestation-registry.test.js`
- Modify: `cloud-engineering-connector/package.json`, `cloud-engineering-connector/wrangler.toml`, and `.github/workflows/connector-ci.yml`.

**Interfaces:**
- Attestor HTTP: `POST /v1/attest`; exact body keys `tenantId, projectId, taskId`; unknown keys rejected; internal service authentication required.
- Attestor endpoint: `POST /v1/attest`, protected by Cloudflare Access **Service Auth** in the Attestor account.
- Attestor config: `REGISTRY_EVIDENCE_GATEWAY_URL`; source-account Gateway transport secrets `CLOUDFLARE_ACCESS_CLIENT_ID` and `CLOUDFLARE_ACCESS_CLIENT_SECRET`; signing secret `REGISTRY_TERMINAL_ATTESTOR_PRIVATE_JWK`; non-secret `REGISTRY_TERMINAL_ATTESTOR_KEY_ID`.
- Source-account TenantRegistry config: `REGISTRY_TERMINAL_ATTESTOR_URL`; Attestor-account transport secrets `REGISTRY_TERMINAL_ATTESTOR_ACCESS_CLIENT_ID` and `REGISTRY_TERMINAL_ATTESTOR_ACCESS_CLIENT_SECRET`.
- Source-account Evidence Gateway: `POST /internal/registry-terminal-evidence`, protected by a separate Cloudflare Access **Service Auth** policy. It accepts only the exact tenant/project/task scope, reads the source account's `ORCHESTRATOR_LEDGER` and `TENANT_DIRECTORY` bindings, and returns a canonical evidence bundle. It rejects unauthenticated, malformed, oversized, and extra-field requests.
- The Attestor calls the Gateway over HTTPS; TenantRegistry calls the Attestor over HTTPS. Each direction uses a different Access Service Token created in the account protecting the destination Worker and stored only in the calling account. No cross-account DO or Service RPC binding is permitted.
- Gateway tests exercise the real source-account DO bindings in the connector test runtime; Attestor and TenantRegistry tests exercise their authenticated HTTPS boundaries with mocked HTTP responses.
- Reuses exported `validateLedgerTerminalReceiptForPermitAdmission(ledgerReceipt, root, tenantId, reservationVerification)` from `tenant-registry.js`, with root fields derived from the Ledger proof and cross-checked against Directory receipt.
- The Attestor Durable Object stores immutable issuance records and an idempotency index keyed by the canonical evidence digest; it never stores private key material.

- [ ] **Step 1: Write failing tests**
  - `rejects unauthenticated, malformed, oversized, and extra-field requests`.
  - `does not sign when Ledger proof is missing, invalid, nonterminal, or not COMPLETED`.
  - `does not sign when Directory acceptance, active lock, or historical reservation is invalid`.
  - `does not sign when Ledger and Directory scopes/digests disagree`.
  - `returns the same stored attestation for an identical retry and conflicts on changed evidence`.
  - `does not log private JWK or assertion material`.

- [ ] **Step 2: Verify RED**
  Run: `cd cloud-engineering-connector && npm run test:registry-terminal-attestor -- --run`
  Expected: focused tests fail on the missing Attestor implementation, not test setup.

- [ ] **Step 3: Implement Worker and registry**
  - Use the existing Worker input-size and security-header conventions.
  - Fetch evidence only from `REGISTRY_EVIDENCE_GATEWAY_URL` over HTTPS with Cloudflare Access Service Auth; do not declare source-account DO bindings in the Attestor Worker and do not accept proof objects from the request body.
  - The source-account Gateway uses its local DO bindings to read Ledger and Directory evidence and returns only the exact evidence contract required by the Attestor.
  - Fail closed if Access identity is absent, the request scope is not exact, or any Gateway response field/digest is missing or inconsistent.
  - The Attestor endpoint itself is Access-protected; only the TenantRegistry service token from the source account is admitted.
  - Require Directory receipt state `ACCEPTED`, outbox state `LEASED`, event revision 1, and matching active scope.
  - Verify the Ledger v3 Registry proof and historical Reservation signature before signing.
  - Persist issuance before returning the token; same evidence retries replay the durable record.
  - Return generic errors without leaking key material, upstream details, or raw assertions.

- [ ] **Step 4: Verify GREEN**
  Run: `cd cloud-engineering-connector && npm run test:registry-terminal-attestor -- --run`
  Expected: all Attestor tests pass.

- [ ] **Step 5: Run affected checks**
  Run: `cd cloud-engineering-connector && npm run check`
  Expected: syntax and Wrangler dry-run checks pass for the new Worker config; no deployment is performed.

- [ ] **Step 6: Commit**
  `feat: add independently keyed registry terminal attestor`

### Task 3: TenantDirectory v20 append-only scope lifecycle

**Files:**
- Modify: `cloud-engineering-connector/identity/tenant-directory.js`
- Modify: `cloud-engineering-connector/cloudflare-test/tenant-directory-schema-test-helpers.js`
- Test: `cloud-engineering-connector/cloudflare-test/tenant-directory-registry-operation.test.js`
- Test: `cloud-engineering-connector/cloudflare-test/tenant-directory-registry-admission-reservation.test.js`

**Interfaces:**
- New immutable events: `tenant_directory_registry_operation_scope_lock_events` with per-scope revision, operation ID, event type `ACQUIRED|RELEASED`, tenant/environment/scope, and timestamp.
- New active projection: `tenant_directory_registry_active_operation_scope_locks` with one active row per tenant/operationType/schedulerNamespace and unique operation ID.
- Existing v17 `tenant_directory_registry_operation_scope_locks` is retained as immutable legacy evidence.
- New acceptance writes an acquisition event and active projection atomically; historical reservation verification checks the acquisition event, not current lock presence.

- [ ] **Step 1: Write failing migration and behavior tests**
  - v17 lock backfills to exactly one acquisition event and one active projection.
  - second operation cannot acquire an already active scope.
  - after a valid release event, the same scope can be acquired by a different operation.
  - historical reservation remains valid after release and after a later operation acquires the same scope.
  - migration marker/DDL failure rolls back all v18 DDL and data backfill.
  - malformed or duplicate historical locks stop migration without silently unlocking.

- [ ] **Step 2: Verify RED**
  Run: `cd cloud-engineering-connector && npm run test:do -- cloudflare-test/tenant-directory-registry-operation.test.js cloudflare-test/tenant-directory-registry-admission-reservation.test.js`
  Expected: failures identify absent v20 lifecycle tables/events/projection.

- [ ] **Step 3: Implement v20 transactionally**
  - Create event table and active projection with strict scope/operation uniqueness.
  - Backfill each v17 lock into a revision-1 ACQUIRED event and active projection in one transaction.
  - Verify exact row counts, scope correspondence, required indexes, triggers, and migration marker before commit.
  - Change all active-lock readers/writers to use the projection; change historical proof validation to use immutable acquisition events.
  - Keep old lock rows untouched.

- [ ] **Step 4: Verify GREEN**
  Run the same focused command.
  Expected: migration, duplicate scope, release/reacquire fixture, and historical-proof tests pass.

- [ ] **Step 5: Run affected integration**
  Run: `cd cloud-engineering-connector && npm run test:do -- cloudflare-test/tenant-directory-registry-operation.test.js cloudflare-test/tenant-directory-registry-admission-reservation.test.js cloudflare-test/tenant-directory-schema-v15-reconciliation.test.js`
  Expected: all affected Directory tests pass.

- [ ] **Step 6: Commit**
  `feat: add append-only tenant directory scope lifecycle`

### Task 4: TenantDirectory v21 terminal ACK receipt

**Files:**
- Modify: `cloud-engineering-connector/identity/tenant-directory.js`
- Modify: `cloud-engineering-connector/identity/tenant-directory-adapter.js`
- Modify: `cloud-engineering-connector/cloudflare-test/tenant-directory-schema-test-helpers.js`
- Test: `cloud-engineering-connector/cloudflare-test/tenant-directory-registry-operation.test.js`

**Interfaces:**
- `recordRegistryTerminalAcknowledgement({tenantId, operationId, environment, requestDigest, attestation})`.
- `getRegistryOperationReceipt(...)` returns terminal=true only when a valid ACK receipt, revision-2 terminal event, and ACKNOWLEDGED outbox transition all agree.
- ACK receipt binds Attestor JTI/KID/token digest, Ledger receipt digest, Registry linkage digest, operation scope, task scope, and timestamp.
- Attestor public keys/status are configured as `REGISTRY_TERMINAL_ATTESTOR_PUBLIC_KEYS` and `REGISTRY_TERMINAL_ATTESTOR_KEY_STATUS`; no private key enters Directory.

- [ ] **Step 1: Write failing tests**
  - rejects invalid, expired, revoked-key, wrong-scope, wrong-ledger-digest, wrong-linkage, and replayed Attestor assertions.
  - records one ACK, one revision-2 event, and one outbox transition atomically.
  - same ACK retry returns the existing receipt; a conflicting ACK cannot overwrite it.
  - direct SQL transition to ACKNOWLEDGED without a matching ACK receipt is rejected.
  - active Directory lock remains held after ACK.
  - receipt is still valid after later Directory lock release.

- [ ] **Step 2: Verify RED**
  Run: `cd cloud-engineering-connector && npm run test:do -- cloudflare-test/tenant-directory-registry-operation.test.js`
  Expected: missing v21 ACK behavior fails.

- [ ] **Step 3: Implement v21 and ACK API**
  - Create append-only ACK receipt table and strict insert guards.
  - Replace v17 outbox fence only with a trigger that permits the exact LEASED→ACKNOWLEDGED transition when the matching ACK receipt exists.
  - Verify Attestor assertion before transaction; re-read operation/outbox/active lock inside transaction; write receipt, revision-2 event, and Outbox transition atomically.
  - Keep scope lock active.

- [ ] **Step 4: Verify GREEN**
  Run the same focused command.
  Expected: valid ACK succeeds; all forged/replay/direct-transition cases fail closed.

- [ ] **Step 5: Run affected integration**
  Run: `cd cloud-engineering-connector && npm run test:do -- cloudflare-test/tenant-directory-registry-operation.test.js cloudflare-test/tenant-directory-registry-admission-reservation.test.js`
  Expected: all Directory Registry tests pass.

- [ ] **Step 6: Commit**
  `feat: record independently attested registry terminal acknowledgements`

### Task 5: TenantRegistry attestation verification and Resolution receipt

**Files:**
- Modify: `cloud-engineering-connector/tenant-registry.js`
- Modify: `cloud-engineering-connector/cloudflare-test/tenant-registry-permit-admission.test.js`
- Modify: `cloud-engineering-connector/wrangler.toml` if a production TenantRegistry binding/export is required.

**Interfaces:**
- Extend `resolvePermitAdmission` to call `REGISTRY_TERMINAL_ATTESTOR_URL` over HTTPS with the Attestor-account Access service token, obtain the assertion, verify it and the Directory ACK digest against the exact Ledger proof, then call the same-account TenantDirectory binding to record the ACK.
- Add read-only `getPermitAdmissionResolutionReceipt({tenantId, operationId, requestDigest})`.
- Do not configure a direct `REGISTRY_TERMINAL_ATTESTOR` Service Binding; the Attestor is in another account and must be reached via HTTPS.
- Resolution receipt includes Ledger receipt digest, Directory ACK digest, Attestor assertion digest, task/project scope, operation scope, and terminal state.
- Registry lock deletion remains in the same Registry transaction as Resolution event/receipt.
- Prior Resolution retries must not skip the Directory release-recovery call introduced in Task 6.

- [ ] **Step 1: Write failing tests**
  - rejects Task-level v2 receipt, Ledger v3 proof without Directory ACK, Directory ACK without valid Attestor signature, and mismatched digest/scope.
  - records Resolution and releases only the Registry active lock after all checks.
  - Resolution receipt lookup returns the same immutable receipt and rejects wrong scope.
  - repeated Resolution is idempotent and cannot release another operation's lock.

- [ ] **Step 2: Verify RED**
  Run: `cd cloud-engineering-connector && npm run test:do -- cloudflare-test/tenant-registry-permit-admission.test.js`
  Expected: current fake Directory terminal receipt fixtures are rejected until they carry a valid Attestor assertion and ACK receipt.

- [ ] **Step 3: Implement**
  - Call the Attestor URL with a bounded timeout, exact request body, and Access Service Auth headers; reject redirects, non-200 responses, malformed/oversized bodies, and extra response fields.
  - Verify Attestor assertion with public-key/status config.
  - Require Directory terminal receipt to bind exact Ledger receipt and Attestor digests.
  - Store all evidence digests in Resolution result JSON and expose a strict read-only resolution receipt method.
  - Do not accept test-only booleans or caller-provided terminal flags as authority.

- [ ] **Step 4: Verify GREEN**
  Run the same focused command.
  Expected: positive signed flow and all negative trust-boundary tests pass.

- [ ] **Step 5: Run affected integration**
  Run: `cd cloud-engineering-connector && npm run test:do -- cloudflare-test/tenant-registry-permit-admission.test.js cloudflare-test/tenant-registry.test.js`
  Expected: both TenantRegistry suites pass.

- [ ] **Step 6: Commit**
  `feat: require independent attestation for registry resolution`

### Task 6: TenantDirectory v22 Resolution-gated lock release

**Files:**
- Modify: `cloud-engineering-connector/identity/tenant-directory.js`
- Modify: `cloud-engineering-connector/identity/tenant-directory-adapter.js`
- Modify: `cloud-engineering-connector/tenant-registry.js`
- Modify: `cloud-engineering-connector/wrangler.toml`
- Test: `cloud-engineering-connector/cloudflare-test/tenant-directory-registry-operation.test.js`
- Test: `cloud-engineering-connector/cloudflare-test/tenant-registry-permit-admission.test.js`

**Interfaces:**
- Directory: `releaseRegistryOperationScope({tenantId, operationId, environment, requestDigest})`.
- Directory reads `TENANT_REGISTRY.getPermitAdmissionResolutionReceipt({tenantId, operationId, requestDigest})` itself; it does not trust a caller-supplied Resolution object.
- TenantRegistry calls Directory release only after its own Resolution transaction commits.
- If Directory release fails, Registry Resolution remains durable and the active Directory lock remains held. A retry of `resolvePermitAdmission` must retry Directory release.
- Release appends a revisioned RELEASED event and deletes only the active projection row atomically.

- [ ] **Step 1: Write failing crash/retry tests**
  - rejects release when Registry Resolution is absent, invalid, mismatched, or references a different ACK/Attestation/Ledger digest.
  - valid Resolution appends RELEASED event and removes active projection in one transaction.
  - failed event insert leaves active projection untouched.
  - simulated Directory outage after Registry commit leaves Registry resolved and Directory locked; retry releases Directory lock.
  - same scope can be acquired by a later operation; prior operation's historical reservation and ACK remain valid.

- [ ] **Step 2: Verify RED**
  Run: `cd cloud-engineering-connector && npm run test:do -- cloudflare-test/tenant-directory-registry-operation.test.js cloudflare-test/tenant-registry-permit-admission.test.js`
  Expected: release/recovery behavior is absent.

- [ ] **Step 3: Implement v22 and saga recovery**
  - Add strict Registry binding and environment-scoped DO lookup.
  - Validate Registry Resolution receipt against Directory ACK, Attestor, Ledger and operation scope.
  - Transactionally append RELEASED event and delete the active projection row.
  - Change TenantRegistry's prior-resolution path to retry Directory release; return `directoryLockReleased: false` when downstream release is unavailable without rolling back a valid Registry Resolution.

- [ ] **Step 4: Verify GREEN**
  Run the same focused command.
  Expected: all release, crash, replay, and reacquisition tests pass.

- [ ] **Step 5: Run affected integration**
  Run: `cd cloud-engineering-connector && npm run test:do -- cloudflare-test/tenant-directory-registry-operation.test.js cloudflare-test/tenant-directory-registry-admission-reservation.test.js cloudflare-test/tenant-registry-permit-admission.test.js`
  Expected: all three suites pass.

- [ ] **Step 6: Commit**
  `feat: release directory registry scope only after resolution proof`

### Task 7: End-to-end hostile verification and operational documentation

**Files:**
- Modify: `cloud-engineering-connector/package.json`
- Modify: `cloud-engineering-connector/vitest.config.js` or dedicated Attestor config.
- Modify: `.github/workflows/connector-ci.yml`
- Create: `docs/superpowers/specs/2026-12-20-registry-terminal-attestor-operations.md`
- Test: `cloud-engineering-connector/cloudflare-test/tenant-registry-permit-admission.test.js` and focused cross-service test helpers.

**Interfaces:**
- A complete end-to-end fixture uses real Ledger, Directory, TenantRegistry and Attestor Durable Objects in the test runtime; mocks only external service boundaries that cannot be instantiated by the Cloudflare test harness.
- Operations documentation describes secret names, public-key distribution, rotation, revocation, and recovery without including real key values.

- [ ] **Step 1: Add hostile end-to-end cases**
  - success path from valid Ledger/Directory evidence through Attestation, ACK, Registry Resolution, and Directory release.
  - process restart after each saga boundary and retry convergence.
  - altered digest, forged assertion, expired assertion, revoked key, duplicate JTI, mismatched tenant/project/task/operation, and lock reacquisition.
  - prove Task-level v2 receipt bytes/shape remain unchanged.
  - prove no lock is released on timeout, missing binding, invalid receipt, or partial migration.

- [ ] **Step 2: Verify RED**
  Run: `cd cloud-engineering-connector && npm test`
  Expected: new end-to-end cases fail for missing behavior; baseline failures are separately recorded, not attributed to this feature.

- [ ] **Step 3: Implement CI and operations docs**
  - Include the Attestor test suite and Evidence Gateway tests in `npm test` and `npm run check`.
  - Configure Access Service Auth policies out-of-band in both accounts. Create one token in the source account for Attestor-to-Evidence-Gateway calls and store it only in the Attestor account; create a second token in the Attestor account for TenantRegistry-to-Attestor calls and store it only in the source account. Never place either credential in Git.
  - Do not claim administrative independence until the new account is accessible through the connector and a separate administrator identity is verified.
  - Add Wrangler dry-run validation for the Attestor Worker config only.
  - Document out-of-band secret provisioning and public-key rollout; no secret values.
  - Keep staging post-deploy smoke skipped unless a separately authorized deployment exists.

- [ ] **Step 4: Verify GREEN**
  Run: `cd cloud-engineering-connector && npm test && npm run check && npm audit --audit-level=moderate`
  Expected: exit 0, all suites pass, no moderate/high dependency advisories, all Wrangler dry runs pass.

- [ ] **Step 5: Verify exact PR HEAD**
  - GitHub Actions Cloud Engineering Connector CI succeeds on the exact pushed HEAD.
  - Full History Secret Scan succeeds on the exact pushed HEAD.
  - SonarCloud Quality Gate succeeds; report coverage and duplication without overstating 0% coverage.
  - Inspect final PR diff and confirm no `main`, deployment, secret, or production mutation.

- [ ] **Step 6: Commit**
  `test: verify registry terminal attestation saga end to end`

## Rollback and recovery

- Source rollback is by reverting the feature commits on this PR branch; do not rewrite or force-push shared history.
- Schema migrations are forward-only. Do not drop append-only evidence or automatically delete locks during rollback.
- If a migration fails, its transaction must leave the prior schema version and lock state intact.
- If Attestor key configuration is missing/invalid, no new attestation is issued; existing durable receipts remain readable only if the corresponding public key remains trusted.
- If Registry Resolution commits but Directory release fails, retain Directory lock and retry the release operation. Never infer release from timeout or Registry lock absence.

## Execution completion gate

A task is complete only after its focused test has been observed failing for the intended missing behavior, the identical test passes after implementation, affected integration tests pass, and the commit exists on the PR branch. Final completion requires the full connector test suite, static checks, audit, Wrangler dry runs, exact-HEAD CI, full-history secret scan, and a final diff review. A passing CI run does not authorize merge or deploy.
