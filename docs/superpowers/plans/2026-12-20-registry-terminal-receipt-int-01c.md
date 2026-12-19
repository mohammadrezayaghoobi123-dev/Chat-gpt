# Registry-specific Terminal Receipt (INT-01C) Implementation Plan

> **For agentic workers:** Execute task-by-task with test-first changes. Keep each task independently reviewable.

**Goal:** Add a distinct, durable, signed Registry-specific terminalization receipt for a proposed terminal transition, derived from the immutable Task Admission Receipt, persisted Completion Review evidence, Registry linkage, and historical Directory reservation.

**Architecture:** `getTerminalTaskReceipt` remains the existing Task-level v2 API and must not carry Registry authorization semantics. A separate Registry terminalization operation is prepared before the Task reaches a terminal state: it persists the Completion Review receipt, binds the proposed terminal state and current Task version, adds the immutable Registry linkage and historical Directory reservation proof, then signs and persists the canonical receipt with a dedicated Orchestrator Ledger Ed25519 key. Directory ACK and the final Task transition are separate gates; TenantRegistry later verifies the persisted Registry receipt and Directory ACK before releasing its own Scope Lock.

**Tech Stack:** Cloudflare Durable Objects, SQLite migrations, JavaScript ES modules, Ed25519 compact assertions, Vitest.

**Spec:** `docs/architecture/2026-12-10-platform-admission-registry-ledger-integration-contract.md` — sections 5–8, especially INT-01C, REG-LINK-13 through REG-LINK-28, and section 11 stop conditions.

## Global Constraints

- Preserve the Task-level `getTerminalTaskReceipt` v2 payload and digest exactly.
- Registry authorization must use a separate `getRegistryTerminalReceipt` API; Task ID alone never implies Registry authorization.
- A Registry terminalization receipt is a pre-transition authorization: it binds the current Task state/version and proposed terminal state. For `COMPLETED`, it requires a valid persisted Completion Review receipt before the final Task transition.
- Bind the exact tenant, project, task, environment, operation, outbox, attempt, request digest, admission ID, claim request/principal/JTI/generation/lease, and Registry linkage digest.
- Include the historical Directory reservation assertion and its digest; verify the reservation linkage before issuing the terminal receipt.
- Use a dedicated Ledger terminal-receipt Ed25519 key; never reuse Registry reservation, Worker Assertion, Validation Receipt, or Platform Admission Signer keys.
- Missing signing configuration, missing proof, invalid proof, unknown key, invalid signature, or scope mismatch must fail closed.
- Persist the signed receipt immutably so retries return the exact same assertion and digest.
- No Directory ACK, Outbox transition, Scope Lock release, schema deployment, merge, or production mutation in INT-01C.

## Review Focus

- Nonterminal Task, UNKNOWN/NOT_FOUND Task, or COMPLETED Task with incomplete Completion Review must produce no Registry terminal receipt.
- Tenant/project/task/environment/operation/outbox/attempt/generation/request-digest substitution must be rejected.
- Missing, malformed, rotated, revoked, or unavailable signing keys must fail closed.
- Concurrent creation and exact replay must produce one immutable receipt; conflicting replay must return conflict.
- A retry after Directory ACK must return the persisted receipt without requiring the historical Directory Scope Lock to remain present; the final Task transition must require the exact persisted Directory ACK.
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
- Add a dedicated Registry terminalization preparation operation that consumes a validated Completion Review request/report and returns a persisted Registry-specific v1 receipt.
- Keep `getTerminalTaskReceipt({ taskId, tenantId, projectId })` unchanged at v2.
- The Registry-specific v1 payload binds the Task Admission Receipt digest, current Task state/version, proposed terminal state, persisted Completion Review receipt identity/digest, exact Registry linkage tuple, historical reservation proof, canonical receipt digest, and signed Ledger assertion.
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
- Call `getRegistryTerminalReceipt`, never treat the Task-level receipt as Registry authorization.

- [ ] Add tests for valid Registry receipt, wrong root tuple, substituted linkage, tampered Ledger signature with recomputed public digests, missing keys, and v2 Task receipt compatibility.
- [ ] Implement the consumer verification and switch the Registry admission path to the distinct Ledger API.
- [ ] Keep the existing Directory ACK and TenantRegistry unlock gate fail-closed; INT-01C does not implement ACK.

### Task 5: Verification and handoff

- [ ] Run the complete Cloud Engineering Connector CI on the exact head.
- [ ] Run Full History Secret Scan and verify PR diff, fetched refs/reachable commits, and merge-resolution coverage.
- [ ] Update this PR body with exact SHA and workflow evidence.
- [ ] Confirm no Directory ACK, Outbox mutation, Scope Lock release, merge, deploy, or production change occurred.
- [ ] Hand off the signed Registry receipt contract to INT-01D for atomic Directory ACK.
