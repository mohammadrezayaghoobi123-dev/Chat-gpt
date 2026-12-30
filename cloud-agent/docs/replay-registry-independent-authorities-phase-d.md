# Replay Registry Independent Witness and Anchor Architecture

**Phase:** D — architecture and assurance design only  
**Status:** Proposed; no external authority, credentials, signing key, storage, route, migration, or deployment is implemented.  
**Parent evidence:** Phase C protocol abstraction at `1ce0418683a5284fcee52f61f971b7358ce8d1dd`; exact Gitleaks baseline repair at `7b42254f7aa8227864005f3951156750fa2465a4`.

## 1. Objective and non-goals

Define a provider-neutral, independently verifiable authority topology for Replay Registry so that a compromised consumer, Worker, primary database, or one authority administrator cannot silently rewrite accepted history or manufacture a valid replay receipt.

Phase D does not connect the runtime consume path, create credentials, provision cloud resources, alter schemas, deploy Workers, or claim anti-replay/anti-rollback readiness. It produces an implementable contract and adversarial acceptance plan. `anti_replay_status=NOT_IMPLEMENTED` remains unchanged until later phases meet their operational proof gates.

## 2. Security invariants

1. **One identity, one terminal decision:** a canonical replay identity can receive at most one authoritative terminal decision within its namespace and shard-map epoch.
2. **Durable intent precedes authority mutation:** the consumer durably records the original `operation_id`, canonical request hash, and PREPARED state before the first Witness append attempt.
3. **Stable retry identity:** every retry after timeout, lost acknowledgement, process restart, or network partition reuses the same operation ID and request hash. A new operation ID must never be minted to resolve an ambiguous prior outcome.
4. **Witness linearizability:** each shard has a strongly consistent append-only sequence with compare-and-swap on both expected sequence and previous event hash.
5. **Independent archive:** Anchor verifies and retains the complete signed Witness envelope and maintains its own monotonic head; it cannot accept caller-asserted or unsigned events.
6. **No absence-by-timeout:** unavailable, stale, partial, contradictory, or unverifiable reads are UNKNOWN, never NOT_FOUND.
7. **Fail closed on divergence:** Witness/Anchor head mismatch, signature failure, duplicate identity, sequence gap, fork, key-epoch rollback, or incomplete archive read quarantines the affected shard/tenant scope and blocks successful consume claims.
8. **Separation of custody:** consumer, Witness, Anchor, and reconciliation operator do not share administrative credentials, signing keys, or a single mutable control plane.
9. **Auditable key lifecycle:** signing-key creation, activation, rotation, revocation, and recovery are independently logged and externally witnessed.
10. **No silent repair:** reconciliation may append evidence or quarantine; it must never rewrite, truncate, backfill, or silently normalize authoritative history.

## 3. Trust domains and authority topology

### 3.1 Required logical domains

- **Consumer / Replay Registry Worker:** untrusted request boundary and local projection. It persists PREPARED intent and operation identity, verifies returned receipts, and exposes only the narrow consume interface. It is not an authority.
- **Witness service:** authoritative linearizable decision log. It atomically enforces operation-ID uniqueness, replay-identity uniqueness, request-hash binding, shard CAS, and monotonic sequence allocation. It signs each committed event.
- **Anchor service:** separately administered, append-only evidence archive. It independently verifies Witness signatures, key epoch, event hash, namespace, shard, sequence, and previous hash before retention-locked append. It returns a signed checkpoint/attestation.
- **Reconciliation verifier:** read-only verifier that compares consumer intent/projection, Witness event ranges/heads, and Anchor archive/checkpoints. It can emit signed findings and quarantine requests, but cannot mutate Witness or Anchor records.
- **Policy / key authority:** governs signer identities, key epochs, service admission, and allowed operations. It is not a shared super-admin able to rewrite both Witness and Anchor history.

### 3.2 Independence requirements

Witness and Anchor must be separated across administrative security boundaries, not merely two tables or two services in one account.

Minimum target:
- separate cloud accounts or equivalent independent security projects;
- distinct organization-level administrators and service principals;
- distinct network policy and secret/key custody;
- no shared deploy identity with write access to both;
- no shared database, bucket, backup administrator, or mutable root credential;
- separate audit exports, with checkpoints periodically copied to a third independently controlled observation domain.

If any common principal can alter both authorities, independence is NOT ESTABLISHED. A provider-neutral interface does not itself prove administrative independence.

### 3.3 Authority roles

| Operation | Consumer | Witness | Anchor | Reconciler |
|---|---|---|---|---|
| Persist PREPARED intent | Write own durable store | — | — | Read |
| Decide identity/operation | Request only | Authoritative | Verify/retain only | Read |
| Allocate shard sequence | — | Atomic CAS | Independently validate contiguous sequence | Read |
| Sign event | — | HSM/KMS-backed signer | Verify only | Verify only |
| Retain immutable archive | — | Retain authoritative log | Retention-locked archive | Read |
| Quarantine scope | Request | Enforce policy gate | Reject new invalid archive appends | Emit evidence/request |
| Rewrite/delete history | Never | Prohibited | Prohibited | Prohibited |

## 4. Canonical event and signature contract

The signed envelope must be deterministic and versioned. The canonical payload includes, at minimum:

- protocol and schema version;
- tenant/namespace identifier and canonical replay identity;
- immutable operation ID and canonical request hash;
- record digest and decision outcome;
- shard-map version, shard ID, sequence, and previous event hash;
- event creation time from the authority clock and a bounded clock-quality indicator;
- signer key ID, key epoch, and signature algorithm identifier;
- event hash over the canonical payload.

Canonicalization must be specified byte-for-byte (UTF-8, field ordering, number representation, null/omission semantics, Unicode normalization, and digest encoding). Ambiguous JSON serialization is not an acceptable signing format. The exact canonicalization profile is a contract prerequisite, not a provider implementation detail.

The Witness signature binds the full envelope. Anchor independently recomputes the canonical digest and event hash, verifies the signature against an authorized non-rolled-back key epoch, and then appends the envelope. Anchor returns a signed checkpoint binding namespace, shard, sequence, event hash, archive identity, retention policy ID, and checkpoint time.

The algorithm and key sizes must be selected by a documented cryptographic review. The implementation must use an approved standard library/HSM integration; no custom cryptography.

## 5. Witness contract requirements

Witness append is a single atomic transaction over:
- unique `operation_id` within the declared namespace;
- immutable `request_hash` binding for that operation;
- unique canonical replay identity and its terminal outcome;
- expected shard sequence and previous event hash;
- append-only event record and resulting head.

A retry with identical operation ID and request hash returns the original committed envelope. Reuse with a different request hash returns OPERATION_ID_CONFLICT. A different operation ID for an already-decided identity returns the original terminal outcome or a typed identity conflict according to the versioned protocol; it never creates a second consumption event.

Witness must expose strongly consistent operation lookup, identity lookup, head lookup, and bounded event-range reads. A timeout does not imply non-commit. If the operation lookup is unavailable or contradictory, consumer state remains UNKNOWN and the scope is quarantined or held pending bounded recovery; it must not retry under a new ID.

## 6. Anchor contract and retention

Anchor accepts only a complete Witness-signed envelope. Before append it verifies:
- signature and active key epoch;
- canonical payload and event hash;
- namespace and shard binding;
- exact next sequence and previous event hash;
- idempotent duplicate identity of the same event;
- absence of conflicting event at the same sequence.

Anchor must provide strongly consistent lookup by event identity, independent head readback, and complete range proofs for a requested interval. A successful append returns a verifiable signed checkpoint. Lost acknowledgement is resolved by lookup of the exact shard/sequence/hash; never by writing a new event.

Retention policy must be retention-locked and separately administered. The policy must define minimum retention, legal hold, deletion prohibition, backup/restore behavior, and evidence of policy state. Object lock or WORM labels alone are insufficient without proving that the service identity and administrators cannot shorten retention or delete protected records.

## 7. Key custody, rotation, and revocation

- Witness private signing keys are non-exportable and held in an HSM/KMS boundary administered separately from the consumer and Anchor.
- Anchor holds only the public verification material and its own attestation key, if required.
- Key metadata is versioned by monotonically increasing epoch; rollback to a prior epoch is rejected.
- Rotation uses an overlap window with a signed transition statement that binds old key ID, new key ID, epoch increment, activation time, and prior checkpoint.
- Revocation is append-only and independently checkpointed. Revocation does not erase historical verification material.
- Emergency recovery requires a quorum of separately controlled custodians and an externally witnessed recovery event; no single operator can replace both authority keys.
- Private key material, credentials, recovery codes, and raw HSM responses must never enter source control, logs, PR artifacts, or model-visible reports.

## 8. Consumer intent and recovery state machine

The consumer must persist an immutable operation record before contacting Witness:

`PREPARED -> WITNESS_COMMITTED -> ANCHOR_CONFIRMED -> LOCAL_PROJECTED`

Alternative terminal/control states:
- `UNKNOWN`: an acknowledgement or authoritative lookup is ambiguous; retain the same operation ID and do not claim success.
- `QUARANTINED`: contradictory evidence, signature failure, head regression, or unrecoverable archive gap; block the affected scope.
- `REJECTED`: authoritative replay/identity conflict with a verifiable Witness receipt.

Rules:
1. PREPARED is durably committed locally before first append.
2. Witness commit is confirmed only by a matching signed envelope or strong lookup of the exact operation ID and request hash.
3. Anchor confirmation requires its independently verifiable checkpoint.
4. Local projection is derived and rebuildable; it is never evidence that Witness/Anchor committed.
5. If Anchor is unavailable after Witness commit, retain WITNESS_COMMITTED/UNKNOWN and retry the same envelope; do not report fully archived success.
6. If local persistence fails after both authorities commit, recover by exact operation lookup and archive readback; do not issue a new operation.
7. Any identity/hash/sequence disagreement triggers quarantine and evidence preservation.

## 9. Reconciliation and anti-rollback evidence

The reconciler periodically verifies:
- PREPARED intents against Witness operation lookup;
- every Witness event against Anchor archive presence and exact envelope equality;
- per-shard sequence continuity and previous-hash chain;
- Witness head versus Anchor checkpoint and independently retained checkpoints;
- signer key epoch monotonicity and revocation history;
- tenant/namespace isolation and cross-scope access denials;
- backup restore against the latest externally observed checkpoint.

A reconciliation report is signed, timestamped, scoped, and immutable. Missing evidence is reported as UNKNOWN, not PASS. A repair can only append a new explicit recovery/compensation event or quarantine; it cannot rewrite a historical record or lower a head.

## 10. Threat model and adversarial cases

| Threat / failure | Required detection | Required safe outcome |
|---|---|---|
| Consumer database rollback | PREPARED vs Witness/Anchor mismatch | Rebuild projection; quarantine if conflict |
| Worker credential compromise | Narrow service policy; no authority admin | Cannot sign or rewrite authority history |
| Witness operator attempts rewrite | Append-only controls; Anchor checkpoint mismatch | Detect and quarantine |
| Anchor operator attempts deletion | Retention lock and third-domain checkpoint | Detect missing range; no false clean result |
| Lost Witness acknowledgement | Strong operation lookup | Same operation ID; no duplicate event |
| Lost Anchor acknowledgement | Exact event lookup | Same envelope retry; no duplicate archive row |
| Concurrent duplicate identity | Atomic Witness uniqueness/CAS | Exactly one terminal decision |
| Stale shard writer | Sequence + previous-hash CAS | Reject stale append |
| Key rollback / revoked key | Monotonic key epoch and revocation evidence | Reject and quarantine |
| Split brain / divergent heads | Independent head comparison | No consume success until resolved |
| Partial restore | External checkpoint and range verification | Quarantine restored scope |
| Cross-tenant lookup | Scope-bound authorization and adversarial tests | Non-disclosing denial |
| Admin collusion/common control plane | Independent control-domain audit | Independence NOT ESTABLISHED |

## 11. Provider-neutral adapter contract

The Phase C method surface remains the starting point:
- Witness: `append`, `lookupByOperation`, `getHead`, `readEvents`.
- Anchor: `append`, `lookupEvent`, `getHead`, `readEvents`.

Phase D must extend the contract before implementation to include:
- explicit tenant/namespace and protocol version on every call;
- typed authorization and signature-verification outcomes;
- bounded pagination and completeness proofs for range reads;
- checkpoint and key-epoch verification;
- idempotency semantics for every mutating call;
- operation/identity lookup with explicit consistency guarantees;
- retention-policy evidence and archive attestation;
- request correlation IDs that are not substitutes for operation IDs.

Provider adapters must not leak provider response bodies or credentials through typed errors. No adapter may silently downgrade strong consistency, signature verification, or retention semantics.

## 12. TDD and qualification plan for the next implementation PR

Implementation must begin with adversarial tests (RED before code) using independent process/service boundaries, not only shared in-memory fakes.

Minimum qualification matrix:
1. Two concurrent appenders race for one identity; exactly one terminal decision is committed.
2. Same operation ID/same request hash retries after lost acknowledgement; exact original receipt is recovered.
3. Same operation ID/different request hash is rejected without mutation.
4. Different operation IDs for the same identity cannot both commit.
5. Witness append commits but response is dropped; consumer restart recovers using the persisted PREPARED operation ID.
6. Anchor stores event but response is dropped; exact archive event/checkpoint is recovered.
7. Invalid signature, wrong key epoch, revoked key, altered payload, and altered event hash are rejected.
8. Sequence gap, previous-hash mismatch, duplicate sequence with another hash, and fork are rejected.
9. Witness/Anchor independently unavailable, stale, partially readable, or contradictory; outcome is UNKNOWN/quarantined, never inferred absent.
10. Consumer database rollback and restore from stale backup are detected against external checkpoints.
11. Anchor retention policy cannot be shortened or bypassed by service identity or a single administrator.
12. Cross-tenant and cross-namespace reads/writes are denied without revealing whether another tenant's identity exists.
13. Key rotation, revocation, and emergency recovery cannot roll back epochs or rewrite historical verification.
14. Audit evidence is complete, redacted, signed, and independently retrievable.
15. A provider outage or credential expiry cannot cause a second operation ID or fallback to local authority.

Qualification must include multi-process race tests, process-kill/restart fault injection, network partition and delayed response simulation, backup/restore drills, policy-administrator adversarial tests, and independent verification of signed checkpoints. In-memory fakes remain useful unit tests but do not count as service-boundary evidence.

## 13. Phase gates

- **D1 — Contract review:** canonical envelope, consistency semantics, threat model, role matrix, and failure vocabulary frozen.
- **D2 — Independence proof plan:** named account/control boundaries, separate administrators, key custody, retention controls, and third-domain checkpoint model documented without provisioning.
- **D3 — Test harness:** deterministic adversarial harness and provider contract tests prove failure behavior before any external service implementation.
- **D4 — Provider qualification:** candidate Witness and Anchor providers demonstrate required atomicity, signature verification, retention, readback, and independent admin controls using non-production test resources.
- **D5 — Staging evidence:** only after explicit authorization and isolated staging approval; exact SHAs, signed receipts, checkpoint proofs, rollback/recovery evidence, and security scan artifacts required.
- Production remains out of scope until separate governance approval and independently verified end-to-end evidence.

## 14. Explicit non-claims

This document does not establish:
- that any real independent Witness or Anchor exists;
- that any cloud account, HSM, KMS, object lock, or retention control has been provisioned;
- that signatures or attestations are implemented;
- that PREPARED intent is integrated into the consumer;
- that exactly-once behavior, anti-replay, anti-rollback, tamper-proof storage, or Production readiness is achieved.

Current status remains `anti_replay_status=NOT_IMPLEMENTED`.