# Registry Terminal Attestor v1 — Architecture Specification

**Status:** Draft architecture candidate; pending user review and operational account access  
**Scope:** Chat-gpt connector PR #760 only  
**Decision:** Independent Registry Terminal Attestor (Method B)

## 1. Problem

The current TenantDirectory Registry operation receipt is deliberately non-terminal. Its outbox remains `LEASED`, the reservation fence prevents arbitrary transitions, and TenantRegistry refuses to resolve a permit admission until it receives a terminal Directory receipt. The Task-level Ledger receipt and historical Registry reservation proof are necessary inputs, but neither is a Directory ACK nor an independent Registry terminal attestation.

The current Task-level v2 receipt contract must not be expanded with Registry authorization semantics. The separate Ledger method `getHistoricalRegistryAdmissionProof` remains the Registry-specific evidence source.

## 2. Required invariants

1. **Independent authority:** The Attestor Worker, private key, and durable issuance registry reside in a separate Cloudflare account from the existing connector account. Ledger, Directory, and TenantRegistry must never possess the Attestor private key. A separate account provides an account boundary only; administrative independence is not established until a distinct administrator identity and independent key custody are verified.
2. **Evidence acquisition:** The Attestor accepts only a narrowly scoped request (tenantId, projectId, taskId). It fetches the authoritative Ledger Registry proof and Directory acceptance/reservation evidence itself. It never signs caller-supplied evidence fields.
3. **Evidence validation:** Require a valid, terminal `COMPLETED` Ledger Registry proof (receiptVersion 3), a valid historical Directory reservation and reservation signature, matching tenant/project/task/operation/outbox/attempt/linkage digests, and a still-active Directory scope lock at attestation time.
4. **No task API drift:** `getTerminalTaskReceipt` remains Task-level v2. `getHistoricalRegistryAdmissionProof` remains a separate Registry-specific evidence method. No Registry authorization field is added to Task v2.
5. **Directory ACK:** Directory records an append-only ACK receipt and event bound to the exact Ledger receipt digest and Attestor token digest. Only that transaction may move the reserved Directory outbox from `LEASED` to `ACKNOWLEDGED`.
6. **Registry resolution:** TenantRegistry independently verifies the Attestor signature and Directory ACK before recording its Resolution receipt and releasing its own active lock.
7. **Directory release:** Directory releases its active lock only after reading a valid durable Resolution receipt directly from TenantRegistry. The lock acquisition/release history is append-only; an active-lock projection is separate and may be deleted from only after the release event is committed atomically.
8. **Saga recovery:** Cross-Durable-Object steps are not represented as one distributed transaction. Each step is idempotent and recoverable. A failed downstream call leaves the unreleased lock held; a retry resumes from durable receipts.
9. **Fail closed:** Timeout, expired evidence, missing key, stale key policy, mismatched digest, replay, unknown state, or unavailable binding never implies success or unlock.
10. **Terminal scope:** v1 supports successful `COMPLETED` only. Other terminal states require adjudication and remain on hold.
11. **No self-attestation:** Ledger does not sign its own Registry terminal ACK. Attestor key custody and service identity remain independent.
12. **No live operation:** This PR changes source/config/tests only. No Cloudflare secret provisioning, deployment, production migration, merge, or main-branch write is authorized.

## 3. Attestor protocol

The Attestor Worker is hosted in a separate Cloudflare account and exposes `POST /v1/attest`, protected by a Cloudflare Access **Service Auth** policy. TenantRegistry calls this endpoint over HTTPS using `REGISTRY_TERMINAL_ATTESTOR_URL`, `REGISTRY_TERMINAL_ATTESTOR_ACCESS_CLIENT_ID`, and `REGISTRY_TERMINAL_ATTESTOR_ACCESS_CLIENT_SECRET`; the Access service token is created in the Attestor account and stored only as secrets in the source connector account. TenantRegistry must not declare a direct Service Binding to the Attestor.

The Attestor accepts an exact request schema with `tenantId`, `projectId`, and `taskId`; unknown fields are rejected. Because the Attestor is hosted in a separate Cloudflare account, it must **not** declare direct `ORCHESTRATOR_LEDGER` or `TENANT_DIRECTORY` Durable Object bindings. Cloudflare Service Binding RPC is documented for Workers on the same account, not as a cross-account DO transport. The existing connector account therefore exposes a narrow read-only HTTPS Registry Evidence Gateway at `POST /internal/registry-terminal-evidence`. This gateway retains the source-account DO bindings and returns the Ledger Registry proof, Directory acceptance receipt, and historical reservation. The gateway is protected by a separate Cloudflare Access **Service Auth** policy; the Attestor calls it with `CLOUDFLARE_ACCESS_CLIENT_ID` and `CLOUDFLARE_ACCESS_CLIENT_SECRET`, stored only as secrets in the Attestor account. This gateway token is created in the source connector account and is distinct from the token used by TenantRegistry to call the Attestor. The Attestor independently validates every returned field and digest before signing. Missing Access, missing bindings, malformed evidence, or upstream errors fail closed.

The signed assertion uses a dedicated versioned format and exact claim allowlist. It binds issuer, audience, subject, operation, JTI, issue/expiry time, key ID, environment, tenant/project/task, Registry operation/outbox/admission/attempt, terminal state, Ledger receipt digest, Directory acceptance event/digest, and Registry linkage digest. Claims use canonical JSON and Ed25519. The Attestor Durable Object stores immutable issuance records and an idempotency index; same evidence returns the same active attestation, while a different evidence digest for an already acknowledged operation is a conflict.

Private key material is supplied only as a Cloudflare secret named `REGISTRY_TERMINAL_ATTESTOR_PRIVATE_JWK`. The active key ID is `REGISTRY_TERMINAL_ATTESTOR_KEY_ID`. The Access service-token credentials are separate transport credentials, not the Attestor signing key. Consumers receive only public JWKs and an explicit key-status policy. No real secret or key is committed.

## 4. Directory lifecycle data model

TenantDirectory on the PR #760 branch is currently v17. Before terminalization work, it must inherit the reservation-key snapshot lineage: v18 adds immutable reservation-time public-key snapshots and v19 hardens the SQLite boundary to accept only public Ed25519 JWKs. These are prerequisite migrations sourced from the validated PR #706 / PR #712 lineage and must not be reimplemented under new version numbers. The terminalization migrations are therefore v20, v21, and v22. Migration v20 introduces:
- append-only `tenant_directory_registry_operation_scope_lock_events` with monotonically increasing per-scope revision and `ACQUIRED` / `RELEASED` event types;
- `tenant_directory_registry_active_operation_scope_locks` as the unique active projection;
- a transactional backfill of existing v17 lock rows into acquisition events and active projections;
- integrity checks proving every legacy lock has exactly one initial acquisition event and one active projection.

The existing v17 lock table is retained as immutable legacy evidence. New operations use the event table and active projection. Historical Reservation validation uses the acquisition event, not the current active projection, so evidence remains verifiable after a later release.

Migration v21 introduces append-only `tenant_directory_registry_terminal_ack_receipts`, strict insert guards, and the narrowly scoped outbox transition guard. It does not relax the reservation fence for any other update. The ACK method validates the Attestor assertion and then atomically writes the ACK receipt, revision-2 terminal event, and `LEASED -> ACKNOWLEDGED` outbox transition. The Directory active lock remains held.

Migration v22 introduces the Directory release transition. The release method reads TenantRegistry's authoritative Resolution receipt through a dedicated DO binding, validates all scope and digest links, appends a `RELEASED` lock event, and removes only the active projection row in the same transaction. The historical event and legacy evidence remain.

## 5. TenantRegistry behavior

TenantRegistry's existing resolution path is extended to:
- call the remote Attestor endpoint over HTTPS with the Attestor-account Access service token, receive the signed assertion, and validate it using an independent public-key/status configuration;
- require a valid Directory terminal receipt with matching Ledger receipt and Attestor digests;
- record the Resolution event and immutable change receipt with the exact source digests;
- release only its own active lock in its own transaction;
- expose `getPermitAdmissionResolutionReceipt` as a read-only authoritative receipt;
- after commit, ask Directory to release its separate active lock. If Directory is unavailable, return the committed Registry resolution with `directoryLockReleased: false`; retries must reattempt Directory release.

A prior Resolution is not a reason to skip Directory release recovery.

## 6. Key policy and operational boundary

The Attestor private key is provisioned out-of-band as a Cloudflare secret after code review. Public-key maps and key status are configuration only. Exactly one active key is required; verify-only keys are accepted only within a bounded grace policy and only for assertions issued within that policy. Revoked keys are rejected. Rotation, emergency revocation, and key custody procedures must be documented and tested. No key material is generated or provisioned by this PR.

## 7. Non-goals and known gaps

- This work does not establish cross-repository OIDC/SSO identity federation.
- It does not create an Artifact Verifier. Artifact authenticity remains UNKNOWN until a separately verifiable artifact receipt exists; Attestor must not equate a bare digest with artifact authenticity.
- A second account created under the same authenticated Cloudflare profile does not by itself establish independent administration. A distinct account administrator/owner identity and independent key custody are required before G0/G1 can be considered administratively independent.
- It does not support direct cross-account Durable Object or Service Binding RPC access in either direction. Attestor-to-source evidence and TenantRegistry-to-Attestor calls both cross the account boundary through distinct authenticated HTTPS endpoints and distinct Access Service Tokens.
- It does not resolve quarantine reconciliation with Directory claims; that remains a separate fail-closed saga.
- It does not authorize staging or production deployment.

## 8. Acceptance criteria

- Tests prove invalid, expired, wrong-scope, wrong-key, replayed, and altered-digest assertions are rejected.
- Attestor can only sign evidence it fetches and validates from Ledger and Directory.
- Directory ACK is append-only and the only path for the reserved Outbox to become ACKNOWLEDGED.
- TenantRegistry cannot resolve from Task v2, Ledger proof alone, or Directory acceptance alone.
- Registry and Directory lock release each require their own authoritative receipt and preserve immutable history.
- Crash/retry tests prove each saga step is idempotent and no lock is released on incomplete evidence.
- All focused tests, complete connector tests, static checks, dependency audit, Wrangler dry runs, and full-history secret scan pass on the exact final PR HEAD.
- No merge, deploy, production mutation, or secret provisioning occurs.
