# Registry-specific Terminal Receipt (INT-01C) Implementation Plan

> **For agentic workers:** Execute task-by-task with test-first changes. Keep each task independently reviewable.

**Goal:** Add a distinct, durable, signed Registry-specific terminal receipt for an already-terminal Task, derived from the unchanged Task-level v2 receipt, persisted Completion Review evidence, immutable Registry linkage, and historical Directory reservation.

**Architecture:** `getTerminalTaskReceipt` remains the existing Task-level v2 API and its payload/digest are unchanged. A valid Completion Review first commits the Task terminal state and immutable review evidence. Ledger then issues and persists a separate Registry-specific v1 receipt that nests the Task v2 digest and binds the exact Registry linkage plus historical Directory reservation. TenantRegistry obtains this signed receipt, independently verifies it, and passes it to TenantDirectory for ACK. TenantDirectory atomically records the terminal ACK and changes its Outbox to ACKNOWLEDGED; TenantRegistry releases the Scope Lock only after verifying the Directory ACK. The Task is not transitioned again after ACK.

**Tech Stack:** Cloudflare Durable Objects, SQLite migrations, JavaScript ES modules, Ed25519 compact assertions, Vitest.

**Spec:** `docs/architecture/2026-12-10-platform-admission-registry-ledger-integration-contract.md` — sections 5–8, especially INT-01C, REG-LINK-13 through REG-LINK-28, and section 11 stop conditions.

## Global Constraints

- Preserve the Task-level `getTerminalTaskReceipt` v2 payload and digest exactly.
- Registry authorization must use a separate `getRegistryTerminalReceipt` API; Task ID alone never implies Registry authorization.
- Registry terminal authorization is a separate post-terminal receipt; a valid Completion Review may terminalize a Registry-bound Task, but that Task receipt alone never authorizes Directory ACK or Scope Lock release.
- Bind the exact tenant, project, task, environment, operation, outbox, attempt, request digest, admission ID, claim request/principal/JTI/generation/lease, and Registry linkage digest.
- Include the historical Directory reservation assertion and its digest; verify the reservation linkage before issuing the terminal receipt.
- Use a dedicated Ledger terminal-receipt Ed25519 key; never reuse Registry reservation, Worker Assertion, Validation Receipt, or Platform Admission Signer keys.
- Missing signing configuration, missing proof, invalid proof, unknown key, invalid signature, or scope mismatch must fail closed.
- Persist the signed receipt immutably so retries return the exact same assertion and digest.
- The assertion's maximum 120-second lifetime bounds its issuance window; the signed receipt is a durable attestation, not a short-lived bearer token. Consumers verify it at its signed `iat` (and reject future-issued assertions), then enforce the full scope tuple and idempotent receipt digest. This preserves safe crash recovery after the assertion's `exp`.
- No Directory ACK, Outbox transition, Scope Lock release, schema deployment, merge, or production mutation in INT-01C.

## Review Focus

- Nonterminal Task, UNKNOWN/NOT_FOUND Task, or COMPLETED Task with incomplete Completion Review must produce no Registry terminal receipt.
- Tenant/project/task/environment/operation/outbox/attempt/generation/request-digest substitution must be rejected.
- Missing, malformed, rotated, revoked, or unavailable signing keys must fail closed.
- Concurrent creation and exact replay must produce one immutable receipt; conflicting replay must return conflict.
- Exact retries return the same immutable Registry receipt and assertion. Directory ACK is idempotent and binds the receipt digest; Scope Lock remains held until TenantRegistry verifies that ACK.
- The existing Task-level v2 API and its exact digest must remain unchanged for Registry and non-Registry Tasks.

---

### Task 1: Terminal assertion contract

**Files:**
- Create: `cloud-engineering-connector/identity/orchestrator-registry-terminal-receipt.js`
- Test: `cloud-engineering-connector/test/orchestrator-registry-terminal-receipt.test.js`

**Interfaces:**
- `createOrchestratorRegistryTerminalReceiptAssertion(privateJwk, keyId, claims)`
- `verifyOrchestratorRegistryTerminalReceiptAssertion(assertion, publicKeys, keyStatus, expected, nowMs)`

- [ ] Write tests for valid Ed25519 assertion, exact claims, wrong key, tampered signature, expired assertion, malformed JWK, unknown key, and verify-only historical replay.
- [ ] Run the focused test and confirm it fails because the helper is absent.
- [ ] Implement the minimal helper with a dedicated assertion prefix, issuer, audience, operation, exact claim allowlist, and bounded lifetime.
- [ ] Run the focused test and confirm it passes.

### Task 2: Immutable Ledger receipt storage

**Files:**
- Modify: `cloud-engineering-connector/orchestrator-ledger.js`
- Test: `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-admission.test.js`

**Interfaces:**
- Add schema migration v34 for `orchestrator_registry_terminal_receipts`.
- Store canonical payload JSON, receipt digest, signed assertion, assertion digest, key ID, JTI, issue/expiry times, and the exact Registry scope tuple.
- Enforce immutable update/delete/replace triggers and unique scope identity.

- [ ] Write tests for migration shape, immutable rows, duplicate exact replay, conflicting replay, and missing signing configuration.
- [ ] Run focused tests and confirm failure.
- [ ] Add migration v34 and schema-integrity checks.
- [ ] Run focused tests and confirm pass.

### Task 3: Separate Registry-specific terminalization API

**Files:**
- Modify: `cloud-engineering-connector/orchestrator-ledger.js`
- Test: `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-admission.test.js`

**Interface:**
- Add `issueRegistryTerminalReceipt({ taskId, tenantId, projectId })`, which derives the terminal Task v2 receipt and historical Directory proof, signs and immutably persists the Registry-specific v1 receipt; exact retry returns the original assertion.
- Keep `getTerminalTaskReceipt({ taskId, tenantId, projectId })` unchanged at v2.
- The Registry-specific v1 payload binds the Task-level v2 receipt digest and full receipt, actual terminal state/version/update time, persisted Completion Review receipt identity/report digest, exact Registry linkage tuple, historical reservation proof, canonical receipt digest, and signed Ledger assertion.
- Add a read-only retrieval method for the persisted Registry terminal receipt; exact retries return the same signed assertion.

- [ ] Add regression tests proving the Task-level API remains v2 and does not contain Registry proof.
- [ ] Add tests proving missing Completion Review, stale Task version, unsupported terminal target, and missing/incorrect Registry linkage produce no Registry terminalization receipt.
- [ ] Add a real TenantDirectory Durable Object integration test for valid historical proof retrieval and bind it to the proposed terminal state.
- [ ] Add exact replay and conflicting replay tests.
- [ ] Implement the API using the immutable receipt store and dedicated signing configuration.
- [ ] Run focused tests and confirm pass.

### Task 4: TenantRegistry consumer verification

**Files:**
- Modify: `cloud-engineering-connector/tenant-registry.js`
- Test: `cloud-engineering-connector/cloudflare-test/tenant-registry.test.js`

**Interface:**
- Verify the nested Task-level v2 receipt digest.
- Verify the Registry-specific receipt digest and exact linkage tuple.
- Independently verify the Directory reservation assertion and Ledger terminal assertion using separately configured public-key sets.
- Call `issueRegistryTerminalReceipt` followed by read-only `getRegistryTerminalReceipt`; never treat the Task-level v2 receipt as Registry authorization.

- [ ] Add tests for valid Registry receipt, wrong root tuple, substituted linkage, tampered Ledger signature with recomputed public digests, missing keys, and v2 Task receipt compatibility.
- [ ] Implement the consumer verification and switch the Registry admission path to the distinct Ledger API.
- [ ] Keep the existing Directory ACK and TenantRegistry unlock gate fail-closed; INT-01C does not implement ACK.

### Task 5: Verification and handoff

- [ ] Run the complete Cloud Engineering Connector CI on the exact head.
- [ ] Run Full History Secret Scan and verify PR diff, fetched refs/reachable commits, and merge-resolution coverage.
- [ ] Update this PR body with exact SHA and workflow evidence.
- [ ] Confirm no Directory ACK, Outbox mutation, Scope Lock release, merge, deploy, or production change occurred.
- [ ] Hand off the signed Registry receipt contract to INT-01D for atomic Directory ACK.
