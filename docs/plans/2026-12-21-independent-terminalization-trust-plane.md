# Independent Terminalization Trust Plane Implementation Plan

> **For agentic workers:** Use the host's available task-by-task implementation workflow. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build an independently verifiable terminalization chain in which Evidence Verifier (EV), Ledger Terminal Receipt Issuer (LTRI), Directory Terminal ACK Issuer (DTAI), and Registry Consumer each enforce a separate trust boundary and no Scope Lock is released without durable, correctly bound terminal evidence.

**Architecture:** Keep the existing Orchestrator Ledger, Tenant Directory, and Tenant Registry as their authoritative domain stores. Add separately deployed, purpose-limited trust services with independent identities and key policies; each service writes only to its own durable store, while Ledger, Directory, and Registry each commit their own local atomic transition. Cross-service delivery is at-least-once and idempotent; all consumers verify signed, canonical, audience- and purpose-bound records before state changes.

**Tech Stack:** JavaScript ES modules, Cloudflare Workers, Durable Objects, Wrangler, Vitest with `@cloudflare/vitest-plugin`, existing `canonicalJson` and `sha256Canonical` from `orchestrator-protocol.js`, GitHub Actions.

## Global Constraints

- Work only in repository `mohammadrezayaghoobi123-dev/Chat-gpt`, PR #751 branch `feature/registry-persist-reservation-proof-20261219`, unless a separately approved repository scope is recorded.
- Never merge PRs, deploy Workers, alter Production, mutate live data, rotate or create live keys, modify Secrets, run live migrations, or enable Actor Writes under this plan.
- Do not use caller-controlled identity headers, request fields, `user_id`, or payload claims as proof of a service or Actor identity.
- Do not reuse Admission Signer or reviewer keys for EV, LTRI, or DTAI.
- Preserve the current fail-closed behavior: missing, synthetic, stale, replayed, revoked, mismatched, or unverifiable terminal evidence must not release Scope Lock.
- Preserve immutable Directory acceptance roots and historical reservation records; terminal receipts and ACKs are separate versioned records.
- Do not treat mocks, synthetic `terminal: true`, legacy outbox state, CI success, or source configuration as proof of a live end-to-end deployment.
- No OpenClaw integration or dependency.
- Keep unknown evidence classified as unknown, not as pass or fail.
- Any schema migration, key algorithm, custody mechanism, rotation/revocation protocol, production binding, or staging deployment requires a separately recorded decision and authorization before the corresponding live operation.

---

## Current Repository Baseline

- PR #751 HEAD at plan creation: `6b6e35f05562b03e2a1f140e60334bd73f76453d`; base: `7056dd9e89dfe9ecaede3a01445f0951bd360676`.
- PR #751 is Open, Draft, Unmerged; compare is 58 commits ahead and 0 behind; mergeability was true at the latest refresh.
- Exact-HEAD Cloud Engineering Connector CI run `50629254040`: success.
- Exact-HEAD Full History Secret Scan run `50629254019`: success.
- Post-deploy staging smoke was skipped; no deployment proof is claimed.
- Existing canonicalization interfaces: `canonicalJson(value)` and `sha256Canonical(value)` in `cloud-engineering-connector/orchestrator-protocol.js`.
- Existing Registry path in `cloud-engineering-connector/tenant-registry.js` validates reservation provenance then returns `DIRECTORY_TERMINAL_ACK_UNIMPLEMENTED`; this fail-closed behavior is a safety invariant.
- Existing Ledger `getTerminalTaskReceipt({ taskId, tenantId, projectId })` reconstructs a projection; it is not a dedicated durable signed terminal receipt.
- Existing Ledger completion-review flow returns `REGISTRY_TERMINALIZATION_NOT_READY` for Registry-bound terminal transitions; retain that guard until LTRI is integrated and independently proven.
- Existing Directory `acceptRegistryOperation({ permit, operationPayload })` atomically persists acceptance records; `getRegistryOperationReceipt({ operationId, tenantId, environment, requestDigest })` is not a terminal ACK.
- Existing Wrangler config has root/default and staging-specific bindings; the inspected live Cloudflare Worker settings did not demonstrate parity with the repository configuration. The actual account, namespaces, deployed scripts, service bindings, and environment ownership must be reconciled in Task 0 before any deployment or new live binding.
- Package scripts in `cloud-engineering-connector/package.json`: `npm test`, `npm run check`, `npm run test:do`, `npm run test:platform-admission-signer`, and `npm run test:platform-admission-scheduler`.

## Task 0: Reconcile deployment topology and trust prerequisites (read-only gate)

**Files:**
- Inspect: `cloud-engineering-connector/wrangler.toml`
- Inspect: `cloud-engineering-connector/platform-admission-signer/wrangler.toml`
- Inspect: `cloud-engineering-connector/platform-admission-directory-signer/wrangler.toml`
- Inspect: `cloud-engineering-connector/platform-admission-scheduler/wrangler.toml`
- Inspect: Cloudflare account Worker settings and Durable Object namespace inventory using read-only API calls.
- Record: `docs/phase-02/TERMINALIZATION_DEPLOYMENT_TOPOLOGY_INVENTORY_2026-12-21.md`

**Interfaces:**
- Consumes: exact repository Wrangler bindings, deployed Worker settings, Durable Object namespace IDs, service bindings, account/environment identifiers, and documented owner authorization.
- Produces: a table mapping each logical service and binding to repository declaration, deployed script, environment, namespace ID, service identity, and evidence source; each row is `MATCHED`, `MISMATCHED`, or `UNKNOWN`.

- [ ] **Step 1: Capture repository topology**
  
  Record root/default and staging bindings separately. Include Worker names, exported Durable Object classes, service binding names, namespace class names, and migration declarations. Do not infer deployed state from Wrangler files.

- [ ] **Step 2: Capture live topology read-only**
  
  Enumerate account-visible Workers, Worker settings, Durable Object namespaces, and service bindings. Record only non-secret identifiers and configuration metadata. Never fetch, print, or persist Secret values or private key material.

- [ ] **Step 3: Verify environment ownership and mapping**
  
  Match repository environments to deployed Worker scripts and namespace IDs. A script name match without matching namespace and service-binding evidence is insufficient. If environment ownership or mapping cannot be proven, mark the row `UNKNOWN`.

- [ ] **Step 4: Inventory trust dependencies**
  
  Record the artifact source, external-effect witness source, current service authentication mechanism, issuer identity, public-key distribution, key custody owner, rotation/revocation capability, and recovery path. Mark unavailable evidence explicitly as `UNKNOWN`.

- [ ] **Step 5: Verify the gate**
  
  Run: `git diff --check` on the inventory change and review all identifiers for secret leakage.
  
  Expected: every relevant binding is mapped or explicitly marked unknown; no secret values or live state changes appear.

- [ ] **Step 6: Commit the inventory**
  
  Commit only the read-only inventory document. Do not change Wrangler bindings or deploy.

**Gate 0 exit:** no service implementation or deployment work may begin until environment ownership and namespace mapping are understood, and artifact/witness sources plus service-authentication and key-custody decision owners are recorded. Unknowns may remain documented, but any unknown that changes trust architecture blocks the affected implementation task.

## Task 1: Versioned terminalization contracts and pure verification

**Files:**
- Create: `cloud-engineering-connector/terminalization/contracts.js`
- Create: `cloud-engineering-connector/terminalization/verification.js`
- Create: `cloud-engineering-connector/cloudflare-test/terminalization-contracts.test.js`
- Modify: `cloud-engineering-connector/package.json` only if a focused test script is needed.
- Reuse: `cloud-engineering-connector/orchestrator-protocol.js`

**Interfaces:**
- Consumes: `canonicalJson(value)`, `sha256Canonical(value)`.
- Produces:
  - `buildEvidenceAttestationPayload(input)`
  - `buildLedgerTerminalReceiptPayload(input)`
  - `buildDirectoryTerminalAckPayload(input)`
  - `verifyBoundClaims({ record, expected, now, trustPolicy, cryptoAdapter })`
  - `assertCanonicalRecord(record)`
- `cryptoAdapter` is an injected interface with `sign({ payloadBytes, keyRef, purpose })` and `verify({ payloadBytes, signature, keyId, purpose, trustPolicy })`; the concrete algorithm and key provider are not selected by this plan.

- [ ] **Step 1: Add focused failing tests**
  
  Assert deterministic canonical bytes/digests; reject unknown schema versions; reject changed tenant, project, operation, task, admission, claim/request, reservation, generation/fence, event ID/revision, issuer, audience, purpose, key ID, policy version, and upstream digest; reject expired records, future-issued records outside the selected clock-skew policy, duplicate JTI, revoked key, unknown key, and wrong signature. Test exact same-record replay separately from conflicting replay.

- [ ] **Step 2: Verify relevant failures**
  
  Run: `npx vitest run --config vitest.config.js cloudflare-test/terminalization-contracts.test.js` from `cloud-engineering-connector`.
  
  Expected: tests fail because the versioned payload builders and independent trust-policy verification do not yet exist.

- [ ] **Step 3: Implement the minimum pure contract layer**
  
  Define versioned field sets and canonical payload builders. Reuse existing canonicalization; do not add a competing JSON serializer. Keep cryptographic algorithm and key retrieval behind the injected adapter. Return structured verification outcomes that distinguish malformed, untrusted, expired, replayed, mismatched, and valid records. Do not write to Ledger, Directory, Registry, or any live store from this module.

- [ ] **Step 4: Verify focused pass**
  
  Run: `npx vitest run --config vitest.config.js cloudflare-test/terminalization-contracts.test.js`.
  
  Expected: all positive canonicalization vectors pass and all negative trust-boundary vectors reject with the expected reason class.

- [ ] **Step 5: Run integration checks**
  
  Run: `npm run test:do` and `npm run check`.
  
  Expected: existing Durable Object tests and Wrangler dry-run/syntax checks pass; no existing receipt format changes.

- [ ] **Step 6: Commit the passing deliverable**
  
  ```bash
  git add terminalization/contracts.js terminalization/verification.js cloudflare-test/terminalization-contracts.test.js package.json
  git commit -m "feat(terminalization): add versioned trust contracts"
  ```

## Task 2: Independent Evidence Verifier and durable attestations

**Files:**
- Create: `cloud-engineering-connector/platform-evidence-verifier/worker.js` (proposed)
- Create: `cloud-engineering-connector/platform-evidence-verifier/evidence-verification-store.js` (proposed)
- Create: `cloud-engineering-connector/platform-evidence-verifier/wrangler.toml` (proposed)
- Create: `cloud-engineering-connector/platform-evidence-verifier/cloudflare-test/evidence-verifier.test.js` (proposed)
- Create: `cloud-engineering-connector/platform-evidence-verifier/vitest.config.js` (proposed)
- Modify: root `cloud-engineering-connector/package.json` only to add the focused test command.
- Reuse: Task 1 contract builders and verifier.

**Interfaces:**
- Consumes: `POST /internal/v1/verify-evidence` with a versioned evidence request; authenticated service identity from the Worker runtime/service binding, not request-supplied identity fields; artifact metadata and witness records from the Task 0-approved source adapters.
- Produces: `POST /internal/v1/verify-evidence` response containing either a durable `VerificationAttestation` identifier/digest or a structured fail-closed rejection; `getVerificationAttestation({ attestationId, expectedBindings })` for authenticated internal consumers.
- The artifact and witness adapters must expose immutable source identity, content digest, provenance, freshness, effect/no-effect evidence, and source revision. Their concrete providers are selected only after Task 0.

- [ ] **Step 1: Add focused failing tests**
  
  Cover valid artifact plus valid witness; missing artifact; missing witness; digest mismatch; stale source revision; wrong task/tenant/project; wrong audience/purpose; expired evidence; duplicate request JTI; repeated identical request; conflicting digest under the same idempotency key; verifier store unavailable; signing adapter unavailable. Assert no attestation is created for any failure case.

- [ ] **Step 2: Verify relevant failures**
  
  Run: `npx vitest run --config platform-evidence-verifier/vitest.config.js platform-evidence-verifier/cloudflare-test/evidence-verifier.test.js`.
  
  Expected: tests fail because the verifier Worker, durable store, and source adapters are absent.

- [ ] **Step 3: Implement verifier and store**
  
  Authenticate the calling service at the runtime boundary. Fetch artifact and witness evidence through Task 0-approved adapters. Recompute content digests; bind attestation to tenant/project/operation/task/admission, artifact identity/digest, witness identity/digest, policy version, issuer, audience, purpose, issuance/expiry, and JTI. Persist immutable attestation and idempotency record in one local Durable Object transaction. The verifier must not mutate Ledger, Directory, or Registry state.

- [ ] **Step 4: Verify focused pass**
  
  Run the focused Vitest command above.
  
  Expected: a valid source-backed request returns the same durable attestation on exact retry; all missing, mismatched, stale, replay-conflicting, or unavailable-source cases fail closed without partial records.

- [ ] **Step 5: Run integration checks**
  
  Run: `npm test` and `npm run check`.
  
  Expected: existing tests pass; verifier Worker and Durable Object config pass Wrangler dry-run. No live deploy or namespace migration is run.

- [ ] **Step 6: Commit the passing deliverable**
  
  ```bash
  git add platform-evidence-verifier package.json
  git commit -m "feat(terminalization): add independent evidence verifier"
  ```

## Task 3: Ledger Terminal Receipt Issuer and atomic Ledger commit

**Files:**
- Create: `cloud-engineering-connector/platform-ledger-terminal-receipt-issuer/worker.js` (proposed)
- Create: `cloud-engineering-connector/platform-ledger-terminal-receipt-issuer/wrangler.toml` (proposed)
- Create: `cloud-engineering-connector/platform-ledger-terminal-receipt-issuer/vitest.config.js` (proposed)
- Create: `cloud-engineering-connector/platform-ledger-terminal-receipt-issuer/cloudflare-test/ledger-terminal-receipt-issuer.test.js` (proposed)
- Modify: `cloud-engineering-connector/orchestrator-ledger.js`
- Modify: `cloud-engineering-connector/wrangler.toml` only for local/test configuration; no live binding change.
- Reuse: Task 1 contracts and Task 2 attestation lookup.

**Interfaces:**
- Consumes: `POST /internal/v1/issue-ledger-terminal-receipt` with Task ID, Tenant ID, Project ID, Operation ID, Admission ID, expected Task revision, claim/request ID, reservation linkage, expected fencing generation, Completion Review receipt reference, and EV attestation reference/digest. The LTRI must load authoritative Task, Admission, Completion Review, and fence state from the Ledger through an authenticated internal interface; caller-supplied snapshots are never authoritative.
- Produces: immutable `LedgerTerminalReceipt` with signed canonical payload, receipt ID/digest, issuer/key ID/policy version, and Directory delivery outbox reference.
- Ledger method proposed: `commitRegistryTerminalTransition({ expectedTaskRevision, terminalTransition, terminalReceipt, directoryOutboxEvent, expectedFenceGeneration })`.

- [ ] **Step 1: Add focused failing tests**
  
  Assert that non-Registry Task behavior remains unchanged; Registry terminal transition without EV attestation is rejected; stale Task revision is rejected; stale or mismatched fence is rejected; exact retry returns the same receipt; conflicting retry is rejected; receipt cannot be updated/deleted; and Task terminal state, receipt, event, outbox, and fence invalidation either all commit or none commit.

- [ ] **Step 2: Verify relevant failures**
  
  Run: `npx vitest run --config platform-ledger-terminal-receipt-issuer/vitest.config.js platform-ledger-terminal-receipt-issuer/cloudflare-test/ledger-terminal-receipt-issuer.test.js` from `cloud-engineering-connector`.
  
  Expected: missing issuer, receipt store, and atomic commit behavior cause the new tests to fail; existing fail-closed tests remain passing.

- [ ] **Step 3: Implement the issuer and local atomic boundary**
  
  Verify EV attestation and all Task/Admission/Completion Review bindings against authoritative Ledger reads before signing. Do not accept caller-supplied Task or review snapshots as proof. Sign outside the synchronous storage transaction. Inside one Ledger transaction, re-read Task revision and fence generation, compare-and-swap expected values, then persist Task terminal transition, immutable receipt, terminal event, Directory outbox event, and fence invalidation together. On any mismatch, commit none. Delivery is asynchronous and retryable; no Directory or Registry store is written by the Ledger service.

- [ ] **Step 4: Verify focused pass**
  
  Run: `npx vitest run --config platform-ledger-terminal-receipt-issuer/vitest.config.js platform-ledger-terminal-receipt-issuer/cloudflare-test/ledger-terminal-receipt-issuer.test.js` from `cloud-engineering-connector`.
  
  Expected: all atomicity, CAS, replay, conflict, immutability, and crash-boundary tests pass; no path bypasses the existing Registry terminalization guard without a valid receipt commit.

- [ ] **Step 5: Run integration checks**
  
  Run: `npm run test:do`, `npm test`, and `npm run check`.
  
  Expected: existing Ledger and Registry tests pass; no old projection from `getTerminalTaskReceipt` is accepted as the new signed durable receipt.

- [ ] **Step 6: Commit the passing deliverable**
  
  ```bash
  git add orchestrator-ledger.js platform-ledger-terminal-receipt-issuer
  git commit -m "feat(terminalization): issue durable ledger terminal receipts"
  ```

## Task 4: Directory Terminal ACK Issuer and atomic Directory commit

**Files:**
- Create: `cloud-engineering-connector/platform-directory-terminal-ack-issuer/worker.js` (proposed)
- Create: `cloud-engineering-connector/platform-directory-terminal-ack-issuer/wrangler.toml` (proposed)
- Create: `cloud-engineering-connector/platform-directory-terminal-ack-issuer/vitest.config.js` (proposed)
- Create: `cloud-engineering-connector/platform-directory-terminal-ack-issuer/cloudflare-test/directory-terminal-ack-issuer.test.js` (proposed)
- Modify: `cloud-engineering-connector/identity/tenant-directory.js`
- Modify: `cloud-engineering-connector/wrangler.toml` only for local/test configuration; no live binding change.
- Reuse: Task 1 contracts and Task 3 Ledger receipt verifier/transport contract.

**Interfaces:**
- Consumes: `POST /internal/v1/ack-ledger-terminal-receipt` with signed Ledger Terminal Receipt and exact operation/tenant/environment/request digest linkage. DTAI must load the authoritative current operation and acceptance/reservation linkage from Tenant Directory through an authenticated internal interface; caller-supplied Directory snapshots are never authoritative.
- Produces: immutable `DirectoryTerminalAck` with ACK ID/digest, Ledger receipt ID/digest, issuer/key ID/policy version, Directory event ID/revision, inbox deduplication reference, and Registry delivery reference.
- Directory method proposed: `commitDirectoryTerminalAck({ expectedOperationRevision, ledgerReceipt, ack, inboxKey, terminalEvent })`.

- [ ] **Step 1: Add focused failing tests**
  
  Cover valid signed Ledger receipt; unknown/revoked key; wrong issuer/audience/purpose; wrong tenant/operation/request digest; stale Directory revision; duplicate exact receipt; same inbox key with conflicting receipt digest; atomic Inbox + immutable ACK + terminal event/revision; and failure without partial persistence.

- [ ] **Step 2: Verify relevant failures**
  
  Run: `npx vitest run --config platform-directory-terminal-ack-issuer/vitest.config.js platform-directory-terminal-ack-issuer/cloudflare-test/directory-terminal-ack-issuer.test.js` from `cloud-engineering-connector`.
  
  Expected: tests fail because there is no dedicated terminal ACK issuer, durable ACK table, or inbox dedup boundary.

- [ ] **Step 3: Implement issuer and Directory transaction**
  
  Verify Ledger receipt signature and bindings against the authoritative Directory operation and reservation state before writing. Do not accept caller-supplied Directory snapshots as proof. Sign the Directory ACK outside the synchronous transaction. Inside one Directory transaction, revalidate expected operation revision and receipt linkage, then persist inbox dedup, immutable ACK, terminal event, revision, and delivery/observation metadata together. Do not modify the immutable acceptance root or reinterpret legacy outbox flags as terminal proof.

- [ ] **Step 4: Verify focused pass**
  
  Run: `npx vitest run --config platform-directory-terminal-ack-issuer/vitest.config.js platform-directory-terminal-ack-issuer/cloudflare-test/directory-terminal-ack-issuer.test.js` from `cloud-engineering-connector`.
  
  Expected: exact retry returns the same ACK; conflicting digest, stale revision, wrong issuer, or invalid receipt is rejected; no partial records remain after failure.

- [ ] **Step 5: Run integration checks**
  
  Run: `npm run test:do`, `npm test`, and `npm run check`.
  
  Expected: Directory acceptance, reservation, and existing messaging tests remain green; terminal ACK tests prove a separate durable record.

- [ ] **Step 6: Commit the passing deliverable**
  
  ```bash
  git add identity/tenant-directory.js platform-directory-terminal-ack-issuer
  git commit -m "feat(terminalization): add durable directory terminal acknowledgements"
  ```

## Task 5: Registry Consumer and Scope Lock release

**Files:**
- Modify: `cloud-engineering-connector/tenant-registry.js`
- Create: `cloud-engineering-connector/cloudflare-test/tenant-registry-terminal-ack-consumer.test.js`
- Modify: `cloud-engineering-connector/wrangler.toml` only for local/test service bindings; no live binding change.
- Reuse: Task 1 verification, Task 3 Ledger receipt, and Task 4 Directory ACK.

**Interfaces:**
- Registry consumer method proposed: `consumeDirectoryTerminalAck({ operationId, tenantId, environment, requestDigest, expectedRegistryRevision, ledgerReceiptRef, directoryAck })`.
- Produces: immutable Registry Resolution Receipt, terminal event, consumed ACK/JTI record, and Scope Lock release in one Registry-local transaction.

- [ ] **Step 1: Add focused failing tests**
  
  Cover actual signed ACK and Ledger receipt; exact operation/tenant/environment/request digest match; wrong ACK issuer/audience/purpose; missing or stale receipt; wrong Ledger receipt digest; stale Registry revision; replayed ACK; conflicting ACK for same operation; duplicate delivery; and atomicity of ACK consumption + resolution receipt + event + Scope Lock release. Retain tests proving synthetic `terminal: true`, legacy v2 receipts, and acknowledged legacy outbox flags cannot release Scope Lock.

- [ ] **Step 2: Verify relevant failures**
  
  Run: `npx vitest run --config vitest.config.js cloudflare-test/tenant-registry-terminal-ack-consumer.test.js`.
  
  Expected: all real-ACK positive tests fail before integration, while existing fail-closed negative tests pass.

- [ ] **Step 3: Implement the Registry consumer**
  
  Fetch the Ledger receipt and Directory ACK from their authenticated authoritative service interfaces; verify both signatures and all cross-domain bindings before mutation. Do not trust receipt payloads or snapshots solely because they were included in a caller request. Within one Registry transaction, re-read the operation and Scope Lock, compare-and-swap Registry revision, consume ACK/JTI idempotently, persist immutable Resolution Receipt and terminal event, and release Scope Lock only in the same commit. No network call or cryptographic operation runs inside the synchronous storage transaction. A missing service response, timeout, invalid signature, stale revision, or storage error leaves the Scope Lock held.

- [ ] **Step 4: Verify focused pass**
  
  Run the focused Registry terminal ACK consumer Vitest file.
  
  Expected: a real source-backed signed ACK permits one atomic resolution; all synthetic, legacy, replay, mismatch, timeout, and conflict cases remain fail-closed.

- [ ] **Step 5: Run full integration checks**
  
  Run: `npm test` and `npm run check`.
  
  Expected: all existing and new tests pass, including the end-to-end service-boundary test using independent Worker instances and durable stores. The test must not replace real issuer/verifier calls with a fabricated `terminal: true` field.

- [ ] **Step 6: Commit the passing deliverable**
  
  ```bash
  git add tenant-registry.js cloudflare-test/tenant-registry-terminal-ack-consumer.test.js
  git commit -m "feat(terminalization): consume signed directory terminal acknowledgements"
  ```

## Task 6: Staging-only end-to-end proof and recovery validation

**Files:**
- Create: `cloud-engineering-connector/cloudflare-test/terminalization-e2e.test.js`
- Create: `docs/phase-02/TERMINALIZATION_STAGING_ACCEPTANCE_2026-12-21.md`
- Modify: staging-only Wrangler configuration only after a separately approved deployment change.
- No Production configuration or live namespace migration is part of this task.

**Interfaces:**
- Consumes: deployed EV, LTRI, DTAI, Ledger, Directory, and Registry service endpoints with independently authenticated service identities and pinned public-key trust policies.
- Produces: an evidence bundle with exact Worker versions, namespace IDs, request/receipt/ACK/resolution IDs and digests, test results, replay results, failure injection results, and rollback evidence.

- [ ] **Step 1: Add failing end-to-end tests**
  
  Cover the complete artifact → EV attestation → Ledger receipt → Directory ACK → Registry resolution path; exact duplicate delivery; delayed delivery; process restart; stale revision; wrong key/purpose/audience; revoked key; conflicting digest; partial outage at each boundary; and recovery after retry. Assert Scope Lock is held for every incomplete or invalid path.

- [ ] **Step 2: Verify relevant failure**
  
  Run: `npx vitest run --config vitest.config.js cloudflare-test/terminalization-e2e.test.js`.
  
  Expected: local tests fail until all independent services and consumers are integrated.

- [ ] **Step 3: Run staging only after separate authorization**
  
  Confirm staging environment owner, exact script names, namespace IDs, service binding targets, key policy, rollback method, and compatibility with existing data. Obtain explicit authorization for staging deployment and any required staging namespace migration. Without that authorization, do not deploy; keep the task at local test/evidence preparation.

- [ ] **Step 4: Verify staging pass**
  
  Run the approved staging smoke and recovery suite.
  
  Expected: all successful receipts are independently signed and persisted; replay/retry is idempotent; invalid or incomplete evidence never releases Scope Lock; restart and rollback do not lose or duplicate terminalization state.

- [ ] **Step 5: Publish acceptance evidence**
  
  Record exact deployed versions, configuration digests, namespace IDs, run IDs, evidence IDs/digests, all negative tests, and any unknowns. Do not label the system production-ready based on staging success.

- [ ] **Step 6: Commit the acceptance record**
  
  ```bash
  git add cloudflare-test/terminalization-e2e.test.js docs/phase-02/TERMINALIZATION_STAGING_ACCEPTANCE_2026-12-21.md
  git commit -m "test(terminalization): record staging end-to-end evidence"
  ```

## Unresolved Product and Trust Decisions

These decisions are intentionally not silently selected by this plan:

1. **Artifact source:** Which durable artifact store is authoritative, how immutable object versions are identified, and which actor can attest external effects or prove no effect.
2. **Cryptographic profile:** Signature algorithm, canonical encoding profile, key size/curve, signature envelope, and accepted clock-skew window.
3. **Key custody:** Cloudflare-managed secret versus external KMS/HSM, key ownership, signing authorization, public-key distribution, rotation, revocation, compromise response, and recovery.
4. **Service authentication:** Which Cloudflare service-binding or independently verifiable workload identity mechanism authenticates each caller, and how the service identity is bound to the signed issuer claim.
5. **Durable schema evolution:** Versioning strategy and migration/rollback policy for Ledger, Directory, EV, DTAI, and Registry records. No live migration is authorized here.
6. **Retention:** Retention and deletion policy for artifacts, attestations, receipts, ACKs, JTI/inbox deduplication records, and audit evidence.
7. **Staging ownership:** Exact staging account, Worker scripts, namespace IDs, data isolation, deployment owner, and rollback authority.
8. **Operational semantics:** Maximum retry/backoff, outbox retention, dead-letter policy, and operator recovery authority when an upstream issuer is unavailable.

A task that depends on one of these decisions remains blocked until its decision is recorded and the relevant tests are updated to encode it.
