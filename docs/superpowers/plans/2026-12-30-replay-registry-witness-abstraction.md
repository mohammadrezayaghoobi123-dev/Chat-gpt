# Replay Registry Witness Protocol Abstraction Implementation Plan

> **For agentic workers:** Execute task-by-task with test-driven development. Every implementation task requires a watched RED run before the minimal GREEN change.

**Goal:** Define a provider-neutral Witness/Anchor protocol contract and deterministic in-memory fakes that prove idempotency, identity uniqueness, per-shard CAS, append-only retrieval, and ambiguous-response recovery without connecting any runtime.

**Architecture:** Export frozen typed outcome constants and JSDoc port contracts from a small contract module. Keep deterministic Witness and Anchor implementations in test-only fake modules with independent in-memory state and injected signing/verification callbacks; never bind them to the Worker or Durable Object.

**Tech Stack:** Existing JavaScript ESM, Node.js 22+, `node:test`, existing Phase B `computeReplayEventHash`, no new dependencies.

**Spec:** `cloud-agent/docs/replay-registry-recovery-anti-rollback-design.md`, especially invariants I-01–I-10, sections 6–8, RR-001–RR-026, and Phase C in section 13.

## Global Constraints

- Work only on `feat/replay-registry-witness-abstraction-20261230`, stacked on PR #896 exact HEAD `bde3f0aeca85ee65b8c3e7ad9321b0b100d8d0cd`.
- No Worker route, `ReplayRegistry.fetch()`, Durable Object schema, Wrangler binding, consumer, or production code-path integration.
- No network/provider dependency, live service, secret, signing-key provisioning, database migration, or deployment.
- Test-only sign/verify callbacks are explicit fakes; they are not cryptographic or operational evidence.
- Preserve full event history, operation-ID idempotency, identity uniqueness, and per-shard sequence/hash CAS.
- `anti_replay_status=NOT_IMPLEMENTED` remains unchanged.

## Review Focus

- Reusing an operation ID with a changed canonical request hash must never mutate the original receipt.
- A workflow identity must keep its first digest across new operation IDs and concurrent calls.
- A stale or racing expected shard head must not allocate a sequence or mutate indexes.
- A response lost after a Witness or Anchor commit must be resolvable using the same operation ID and full identity.
- Anchor must reject invalid signatures, sequence gaps, altered duplicates, and same-sequence forks; it must retain the complete event archive.

---

### Task 1: Witness port contract and deterministic Memory Witness

**Files:** Create `cloud-agent/src/replay-witness-contract.js`, `cloud-agent/test/fakes/memory-witness.js`, and `cloud-agent/test/replay-witness-memory.test.js`; modify `cloud-agent/package.json`.

**Interfaces:**
- Export `WITNESS_OUTCOME`: `CONSUMED`, `REPLAY`, `IDENTITY_CONFLICT`, `OPERATION_CONFLICT`, `CAS_MISMATCH`, `UNAVAILABLE`.
- Export JSDoc port typedefs for `append`, `lookup`, `getHead`, and `readEvents`.
- `createMemoryWitness({ signEvent, faults })` returns those methods; `signEvent(event, eventHash)` is an injected test callback returning a 64-byte `Uint8Array`.
- `append(request)` binds namespace, shard-map version, shard, epoch, operation ID, request hash, full identity, record digest, and expected head.
- `lookup({ namespace, operation_id, identity })` reports namespace-wide operation and identity status; `lookupIdentity({ namespace, identity })` independently resolves the first consuming binding across all epochs.

- [x] **Step 1: Write failing tests** for first CONSUMED append, same-operation idempotency, same-identity REPLAY, changed-digest IDENTITY_CONFLICT, changed-request OPERATION_CONFLICT, stale-head CAS rejection, concurrent same-shard appends, dropped response after commit, unavailable Witness, ordered full-range retrieval, namespace isolation, namespace-wide identity lookup, and cross-epoch operation/identity retries including concurrent old/new-epoch submissions.
- [x] **Step 2: Run** `node --test cloud-agent/test/replay-witness-memory.test.js`. RED was observed for the initial-shard CAS side effect, missing epoch comparison, and map-scoped operation/identity indexes. After repair, the focused matrix is green.
- [ ] **Step 3: Implement** the frozen outcome contract and in-memory fake. Use Phase B JCS/hash primitives, per-shard event arrays and heads, a namespace-scoped operation index, and a namespace-wide canonical-identity index independent of shard/epoch. Event streams remain scoped by namespace + shard-map version + shard. Serialize by operation key and identity key; re-check the full shard head after any awaited signer callback before committing.
- [ ] **Step 4: Run** the focused test file; PASS on exact HEAD (91/91 Node tests overall) without weakening assertions.
- [ ] **Step 5: Commit** as `feat(replay-registry): add deterministic memory Witness port`.

### Task 2: Anchor port and deterministic append-only Memory Anchor

**Files:** Modify `cloud-agent/src/replay-witness-contract.js`; create `cloud-agent/test/fakes/memory-anchor.js` and `cloud-agent/test/replay-anchor-memory.test.js`; modify `cloud-agent/package.json`.

**Interfaces:**
- Export `ANCHOR_OUTCOME`: `ANCHORED`, `INVALID_SIGNATURE`, `CAS_MISMATCH`, `GAP`, `FORK`, `UNAVAILABLE`.
- `createMemoryAnchor({ verifyEvent, faults })` returns `append`, `lookup`, `getHead`, and `readEvents`.
- `verifyEvent(event, eventHash, signature)` is an injected deterministic test callback; the fake must not claim Ed25519 or retention-lock guarantees.
- Anchor stores the complete signed event envelope and a deterministic test-only attestation reference.

- [ ] **Step 1: Write failing tests** for valid append, duplicate idempotency, invalid signature rejection, expected-head mismatch, sequence gap, same-sequence fork, dropped response after commit and lookup, unavailable Anchor, and complete ordered archive retrieval.
- [ ] **Step 2: Run** `node --test cloud-agent/test/replay-anchor-memory.test.js`. RED was observed against the scaffold: the Anchor behavior tests failed until append, verification, CAS, fork/gap and recovery behavior was implemented.
- [ ] **Step 3: Implement** the in-memory append-only Anchor fake with independent per-shard heads and event archives. Reject invalid signature callbacks before mutation; enforce contiguous sequence and previous-hash linkage.
- [ ] **Step 4: Run** the focused test file; all Anchor adversarial cases pass in exact-head CI.
- [ ] **Step 5: Commit** as `feat(replay-registry): add deterministic memory Anchor port`.

### Task 3: Standard checks and whole-phase verification

**Files:** Modify `cloud-agent/package.json`; modify the design document only if a factual Phase C status note is needed.

- [ ] **Step 1:** Include both new test files and source modules in `test:node` and `check`.
- [ ] **Step 2:** `npm run check`: PASS in exact-head Cloud Agent CI.
- [ ] **Step 3:** `npm test`: Node and Workers runtime suites PASS in exact-head CI (91 Node tests; 5 runtime files).
- [ ] **Step 4:** Run `git diff --check`; inspect changed files and confirm no Worker route, Wrangler, secret, schema, or consumer changes.
- [ ] **Step 5:** Exact-head Cloud Agent CI and Full History Secret Scan PASS; PR remains Draft and unmerged.



## Exact-head completion evidence

- Code/test HEAD: `11be2a889edcb2f29f3031a833db11ef4a9f1bb5`.
- Cloud Agent CI run `52833639382`: SUCCESS — 91/91 Node tests; 5/5 Workers runtime test files; `npm run check` and syntax checks passed.
- Full History Secret Scan run `52833639282`: SUCCESS — 12,084 commits scanned; zero baseline leaks; 275 merge resolutions covered (274 eligible, 0 unsupported, 0 unscanned); exact 35-coordinate necessity manifest passed.
- Local Windows full runtime suite was not independently completed because the isolated worktree lacks the Vitest executable; the exact-head GitHub CI ran all runtime suites successfully.
- Phase C completion is limited to deterministic protocol fakes. It does not establish independent Witness/Anchor services, external signer custody, retention lock, key custody, or production anti-replay.

## Completion Boundary

Phase C is complete only when both fakes and their adversarial tests pass on the exact branch HEAD and CI passes. This does not implement an independent Witness/Anchor service, cryptographic signer, retention-locked storage, legacy baseline seed, durable Registry intent, recovery, anti-rollback, or runtime integration.