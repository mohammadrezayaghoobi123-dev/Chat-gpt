# Independent Terminalization Trust Plane — Design

**Date:** 2026-12-20  
**Status:** Proposed design; implementation is gated on user review  
**Scope:** Phase 02 Registry terminalization only  
**Repository branch:** `feature/registry-persist-reservation-proof-20261219`

## 1. Decision and objective

Adopt option A: independently deployed trust services with separate signing authorities and durable, service-owned evidence records. The goal is to make Registry Scope Lock release depend on a verifiable chain of evidence, not on caller-controlled booleans, legacy status flags, synthetic receipts, or shared signing authority.

This design does not authorize merge, production deployment, live migrations, key creation/rotation, or Actor Writes. It does not claim that any current Cloudflare account, KMS/HSM, service identity, or deployment binding is configured.

## 2. Trust boundaries and components

### 2.1 Evidence Verifier (EV)

A separately deployed, narrowly scoped service. It validates evidence against a versioned policy:
- artifact identity, immutable digest, provenance and task/admission linkage;
- external-effect witness evidence, including a positive proof of no-effect where relevant;
- evidence freshness, issuer identity, audience, tenant/project/task binding, and replay constraints;
- policy version and verifier implementation version.

EV emits a signed Verification Attestation. It does not mutate Ledger Task state, Directory state, or Registry locks. It cannot issue Ledger Terminal Receipts or Directory Terminal ACKs.

### 2.2 Ledger Terminal Receipt Issuer (LTRI)

A separate issuer boundary with its own key purpose and verifier policy. It accepts only:
- an authenticated Ledger workload request;
- a current Task/Admission/Completion Review snapshot;
- a valid EV attestation bound to that exact snapshot and task generation;
- an eligible terminal outcome and policy decision.

It produces a candidate canonical Ledger Terminal Receipt. The Ledger-owned transaction then rechecks the candidate's Task version, admission generation, fencing token, and evidence digest and atomically persists:
1. terminal Task transition;
2. immutable signed Ledger Terminal Receipt;
3. terminal event;
4. Directory delivery outbox item;
5. fence invalidation / generation closure.

Signing is performed outside a synchronous storage transaction; the transaction must use compare-and-swap checks to reject a stale candidate. A signature produced for a losing race is an unused artifact and is never treated as committed evidence.

### 2.3 Directory Terminal ACK Issuer (DTAI)

A separately deployed issuer with a key distinct from EV and LTRI. It accepts only a verified Ledger Terminal Receipt and a Directory-owned operation snapshot. It validates tenant/project/operation/admission/task/generation/fence/reservation linkage, receipt digest, issuer/audience, policy, and idempotency.

Directory prepares a candidate ACK, obtains its signature from DTAI, then performs one Directory-owned transaction that rechecks the operation revision and atomically persists:
1. durable inbox/dedup identity for the Ledger receipt;
2. immutable Directory Terminal ACK;
3. terminal event and revision;
4. ACK delivery/observation metadata;
5. Scope Lock terminalization state, but not Registry lock release.

An ACK signature not committed to Directory storage is not an ACK. Repeated delivery of the same receipt must return the same committed ACK; a conflicting digest or identity must fail closed.

### 2.4 Registry Consumer

Registry independently verifies the Directory ACK using a pinned, purpose-specific public-key trust policy. It checks all cross-service bindings and the exact reservation/permit lineage. Only after validation does it atomically persist:
- ACK consumption / replay inbox record;
- immutable resolution receipt;
- terminal Registry event;
- Scope Lock release / fence invalidation.

No legacy Directory terminal flags, outbox ACK flags, historical reservation proof, or Ledger projection digest may substitute for a signed Terminal ACK.

## 3. End-to-end protocol

1. Evidence is collected and made immutable; content is addressed by digest.
2. EV verifies evidence and issues a signed Verification Attestation bound to Task, Tenant, Project, Admission, generation, policy and evidence digest.
3. Ledger re-reads current state, validates the attestation, and creates a candidate terminal receipt.
4. LTRI signs the canonical candidate under a dedicated key purpose.
5. Ledger atomically compare-and-swaps Task state and persists receipt, event, Directory outbox, and fence invalidation.
6. Directory receives the outbox delivery, verifies the Ledger signature and all bindings, and checks inbox idempotency.
7. DTAI signs a Directory ACK candidate under its distinct key purpose.
8. Directory atomically rechecks the operation revision and persists inbox, immutable ACK, terminal event and outbox/observation state.
9. Registry fetches the committed ACK, verifies the DTAI signature and bindings, then atomically records consumption and resolution and releases its Scope Lock.
10. Each delivery is retryable. Duplicate identical deliveries are idempotent; conflicting or stale deliveries are rejected. No cross-service ACID transaction is assumed.

## 4. Canonical claims and binding requirements

Every signed object must be versioned and canonicalized. At minimum it binds:
- schema/version and object type;
- issuer, audience, key ID, signature algorithm and policy version;
- issued-at, expiry or bounded validity, and unique object/JTI identifier;
- Tenant, Project, Operation, Task, Admission and Registry operation identifiers;
- claim/request ID, reservation ID, reservation digest and permit lineage;
- task/operation revision, generation and fencing token;
- upstream receipt/attestation IDs and cryptographic digests;
- evidence/artifact digest and verifier policy/result;
- event ID/revision and idempotency identity.

The exact canonical serialization, algorithm allowlist, key custody provider, rotation, revocation, and recovery policy must be approved in a separate key-management decision before key material or production bindings are created. No existing Admission, Reservation, reviewer, or Backend receipt key may be reused.

## 5. Storage and atomicity rules

- Each service owns its durable records and transaction boundary.
- No service writes another service's Durable Object storage directly.
- Outbox delivery is at-least-once; inbox processing is durable and idempotent.
- Signed candidates are not committed evidence until the owning service atomically persists them.
- Task state and Ledger receipt/outbox/event/fence changes commit together.
- Directory inbox/ACK/event/revision changes commit together.
- Registry ACK-consumption/resolution/event/lock-release changes commit together.
- Existing immutable acceptance roots and historical receipts are not rewritten to retrofit terminalization.
- Schema changes require explicit migration design, compatibility tests, backup/restore proof, and a staging-only rollout/rollback procedure.

## 6. Failure, replay and recovery semantics

Fail closed and retain the relevant Scope Lock for:
- missing, invalid, expired, revoked, wrong-audience or wrong-purpose signatures;
- mismatched tenant/project/task/admission/operation/reservation/generation/fence;
- stale Task or Directory revision during compare-and-swap;
- missing verifier evidence, external-effect witness, or no-effect proof;
- unknown key ID or unavailable trust policy;
- duplicate identifier with different digest;
- partial delivery, timeout, or uncertain remote result.

Recovery is forward-only and idempotent. A retry may resume from durable outbox/inbox state; it must not infer success from a timeout. Any irreversible external effect without adequate witness evidence goes to explicit adjudication and keeps the Scope Lock. No automatic release on UNKNOWN.

## 7. Deployment topology

Deploy EV, LTRI, and DTAI as distinct Workers/services with distinct service identities, secret/key scopes, audiences and public-key trust policies. Ledger, Directory and Registry call them only through authenticated service bindings or an explicitly approved authenticated transport. Do not rely on localhost, caller-controlled identity headers, shared environment secrets, or an unverified default binding.

The current inspected Wrangler configuration shows Registry binding in the staging environment only. This design therefore targets isolated staging first. It does not add a default/Production Registry binding. Actual Cloudflare account, namespace IDs, service bindings, access policies, and key custody are unverified prerequisites.

## 8. Implementation sequence and gates

### Gate 0 — Design and trust inventory
- Approve this design.
- Identify the actual Cloudflare account/workers/namespaces and staging ownership.
- Decide key custody, issuer identity, public-key distribution, rotation, revocation and recovery.
- Verify artifact store and external-effect witness sources.

### Gate 1 — Contracts and pure verification
- Define versioned schemas and canonical serialization.
- Implement signature verification libraries and negative test vectors.
- Add contract tests for issuer/audience/purpose separation, binding substitution, expiry, replay and key revocation.
- No live key material or storage migration.

### Gate 2 — Evidence Verifier
- Implement isolated EV worker and durable verification receipt store.
- Test authentic, tampered, missing, stale and cross-tenant evidence.
- Keep Registry release disabled.

### Gate 3 — Ledger Terminal Receipt
- Implement dedicated LTRI and Ledger-owned receipt/outbox transaction.
- Add concurrent completion, stale-version, rollback, duplicate-delivery and immutable-record tests.
- Keep Directory ACK and Registry release disabled until proven.

### Gate 4 — Directory Terminal ACK
- Implement DTAI and Directory-owned inbox/ACK transaction.
- Add duplicate, conflicting digest, out-of-order, replay and crash/retry tests.
- Keep Registry release disabled.

### Gate 5 — Registry consumer
- Implement public-key verification and atomic ACK consumption/resolution/lock release.
- Positive release tests must use an actual signed receipt and committed Directory ACK through service boundaries, not mocked booleans or injected terminal projections.
- Keep release disabled for all unknown/invalid cases.

### Gate 6 — Staging verification
- Deploy only to an explicitly identified staging environment.
- Run end-to-end smoke, restart/replay/recovery tests, namespace isolation checks and rollback drill.
- Production remains untouched unless a separate explicit authorization is given.

## 9. Acceptance criteria

The trust plane is not complete until all are true:
1. EV, LTRI and DTAI are independently deployed and have distinct identities and key purposes.
2. No caller-controlled field can establish Actor, issuer, tenant or terminal status.
3. Each receipt/ACK is signed, durable, immutable, versioned and cryptographically bound to upstream evidence.
4. All three local atomic transaction boundaries are demonstrated under concurrency and injected crash/failure.
5. Outbox/inbox delivery is idempotent and conflicting replay is rejected.
6. Registry releases a Scope Lock only after verifying a committed Directory ACK.
7. Positive end-to-end tests traverse actual service boundaries; negative tests cover substitution, replay, expiry, stale revisions and key revocation.
8. Exact-head CI, secret scan, staging smoke, rollback and recovery evidence are recorded.
9. Unknown trust, key, artifact, witness or transport state always retains the lock.

## 10. Explicit non-goals and safety constraints

- No merge, production deployment, production binding, live migration, data deletion, key generation/rotation, secret mutation, or Actor Writes under this design approval alone.
- No OpenClaw integration.
- No reuse of Admission Signer or reviewer identity keys for terminal receipts or ACKs.
- No weakening or deletion of existing fail-closed tests.
- No claim of implementation, staging verification or production readiness from a design document or unit tests alone.
