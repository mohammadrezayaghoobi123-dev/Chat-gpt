# AT-002 — Artifact Ownership and Durable Handoff Contract

**Status:** Proposed integration contract; branch-only; not production-ready.
**Decision:** Combined Model A+C.
**Scope:** Result-artifact identity, ownership, persistence, Ledger binding, independent verification, and crash recovery.
**Non-goals:** Implementing a production object store, changing Production configuration, provisioning secrets, or claiming cross-repository runtime integration.

## 1. Decision and authority model

AT-002 combines two complementary responsibilities:

- **A — Backend logical authority:** the Master Brain Backend is the intended owner of the tenant-scoped Artifact record, lifecycle, authorization policy, retention policy, and logical association to a Task. This ownership becomes effective only after a concrete Backend runtime, persistence layer, tenant authorization contract, and deployment owner are verified.
- **C — Independent durable storage:** a replaceable Artifact Storage adapter owns the physical bytes and provides durable write, exact-object read-back, integrity checking, and recovery primitives. The initial implementation may be local or provider-backed, but the interface must not encode a single vendor.

The two layers are not competing authorities. Backend owns the logical Artifact identity and policy; Storage owns bytes. Orchestrator Ledger owns Task/Lease state and stores only an immutable Artifact Manifest reference plus digest. The Executor is a replaceable execution client and must not become an Artifact registry or final verifier. MCP Hub remains a memory-tool adapter and is not an Artifact or Ledger authority.

**Important qualification:** the current cross-system authority audit reports Master_Brain main as template/governance baseline and its runtime candidate as branch-only. Therefore Backend ownership is a target authority boundary, not a claim that the current main branch already implements it.

## 2. Required identifiers and immutable manifest

Every artifact must have a server-issued, opaque `artifactId` and an immutable manifest containing:

- `schemaVersion`
- `artifactId`
- `tenantId`, `projectId`, `taskId`
- `producerId` and `producerKind`
- `mediaType`
- `byteLength`
- `digestAlgorithm` (initially `sha256`)
- `digest` (lowercase 64-character SHA-256 hex)
- `storageObjectKey` (opaque, server-generated; never a client path)
- `createdAt`
- `retentionClass`
- `state`

The manifest is immutable after finalization. Corrections create a new artifact/version and an explicit supersession relation; they never overwrite the bytes addressed by an existing finalized manifest.

The digest is computed by the trusted storage boundary from the exact bytes accepted, not trusted from an Executor-supplied claim. The Executor may provide a claimed digest as a hint, but it is not authoritative evidence.

## 3. Scope and authorization

All operations require authenticated principal context and exact tenant/project/task scope. Authorization must be enforced by the Backend logical authority and independently constrained by storage access grants.

- Never derive tenant identity from an artifact ID, object key, filename, prompt, or untrusted metadata.
- Never accept a caller-selected storage bucket, filesystem path, or object key.
- Deny cross-tenant and cross-project reads even when the caller knows an artifact ID or digest.
- Bind every artifact to exactly one Task scope at creation. Rebinding requires a new artifact record and an audited operation.
- Keep Executor worker credentials, Ledger worker assertions, end-user membership proofs, and Backend API credentials distinct.
- Storage grants must be narrow, short-lived, object-specific, and read/write-purpose-specific. Do not expose long-lived storage credentials to Executor or MCP tools.

## 4. Storage adapter contract

The replaceable adapter must expose equivalent semantics to:

1. `putIfAbsent(objectKey, bytes, expectedDigest)` — immutable conditional creation; identical retries are idempotent, conflicting bytes fail closed.
2. `head(objectKey)` — return object existence, byte length, and provider checksum metadata where trustworthy.
3. `read(objectKey)` — retrieve the exact stored bytes through an authorized service identity.
4. `delete(objectKey, precondition)` — conditional deletion only after retention and reference checks.
5. `health()` — bounded dependency health; health success is not proof that a particular object exists.

The adapter must not silently overwrite an existing key. It must surface timeout/unknown outcomes distinctly from definite failure. Provider ETags are not assumed to be SHA-256 unless the provider contract proves that property for the selected upload mode.

## 5. Durable write and read-back protocol

Artifact finalization follows this order:

1. Backend authenticates the producer and authorizes the exact tenant/project/task scope.
2. Backend creates an idempotent upload intent with a server-generated artifact ID and object key.
3. Storage writes the bytes using conditional immutable creation.
4. Storage performs a fresh read through the independent read path.
5. The verifier hashes the bytes actually read and checks digest and byte length against the upload intent.
6. Backend atomically finalizes the immutable manifest as `DURABLE_VERIFIED` only after successful read-back.
7. Only then may the Backend issue a signed, scope-bound manifest reference for Ledger registration.

A successful upload response, provider acknowledgement, HEAD response, client-supplied digest, or existence of a manifest alone is insufficient to establish durable verified content.

The read-back verifier must use a distinct read operation and must not simply echo the digest computed before upload. Independence here means a separately executed retrieval and hash of the stored bytes; it does not require a separate human reviewer.

## 6. Ledger binding and state transition

The Ledger stores only bounded metadata/reference, never artifact bytes:

- artifact ID and manifest version
- tenant/project/task scope
- manifest digest
- manifest issuer/key ID and signature or equivalent authenticated binding
- verification status and timestamp

The Ledger must validate the signed manifest binding, exact Task scope, digest format, and allowed artifact state. The Ledger must not trust an arbitrary URL or storage object key supplied by the Executor.

**VERIFYING gate:** a transition to `VERIFYING` must require at least one valid, finalized, scope-matching artifact manifest whose independent read-back has succeeded. A bare `resultDigest` is not sufficient. Until that verifier exists, both the Gateway and the authoritative Ledger reject `VERIFYING`; the Ledger consumes a valid one-time Worker Assertion before returning `ARTIFACT_VERIFICATION_UNAVAILABLE`, preserving authentication and replay controls without mutating Task, Lease, or outbox state. `artifactRefs` remain optional syntax-level input and are never treated as proof.

The Ledger remains the sole owner of Task/Lease state. The Backend cannot directly mark a Task complete, and a human reviewer is not a mandatory completion dependency. Completion is eligible only when the Ledger receives a cryptographically bound, scope-matched artifact-verification result and a machine-verifiable policy/evidence decision that satisfies versioned acceptance rules. The Ledger alone enforces the final state transition; missing, contradictory, stale, or unverifiable evidence leaves the Task nonterminal/UNKNOWN and must never be interpreted as success. The decision issuer, policy version, and trust boundary must be explicitly configured and receiver-enforced before COMPLETED can be enabled.

## 7. Crash consistency and reconciliation

No distributed transaction is claimed across Backend, Storage, and Ledger. Use an explicit recoverable state machine:

- `INTENT_CREATED`
- `UPLOAD_PENDING`
- `OBJECT_WRITE_UNKNOWN`
- `OBJECT_STORED_UNVERIFIED`
- `READBACK_PENDING`
- `DURABLE_VERIFIED`
- `LEDGER_REGISTER_PENDING`
- `LEDGER_REGISTERED`
- `QUARANTINED`
- `EXPIRED`

Recovery rules:

- Crash before object write: retry the same intent and object key.
- Timeout during object write: mark `OBJECT_WRITE_UNKNOWN`; inspect/read the exact key before retrying. Never assume failure and overwrite.
- Object exists but manifest not finalized: read-back, verify, then finalize idempotently.
- Manifest finalized but Ledger registration unknown: query Ledger by idempotency key/reference before retrying registration.
- Ledger reference exists but object is missing or unreadable: quarantine the artifact and Task evidence; do not enter or remain in `VERIFYING`.
- Conflicting bytes at an immutable key: quarantine and raise an integrity incident; never overwrite to make the check pass.
- Orphan object with no valid intent/manifest: quarantine and garbage-collect only after a conservative grace period and a complete reference scan.
- Any inconclusive recovery result remains `UNKNOWN`/quarantined. UNKNOWN is neither success nor failure.

Every mutation is idempotent under a stable operation ID. Retries must preserve tenant/project/task scope, artifact ID, manifest version, and expected digest.

## 8. Retention, deletion, and privacy

Deletion is a policy-controlled lifecycle operation, not a direct Executor capability. Before deleting bytes, the Backend must prove that no live Ledger reference, active review, legal hold, retention rule, or recovery intent requires them. Use tombstones and delayed garbage collection. Record who authorized deletion, the policy decision, and the result without logging secrets or artifact contents.

## 9. Required tests — hostile acceptance matrix

| Threat / failure | Required assertion |
| --- | --- |
| Digest supplied without artifact | VERIFYING rejected |
| Artifact from another tenant/project/task | Rejected at Backend and Ledger boundary |
| Correct ID, wrong worker/principal | Read denied |
| Storage write acknowledged but read-back fails | Not DURABLE_VERIFIED; no Ledger binding |
| Object bytes mutate after manifest finalization | Read-back mismatch; quarantine |
| Duplicate upload with same bytes | Idempotent success, one immutable manifest |
| Duplicate upload with different bytes | Conflict; original bytes unchanged |
| Crash after object write before manifest finalization | Recovery discovers and verifies exact object |
| Crash after manifest finalization before Ledger registration | Idempotent Ledger reconciliation |
| Ledger reference exists but object is missing | Quarantine; VERIFYING blocked |
| Concurrent finalization attempts | Exactly one immutable manifest version |
| Expired or revoked read grant | Read denied; no fallback to broad credentials |
| Malformed/oversized manifest | Rejected before persistence |
| Storage provider returns opaque ETag | Never treated as SHA-256 without proof |
| Orphan cleanup races with new reference | Conditional delete fails safely |
| Backend unavailable | No bypass through MCP or direct object access |

Tests must include deterministic fault injection at every boundary, restart/replay tests, tenant-isolation tests, and exact-head CI evidence.

## 10. Implementation sequence and exit criteria

### AT-002.1 — Contract and gap closure
- Freeze this manifest schema and state machine.
- Update the Executor Gateway contract so `VERIFYING` requires authenticated artifact manifest references, not only a digest.
- Add negative tests proving digest-only transitions fail.

### AT-002.2 — Backend logical authority
- Identify and verify the actual Master_Brain runtime entry point, persistence, authentication, tenant authorization, and deployment owner.
- Implement artifact intents, immutable manifests, authorization, retention, and idempotency.
- Do not infer runtime readiness from template files or a draft ADR.

### AT-002.3 — Storage adapter
- Implement one free/local-first adapter behind the interface, with durable semantics explicitly documented for its deployment environment.
- Add immutable writes, read-back, digest calculation, and fault injection.
- Keep provider-specific behavior behind the adapter.

### AT-002.4 — Ledger registration
- Add authenticated, signed manifest registration and scope validation.
- Persist only bounded manifest references in Ledger.
- Require the verified reference for `VERIFYING`.

### AT-002.5 — Recovery and hostile audit
- Implement reconciliation workers/operations and quarantine handling.
- Run the full hostile acceptance matrix against exact integration SHAs.
- Reconcile all affected repositories before any merge or deployment decision.

Exit criteria require exact source SHAs, tests on the combined candidate, a demonstrated durable read-back, cross-tenant denial, restart recovery, and a verified Ledger-to-Backend manifest binding. Documentation, mocks, isolated CI, or a provider upload acknowledgement alone do not satisfy these criteria.

## 11. Current evidence and explicit unknowns

At the inspected Chat-gpt PR #603 source HEAD `8aca40a7279ac68d28518d1b5b10564c78579130` (before this documentation refresh):

- The Gateway validates evidence syntax but rejects every `VERIFYING` request with HTTP `503 ARTIFACT_VERIFICATION_UNAVAILABLE` before creating a Worker Assertion or calling the Ledger.
- `artifactRefs` remain optional syntax-level input and are not accepted as proof of durable storage or manifest authenticity.
- The previous positive test that accepted a fabricated `artifact://...` reference was replaced by negative tests asserting the 503 response and zero Ledger calls.
- The Ledger independently rejects direct `VERIFYING` calls after validating and consuming a one-time Worker Assertion. Tests verify unauthenticated callers receive `AUTHENTICATED_WORKER_REQUIRED`, valid callers receive `ARTIFACT_VERIFICATION_UNAVAILABLE`, replayed assertions are rejected, and Task state/version plus the active Lease remain unchanged.
- The Backend dependency is `mohammadrezayaghoobi123-dev/Master_Brain` PR #2, not PR #2 in the Chat-gpt repository. Its current head is `fa99a5e662d8c6d903296af4ee670beb4131df6a`; Backend main remains `489d086d38f46165084c7b6c5bf918be83f9fa0a`.
- Backend PR #2's exact-head hostile source review records a static shared `API_TOKEN`, caller-supplied `source.user_id`, and no tenant principal, Task Admission, lease-fencing, task-result, Artifact Registry, or tenant-scoped persistence schema. Its 120-item Production checklist remains `0 complete / 120 open`; runtime CI success does not override this release gate.
- Backend PR #19 (`5befeb7d08cc9c268e8025b8ff49d2c649268453`) is stacked on PR #2 and adds privacy-bounded auth/rate-limit audit events only. Hub PR #54 pins that Backend candidate for the BrainEntry contract test; it does not prove tenant authorization, Task Admission, lease fencing, semantic retrieval, or AT-002.

Therefore AT-002 remains **NOT IMPLEMENTED / NOT VERIFIED** at runtime. This document fixes the intended contract and implementation gates; it does not upgrade the system's operational status.


## 12. Manifest authenticity, key lifecycle, and replay resistance

The phrase "signed manifest" above is a security requirement, not an implementation detail that may be left to an arbitrary adapter.

- The Backend issues a canonical, versioned manifest envelope. The signing input is the exact canonical byte representation of the manifest claims; the signature is not computed over an ad-hoc JSON serialization.
- The envelope includes `issuer`, `keyId`, `audience` (the Orchestrator Ledger), `issuedAt`, `expiresAt`, `manifestVersion`, and a unique `registrationId`, in addition to the immutable artifact claims.
- The initial asymmetric signature suite is Ed25519. If the selected production runtime cannot import, sign, and verify this suite using its supported cryptographic API, implementation is blocked pending a reviewed suite decision; there is no silent downgrade to unsigned references, shared worker credentials, or an unreviewed algorithm.
- Ledger maintains a pinned Backend public-key trust set with explicit key IDs, activation windows, and revocation state. Private signing keys remain only in the Backend's protected secret boundary. Executor, Executor Gateway callers, MCP Hub, and Storage adapters never receive them.
- Ledger verifies issuer, audience, key status, signature, issue/expiry window, manifest schema version, exact tenant/project/task binding, artifact state, digest, and registration ID before accepting a reference.
- Repeating the same registration ID with byte-identical claims is idempotent. Reusing it with different claims is a hard conflict. Expired, revoked, unknown-key, wrong-audience, wrong-scope, or invalid-signature envelopes fail closed.
- Key rotation requires an overlap window in which old and new public keys are both explicitly trusted; retirement/revocation is recorded and tested. A key ID alone is never proof of trust.

The Ledger may persist a bounded immutable snapshot of the verified signed manifest claims and signature, plus the opaque Backend artifact reference and digest. It must not dereference caller-supplied arbitrary URLs or trust a mutable Backend lookup as a substitute for the signed snapshot.

## 13. Additional security and operational gates

- Storage transport must use authenticated TLS. Stored objects must be encrypted at rest by the selected provider or deployment boundary; key ownership, rotation, backup, and recovery must be documented before production use.
- Upload and read operations require bounded byte limits, media-type allowlists where applicable, per-tenant quotas, and explicit timeout behavior. A quota or size rejection must not leave a manifest in `DURABLE_VERIFIED`.
- Artifact content is untrusted input. Reviewers and downstream tools must treat it as data, never as executable instructions; previews and parsers require format-specific limits and isolation.
- Logs and audit records contain identifiers, state transitions, digests, and bounded reason codes only. They must not contain artifact bytes, signed URLs, bearer credentials, private keys, or sensitive payload excerpts.
- Backup/restore tests must prove that a restored Backend manifest and Storage object still match by digest and scope. A database backup without corresponding object retention is not a successful artifact backup.
- The independent verifier is logically separate from the write acknowledgement path. It may run within a distinct service identity or isolated process, but must fetch the stored object afresh and calculate the digest from returned bytes. A shared helper that merely returns the pre-upload digest does not meet the requirement.


## 14. Cross-repository hostile re-verification — 2026-12-06

This section supersedes earlier Backend and Gateway evidence references in this document where their SHAs differ.

### Chat-gpt Executor Gateway

- Repository: `mohammadrezayaghoobi123-dev/Chat-gpt`.
- PR #603 branch: `feature/platform-admission-executor-integrated-20261205`.
- Verified source HEAD before this documentation refresh: `6e4bd94fa98c6ead3f7a5a69d894f76c38760c16`.
- Gateway source blob: `518e1fd2d5866ddd9164ecd6bf0854595965c3bd`.
- Gateway test blob: `b11dfd146b7c3ec0010aac229620f317fef58b4f`.
- Runtime gates: Gateway rejects `VERIFYING` with HTTP `503 ARTIFACT_VERIFICATION_UNAVAILABLE` before Ledger invocation; Ledger independently rejects direct calls with `ARTIFACT_VERIFICATION_UNAVAILABLE` after one-time assertion verification/consumption and before Task, Lease, or outbox mutation.
- Exact source-HEAD CI (`8aca40a7279ac68d28518d1b5b10564c78579130`): Cloud Engineering Connector CI SUCCESS; Full History Secret Scan SUCCESS; Gitleaks PR/ref scan SUCCESS; Allowlist Integrity SUCCESS. Staging smoke was SKIPPED, not passed.

### Backend candidate

- Repository: `mohammadrezayaghoobi123-dev/Master_Brain`.
- PR #2: `fa99a5e662d8c6d903296af4ee670beb4131df6a`; base/main: `489d086d38f46165084c7b6c5bf918be83f9fa0a`.
- PR #19: `5befeb7d08cc9c268e8025b8ff49d2c649268453`, stacked on PR #2.
- The PR #2 source tree and inspected `infra/src/auth.js`, `infra/src/index.js`, and `infra/init.sql` show no authenticated tenant principal, tenant-scoped BrainEntry queries, Task Admission routes, lease-generation fencing, task-result receipt, Artifact Registry, or tenant/task/artifact persistence tables.
- `source.user_id` is validated as request metadata; it is not derived from authenticated identity. Authentication remains a single configured Bearer token.
- The source Production checklist remains 0/120 complete. Runtime and quality CI successes do not establish Production readiness or authorize new privileged runtime contracts.
- PR #19's audit telemetry is not a tenant identity or artifact-ownership implementation.
- Backend PR #17 (`6e179cf74a8af601be78bcd42d6a84ef1aab6045`) proposes the tenant-authorization ADR as a documentation-only change. It explicitly leaves the identity issuer, tenant-directory authority, project permission model, database isolation strategy, service-to-service assertion, and transition-signing key custody unresolved pending owner decisions. It changes no runtime, schema, credential, Worker binding, or Production behavior.
- The ADR's security invariants are useful design constraints, but its status is PROPOSED / owner decision required; it is not evidence that tenant authorization exists. Artifact Registry implementation must remain blocked until those authority decisions are resolved and a receiver-enforced tenant principal is implemented and tested.

### Ledger enforcement boundary — current fail-closed implementation and residual requirement

- `OrchestratorLedger.transitionTask` validates tenant/project scope and the signed Worker Assertion, checks Task admission, expected state/version, Worker identity, and current Lease generation.
- For `nextState === "VERIFYING"`, the Ledger consumes the valid one-time assertion and returns `{ updated: false, reason: "ARTIFACT_VERIFICATION_UNAVAILABLE" }` before `transitionTaskCore`, Task persistence, Lease release, or outbox enqueue. This intentionally consumes the assertion JTI; a retry must use a fresh assertion. Invalid or missing assertions return `AUTHENTICATED_WORKER_REQUIRED` instead of disclosing the artifact-verification gate.
- Hostile tests cover direct Ledger invocation, unauthenticated invocation, assertion replay, fabricated digest/reference, unchanged Task state/version, and preservation of the active Lease.
- The Gateway independently rejects `VERIFYING` with HTTP 503 before invoking the Ledger. A static call-site inventory of all 26 non-test JavaScript modules in the exact PR #603 Cloud Engineering Connector tree found one production call to `ledger.transitionTask`: `platform-executor-gateway.js`. The `transitionTaskCore` domain function is imported and invoked only inside `orchestrator-ledger.js`; no other production module imports or calls it. This inventory excludes test code and does not prove that future dynamic/reflection-based invocation is impossible; the Ledger guard remains mandatory.
- This is a defensive stop, not Artifact verification. The Ledger still does not validate a signed Artifact manifest, durable Storage registration, or independent read-back proof. Before enabling `VERIFYING`, it must require a cryptographically authenticated, scope-bound registration/read-back receipt and reject missing, stale, cross-scope, or replayed proof.

### Hub and Executor boundaries

- MCP Hub PR #54 pins the Backend PR #19 candidate for a real BrainClient/BrainEntry integration test. That evidence is limited to the tested BrainEntry contract.
- MCP Hub PR #55 still records the semantic-search contract mismatch; the candidate Backend returns `501 SEMANTIC_SEARCH_UNAVAILABLE` while the Hub advertises semantic mode.
- No verified Backend-to-Ledger signed-manifest protocol, independent Storage read-back, tenant-bound Artifact Registry, or Executor privileged executor binding exists in the inspected evidence.

### Decision

AT-002 remains **NOT IMPLEMENTED / NOT VERIFIED**. The Gateway's 503 is the required safe state until the Backend has an authenticated tenant authority and artifact registry, Storage provides durable immutable writes plus independent read-back, and Ledger verifies a signed scope-bound manifest before accepting the artifact reference. No merge, deployment, Production mutation, or checklist waiver is authorized by this evidence refresh.
