# Replay Registry Recovery and Anti-Rollback Design

**Status:** DESIGN ONLY — Phase A  
**Date:** 2026-12-30  
**Base:** PR #869 HEAD **ad526ceab7e42af1af40d08410f3d382c65207ad**  
**Stack:** PR #755 → PR #868 → PR #869  
**Implementation status:** NOT IMPLEMENTED  
**Release status:** Draft-only; no merge, deployment, secret change, or Production activity is authorized by this design.

## 1. Purpose and decision summary

This document defines an atomic engineering plan for recovery, reconciliation, and anti-rollback of the Replay Registry. It is a design contract, not evidence that any proposed control exists.

**Decision proposed:** keep the existing Replay Registry Durable Object as a local transactional projection, and introduce an independently administered Trusted Reconciliation Authority (TRA/Witness) as the authoritative per-shard event ledger and identity-uniqueness authority. Add an independently administered, retention-locked Anchor that stores the complete signed event stream and monotonic per-shard checkpoints. TRA signs the canonical event envelope; Anchor verifies and immutably retains it, advances its per-shard head, and returns an attestation; the final composite receipt binds both the TRA event signature and Anchor attestation. The Anchor is required because a Witness that stores only its own latest head could itself be rolled back; a head-only checkpoint can detect that loss but cannot reconstruct missing events. Assurance is bounded by the independence and retention guarantees of both authorities; simultaneous compromise or deletion across both trust domains is outside this threat model.

The Registry may acknowledge a consume decision only after:
1. a durable local intent exists;
2. the TRA has atomically decided identity uniqueness and appended the event;
3. the independent Anchor has durably retained the event and advanced its per-shard checkpoint;
4. the Registry has verified the signed receipt and applied the event to its local projection in sequence.

This is not a distributed atomic transaction and does not provide exactly-once semantics for arbitrary external side effects. It provides a recoverable, idempotent consumption decision with explicit fail-closed behavior.

## 2. Current implementation inventory

The following facts are from the base SHA above.

| Path | Current responsibility | Relevant limitation |
|---|---|---|
| **cloud-agent/src/replay-registry.js** | Pins the OIDC issuer, workflow identity and repository ID; validates the exact payload keys; hashes the five-part workflow identity into one of 32 versioned Durable Object shard names; stores consumption and audit summary rows. | The Durable Object is the only decision store. No external witness, event archive, signed receipt, operation ID, checkpoint, or recovery read API exists. |
| **cloud-agent/src/replay-registry.js — ReplayRegistry.fetch** | Reads the identity row and writes the consumption row plus summary using one transactionSync transaction. First use is CONSUMED; same digest is REPLAY; changed digest is IDENTITY_CONFLICT. | Atomicity protects one transaction from partial SQL writes. It does not prevent an administrator from restoring an older database, deleting the namespace, or changing stored rows. |
| **cloud-agent/src/replay-registry.js — initialization** | Creates replay_consumptions and replay_audit_summary; validates and aggregates legacy replay_audit_events before dropping that table in the same transaction. | The current summary is mutable aggregate state, not an append-only, externally anchored event history. |
| **cloud-agent/src/replay-registry.js — handleReplayRegistryConsume** | Requires a bearer secret, POST, application/json, bounded body, valid payload and DO binding; fails closed on errors. | Authentication authorizes the request path; it does not prove that the local database has not been rolled back. |
| **cloud-agent/src/replay-registry-staging.js** | Exposes only /internal/replay-registry/consume and delegates to the shared handler. | No receipt lookup or reconciliation route is exposed. |
| **cloud-agent/wrangler.toml** | Binds REPLAY_REGISTRY to ReplayRegistry; declares SQLite migration v3. | The binding and migration do not establish an independent trust boundary. |
| **cloud-agent/wrangler.test.toml** | Configures the test Durable Object binding and migration v3. | Local workerd tests do not simulate Cloudflare production PITR or independent account compromise. |
| **cloud-agent/wrangler.staging.toml** | Defines the isolated Staging Worker and its separate DO namespace/migration v1. | A separate Worker name is not an independent Witness or Anchor. |
| **cloud-agent/test/replay-registry.runtime.test.js** | Tests CONSUMED/REPLAY/IDENTITY_CONFLICT, 16-way same-identity concurrency, summary compaction, legacy migration failure, transaction rollback, 32-shard naming, auth and request validation. | These are local runtime tests. They do not prove live backup restore, external receipt recovery, anti-rollback, or independent key custody. |
| **cloud-agent/docs/replay-registry.md** | Documents the candidate contract and Staging evidence. | It explicitly records that the Worker secret is absent and no authenticated live consume has been demonstrated. |

### Existing guarantees versus missing guarantees

**Currently supported:** the identity key is stable and versioned; the primary key prevents duplicate local identity rows; the consumption row and audit summary are written transactionally; migration fails closed on detected inconsistencies; same-identity concurrent requests are serialized by the Durable Object storage transaction.

**Not currently supported:** tamper-evident event history, resistance to privileged database rollback/deletion, an independent monotonic high-water mark, signed receipts, receipt lookup after ambiguous timeout, authenticated event replay, independent backup/restore, or key-custody proof.

The audit summary is bounded per identity, but the number of unique identity rows is not globally bounded. The legacy event table is removed after migration; the current summary cannot reconstruct the full event sequence.

## 3. Platform constraints

The design must respect the following Cloudflare behavior. These are platform properties, not proof that the current namespace has been exercised.

- SQLite-backed Durable Objects provide private per-object storage, transactional SQL operations, and strong consistency within one object.
- Point-in-time recovery (PITR) restores the same Durable Object database in place to a bookmark in the previous 30 days. It is not a clone, export/import, or independent backup authority.
- Local development does not support PITR; local tests cannot qualify the real restore path.
- Durable Object database export is intended for offline debugging/inspection. It does not provide an import/restore path. An export can lag recently acknowledged writes, and exporting multiple objects does not create a cross-object consistent snapshot.
- A Durable Object can interleave requests when execution yields at awaited non-storage I/O. An in-memory mutex is not a durable lock and must not be relied on across hibernation or instance restart.

Official references:
- [Durable Objects best practices](https://developers.cloudflare.com/durable-objects/best-practices/access-durable-objects/)
- [SQLite-backed Durable Object storage API](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/)
- [Exporting a Durable Object database](https://developers.cloudflare.com/durable-objects/observability/export-database/)
- [Workers storage options](https://developers.cloudflare.com/workers/platform/storage-options/)

**Design consequence:** PITR is a recovery mechanism, not the anti-rollback root of trust. After any restore, the Registry must compare its local state with a separately controlled monotonic authority before accepting traffic. A local bookmark, timestamp, SQL counter, or hash stored only in the same database is not independent evidence.

## 4. Threat model and trust boundaries

### In-scope failure/adversary cases

1. Accidental PITR to a valid but stale bookmark.
2. Privileged or compromised operator restores, deletes, forks, or edits a Registry database.
3. Local consumption rows or audit summaries are selectively deleted or changed.
4. A process terminates after local intent, Witness append, Anchor append, receipt delivery, or local projection update.
5. The Witness commits an append but its response is lost or times out.
6. Requests interleave while awaiting Witness/Anchor network I/O; multiple identities in one shard race for the same sequence.
7. Registry, Witness, or Anchor is unavailable, stale, partitioned, or returns inconsistent heads.
8. A signing key is rotated, revoked, exposed, or used by an unauthorized principal.
9. Shard count, identity encoding, hash algorithm, or shard-map version drifts.
10. A multi-shard recovery completes only partially.

### Trust boundaries

- **Registry:** request validation, local intent/outbox, local projection and response. It is not the final authority for historical consumption decisions.
- **TRA/Witness:** authoritative identity-to-digest mapping and ordered per-shard event history. Its storage and administrative plane must be separate from Registry.
- **Anchor:** independently administered immutable copy of accepted event envelopes and monotonic per-shard checkpoints. It must be able to supply authenticated events for recovery, not merely report a head hash.
- **Signer:** private signing-key custody must be outside the Registry Worker. Prefer separation from the Witness database administrator as well.
- **Security Engine caller:** validates the trusted candidate/Sigstore evidence before invoking the Registry; it must persist/reuse the same operation ID across retries.

For strongest assurance, Witness and Anchor must not share the Registry's administrator, credentials, storage/backup control, or private-key custody. A separate Worker or namespace under the same account-wide administrator is not sufficient independence against compromise of that account control plane. Vendor selection is intentionally deferred.

### Out of scope

- Guaranteeing exactly-once execution of arbitrary downstream side effects.
- Treating Cloudflare PITR as an immutable archive.
- Changing the current trusted OIDC identity or repository pin in this phase.
- Re-sharding the existing 32-shard namespace in this phase.
- Any Production migration, deployment, secret provisioning, or data mutation.

## 5. Proposed authority model and invariants

The Registry remains a projection/cache. TRA/Witness is authoritative for identity uniqueness and per-shard event order. Anchor is the independent recovery and rollback-detection source.

Required invariants:

- **I-01 Identity uniqueness:** for a namespace, shard-map version and complete five-part workflow identity, exactly one initial digest may be bound as CONSUMED.
- **I-02 Outcome semantics:** first digest is CONSUMED; same digest under a new logical operation is REPLAY; different digest is IDENTITY_CONFLICT. A previously used operation ID with a different canonical request is an operation-ID conflict and must never overwrite its first receipt.
- **I-03 Idempotency:** retrying one logical operation uses the same operation ID and canonical request hash and returns the same committed decision/receipt.
- **I-04 Ordered history:** each shard has a strictly increasing sequence, a previous-event hash, and a deterministic event hash. No sequence may be silently reused.
- **I-05 Independent anchor:** no consume response is successful until the event envelope and updated shard head are durably acknowledged by Anchor.
- **I-06 Local projection:** Registry applies only signature-verified events in contiguous sequence order. A gap, fork, stale head, or state-root mismatch prevents readiness.
- **I-07 Recovery:** the event stream is authoritative. Recovery replays authenticated events; it never infers missing history from summary counters or timestamps.
- **I-08 Fail closed:** an unavailable/ambiguous Witness or Anchor, invalid signature, unrecognized epoch, or inconsistent head returns 503 and moves the affected shard to RECOVERY_REQUIRED or QUARANTINED.
- **I-09 Shard isolation:** sequence and hash chains are per shard. No global cross-shard transaction/order is claimed.
- **I-10 Honest status:** anti-replay remains NOT_IMPLEMENTED until the complete independent Staging evidence and recovery/rollback matrix pass.

## 6. Proposed event and receipt contract

The exact wire schema is a Phase A/B contract gate. The following fields are mandatory design requirements, not implemented fields.

| Field | Purpose |
|---|---|
| schema_version | Canonical event/receipt schema version. |
| namespace | Logical Registry namespace. |
| shard_map_version | Immutable identity-to-shard mapping version. |
| shard_id | Stable shard identifier. |
| epoch | Witness generation/fencing epoch; unknown epochs fail closed. |
| sequence | Monotonic sequence within the shard. |
| previous_event_hash | Hash of the immediately preceding event; genesis value is fixed by the schema. |
| event_hash | Domain-separated hash of the canonical event payload. |
| operation_id | Stable identifier for one logical consume attempt, reused on retries. |
| identity | Full issuer, workflow identity, repository ID, run ID and run attempt. |
| record_sha256 | Candidate evidence digest. |
| outcome | CONSUMED, REPLAY or IDENTITY_CONFLICT. |
| signer_id / key_id | Identifies the authorized signing key and authority. |
| signature | Signature over the canonical receipt payload. |
| anchor_reference | Proof/reference for the independently retained event and checkpoint. |

Canonicalization must be deterministic and versioned. RFC 8785 JSON Canonicalization Scheme is a candidate because the current API is JSON; cross-runtime test vectors must prove byte-for-byte compatibility before adoption. Event hashes must use domain separation and must exclude the signature field to avoid circular hashing. The signature must cover the event hash, previous hash, sequence, identity, digest, outcome, namespace, epoch and shard-map version.

Ed25519 is a candidate signature algorithm, not a final selection. Runtime support, key-custody integration and cross-language test vectors must be verified before implementation. The Registry Worker receives only pinned public verification keys. The private key must never be stored in Registry SQLite, Worker variables, repository files, or logs.

## 7. Operation protocol

1. Validate the existing trusted caller, exact payload and authorization.
2. Require a caller-generated operation ID that is persisted before the first network call and reused for every retry of that logical operation. Reject reuse with a different canonical request hash.
3. In a local synchronous transaction, insert or load a durable PREPARED intent containing the operation ID, identity, digest, request hash and shard-map version. No consume success is returned at this point.
4. Ask TRA/Witness to append idempotently. Its atomic transaction must enforce both operation-ID uniqueness and identity uniqueness, and compare-and-swap the expected per-shard head.
5. TRA/Witness assigns the next sequence, computes the event hash and commits the identity decision and event record atomically.
6. TRA/Witness signs the canonical event envelope after its transaction commits. Anchor verifies the TRA signature and expected previous head, stores the signed event in retention-locked append-only history, advances its own per-shard checkpoint/state-root manifest, and returns an Anchor attestation bound to namespace, shard-map version, epoch, sequence, previous hash and event hash.
7. TRA returns a composite receipt containing the signed event and Anchor attestation. Registry verifies both authorities. If Anchor is unavailable, the Witness event remains pending/unanchored and the caller receives no successful consume result. The Anchor must retain the full event stream or equivalent complete authenticated archive; a head-only checkpoint can detect rollback but cannot reconstruct missing state.
8. Registry verifies the signature, key status, namespace, shard-map version, epoch, sequence, previous hash and event hash. It stores the receipt in a durable inbox and applies it to the local projection only when the prior sequence is present.
9. Registry marks the intent LOCAL_APPLIED and returns the authoritative outcome only after the local projection and local high-water are consistent. If local application fails after the Witness/Anchor commit, return 503 RECOVERY_REQUIRED; the next retry must recover the same operation rather than create a new decision.

### Ambiguous timeout rule

A timeout does not prove that the Witness failed. Registry/caller must query by operation ID and identity. If the Witness reports a committed receipt, verify and apply it. If the operation is absent under a strongly consistent lookup, retry the same operation ID and request hash. If lookup is unavailable, stale, or contradictory, stop and fail closed. Never generate a new operation ID merely to escape an ambiguous result.

This protocol is a sequence of durable, idempotent steps with reconciliation. It is not a cross-system atomic transaction. It does not promise exactly-once execution outside the consumption decision itself.

## 8. Per-shard sequencing, state root and concurrency

The current mapping derives one of 32 shard names from SHA-256 of the versioned identity tuple. Preserve that mapping as version v1 until a separately reviewed migration exists.

- Each shard has its own epoch, sequence, previous hash and current head.
- Witness append uses compare-and-swap against the expected previous sequence/hash. The Witness transaction serializes competing appends.
- Different identities in the same shard can race. A losing append refreshes the authoritative head and retries with the same operation ID and request hash; it must not allocate a local sequence.
- Registry may receive receipts out of order. It stores them as pending inbox entries and applies them only in contiguous sequence order. It must not use an in-memory mutex as the durability mechanism.
- The Anchor stores every accepted event envelope plus the per-shard head. It periodically or synchronously anchors a deterministic identity-state root. The root is computed over the canonical identity-to-first-digest mapping, not over mutable counters alone.
- Before a shard becomes READY after startup/recovery, Registry compares its local high-water and state root with the authenticated Witness/Anchor values. Periodic full reconciliation detects selective local row deletion that a matching sequence number alone would miss.
- A change to shard count, identity serialization, hash algorithm or shard naming creates a new shard-map version. Re-sharding requires a separate dual-read/cutover protocol and an explicit Witness/Anchor cutover record. No cross-shard atomicity is implied.

Anchor must retain the complete authenticated event archive. A head-only checkpoint can detect rollback but cannot rebuild missing state and is therefore insufficient.

### Legacy baseline bootstrap and cutover

The current Registry has already accepted identities. Before Witness-backed consumption can be enabled, a one-time baseline must import every existing replay_consumptions identity-to-digest binding; otherwise an identity already consumed before cutover could appear unused to Witness.

- Gate writes across all 32 shards for the baseline window, or define and prove an equivalent per-shard freeze/cutover protocol. Cloudflare multi-object exports are not cross-object consistent and must not be treated as the authoritative snapshot.
- For each shard, validate consumption/summary consistency, capture the complete sorted identity/digest/consumed_at rows and current aggregate summary, compute a canonical state root, and record namespace, shard-map version, shard ID and snapshot metadata.
- Create and sign a LEGACY_BASELINE manifest for each shard and retain it in Anchor. Seed the Witness identity-uniqueness index atomically from the exact rows before enabling new writes. Preserve the existing replay-registry-v1 identity mapping.
- A partial seed leaves the affected shard gated. Verify row counts, roots, duplicate identities, per-shard totals and all 32 manifests before cutover. Use a signed global manifest listing the 32 shard roots; do not claim a cross-object atomic snapshot.
- The current replay_audit_summary is aggregated and the legacy replay_audit_events table is dropped after migration. Individual pre-cutover replay/conflict attempts cannot be reconstructed. Preserve historical counters/timestamps as LEGACY_BASELINE metadata; do not fabricate event records or claim event-level proof for pre-cutover history.
- Treat baseline import/cutover as a separate implementation phase with interruption, retry, duplicate-seed and partial-shard tests. No consume route may switch to Witness until all baseline checks pass.

## 9. Recovery and anti-rollback algorithm

The affected shard is not allowed to serve new consume requests while reconciliation is running.

1. Enter RECOVERY_REQUIRED and reject new consume operations with 503.
2. Fetch the authenticated per-shard Witness head, Anchor checkpoint, epoch and shard-map version.
3. Compare local epoch/sequence/hash/state root with both independent authorities.
4. Classify the result:
   - **Local behind:** restore/replay missing authenticated events in strict sequence.
   - **Local ahead of Anchor/Witness:** QUARANTINED; local state cannot authorize itself.
   - **Same sequence, different hash:** QUARANTINED as a fork or tampering event.
   - **Witness behind Anchor:** reconstruct Witness state from the Anchor's complete authenticated archive, then re-verify identity uniqueness and head.
   - **Anchor behind Witness or missing event:** QUARANTINED; independent recovery evidence is incomplete.
   - **Unknown epoch or shard-map mismatch:** QUARANTINED pending a separately authorized migration/recovery procedure.
   - **Matching high-water but different state root:** rebuild the local projection from the authoritative event stream.
5. Replay each event only if its signature, event hash, previous hash, sequence, namespace and shard-map version validate. Replaying the same event twice must be idempotent.
6. Rebuild consumption and audit-summary projections deterministically from the event stream. The first CONSUMED event establishes the identity digest; later REPLAY and IDENTITY_CONFLICT events update derived audit counters only.
7. Reconcile all PREPARED intents by operation ID and identity. A committed Witness event is applied locally; a definitively absent event can be appended using the same operation ID; ambiguous state remains blocked.
8. Recompute the local identity-state root and compare it with the authenticated root. Verify no sequence gaps, forks, duplicate identities or unresolved operations remain.
9. Mark the shard READY only after all checks pass and record a signed recovery report with exact heads, roots, event range and code SHA.

A restore operator may use Cloudflare PITR to recover the same DO database, but that restore must be followed by this algorithm before traffic resumes. A PITR bookmark alone is not proof of freshness.

## 10. State machine and crash recovery

| State | Durable evidence | Allowed action |
|---|---|---|
| NORMAL | Local head/root matches Witness and Anchor. | Accept new validated operation. |
| PREPARED | Local intent/outbox exists; no final Witness receipt yet. | Query/append the same operation ID. No success response. |
| WITNESS_COMMITTED | Witness decision exists and Anchor retention is confirmed; signed receipt is recoverable. | Verify receipt and apply locally. |
| LOCAL_APPLIED | Receipt and projection are committed at the expected sequence. | Return outcome; retain evidence. |
| RECOVERY_REQUIRED | Missing response, local lag, incomplete application, unavailable authority or unresolved gap. | Reject new consumes; reconcile. |
| QUARANTINED | Fork, invalid signature, local-ahead state, unknown epoch/map, Anchor/Witness contradiction or compromised key. | Reject all consume writes; require explicit incident/recovery procedure. |

| Crash point | Restart/retry behavior |
|---|---|
| Before local intent commit | No remote append is allowed to have started; retry begins a new prepared operation. |
| After PREPARED, before Witness append | Reuse the persisted operation ID and request hash; query then append if definitively absent. |
| Witness append committed, response lost | Lookup by operation ID and identity; recover the same event/receipt. |
| Witness append committed, Anchor unavailable | No successful receipt; event remains pending and retry Anchor idempotently. |
| Anchor retained event, signer response lost | Lookup the same operation; signer finalizes/reissues the same receipt. |
| Receipt received, local apply not committed | Verify and apply the same receipt in sequence. |
| Local apply committed, HTTP response lost | Retry returns the prior operation result; it must not create another CONSUMED decision. |
| PITR removes local intent/rows | Compare with Anchor/Witness, replay missing events, rebuild projection and state root before readiness. |

## 11. Key lifecycle and audit requirements

- Use asymmetric signatures; the Registry Worker holds only public verification keys.
- Private signing keys live in an independently controlled KMS/HSM or equivalent signer boundary. Key custody must be evidenced, not inferred from a configuration name.
- Receipts carry key ID and schema version. Public-key rotation uses an explicit overlap window with old/new verification tests and a defined cutoff.
- Revocation/compromise triggers QUARANTINED for receipts signed by the affected key after the documented compromise boundary. Recovery must not silently accept a revoked key.
- Logs contain operation IDs, sequence numbers, outcome, event hashes and non-secret correlation data only. Never log bearer credentials, private keys or full secret material.
- Witness and Anchor retention, access logs, backup policy, administrative separation and deletion protection are independent acceptance evidence.

## 12. TDD and adversarial test matrix

Every case must be written RED first, then implemented without weakening assertions. Tests run against a deterministic Witness/Anchor fake before service integration, then against isolated deployed Staging. Each test records exact fixture, injected fault, expected response/state and invariant.

| ID | Setup / injected fault | Expected result and invariant |
|---|---|---|
| RR-001 | Witness unavailable before append | 503; no local CONSUMED projection; I-08. |
| RR-002 | Timeout before Witness append | Strong lookup says absent; same operation ID can retry; I-03. |
| RR-003 | Witness append succeeds but response is dropped | Lookup returns same signed receipt; no duplicate sequence; I-03/I-04. |
| RR-004 | Anchor unavailable after Witness append | No success response; event remains pending and retry is idempotent; I-05/I-08. |
| RR-005 | Anchor append succeeds but acknowledgment is dropped | Lookup/retry returns same anchor record; no duplicate anchor sequence; I-05. |
| RR-006 | Local finalize SQL transaction fails after receipt | 503 RECOVERY_REQUIRED; next attempt applies same receipt; I-06. |
| RR-007 | DO instance restarts/hibernates at every await boundary | Recovery uses durable intent/inbox, not process memory; I-03/I-06. |
| RR-008 | Restore a stale PITR bookmark | Local-behind detected; replay before READY; I-06/I-08. |
| RR-009 | Forged, malformed or wrong-key signature | QUARANTINED; no projection mutation; I-06. |
| RR-010 | Witness/Anchor sequence is lower than a previously anchored head | Detect rollback; QUARANTINED or restore from complete archive; I-04/I-05. |
| RR-011 | Same sequence with a different event hash | Fork detected; QUARANTINED; I-04. |
| RR-012 | Delete a local consumption row but retain local head | State-root mismatch; rebuild before READY; I-06. |
| RR-013 | Local high-water is ahead of Witness/Anchor | QUARANTINED; local data never self-authorizes; I-06/I-08. |
| RR-014 | Same identity, same digest, new operation ID | REPLAY; original identity binding remains unchanged; I-01/I-02. |
| RR-015 | Same identity, different digest | IDENTITY_CONFLICT; first digest remains authoritative; I-01/I-02. |
| RR-016 | Reuse operation ID with changed request hash | Reject conflict; original receipt remains unchanged; I-03. |
| RR-017 | Concurrent requests for same identity | Exactly one CONSUMED decision; remaining new operations are REPLAY or conflict; I-01. |
| RR-018 | Concurrent different identities in one shard | Witness CAS allocates unique contiguous sequences; local apply is ordered; I-04/I-06. |
| RR-019 | Two callers race with the same expected shard head | One CAS wins; loser refreshes and retries same operation ID; I-03/I-04. |
| RR-020 | Shard-map version changes unexpectedly | Reject and quarantine; no silent routing to an empty shard; I-09. |
| RR-021 | One shard in a multi-shard recovery fails | Successful shards remain individually verified; global completion is not claimed; I-09. |
| RR-022 | Rotate keys with old/new overlap | Both valid key windows verify; cutoff is enforced; key lifecycle invariant. |
| RR-023 | Revoke/compromise a signing key | Invalidated receipts are rejected according to incident boundary; QUARANTINED. |
| RR-024 | Corrupt, omit, reorder or duplicate an archived event | Hash/sequence verification fails; no partial READY; I-04/I-06. |
| RR-025 | Replay the same recovery range twice | Projection and summaries remain identical; recovery is idempotent; I-07. |
| RR-026 | Witness and Anchor report different heads or roots | QUARANTINED; no authority is guessed; I-05/I-08. |
| RR-027 | Baseline snapshot omits or duplicates a pre-existing identity | Seed rejected; shard remains gated; no legacy identity can be consumed again. |
| RR-028 | Baseline seed is interrupted after some shards/rows | Resume idempotently from signed per-shard manifests; no partial global cutover. |
| RR-029 | Legacy summary has replay/conflict counters but no event rows | Preserve aggregate baseline metadata; never synthesize per-attempt historical events. |

The local test suite must additionally prove deterministic canonicalization vectors across the Worker and Security Engine runtimes, including Unicode, escaping, integer boundaries and unknown fields.

## 13. Atomic implementation plan

Each phase is a separate isolated branch/Draft PR. A phase may not absorb unrelated fixes. No phase merges or deploys automatically. The legacy baseline cutover is separate because existing consumed identities must be seeded before the Witness can safely become authoritative.

| Phase | Scope boundary | Entry criteria | Exit criteria / tests | Disable or rollback |
|---|---|---|---|---|
| **A — Contract and threat model** (this PR) | Documentation and fixtures only. | Current source and platform constraints inspected. | Design reviewed; current-state inventory, invariants, protocol, crash matrix, test IDs, legacy baseline and acceptance gates are explicit. | Revert documentation-only PR; no runtime effect. |
| **B — Canonical receipt primitives** | Pure functions for canonicalization, event hash and signature verification; no network or storage. | Phase A accepted; schema and test vectors fixed. | Cross-runtime golden vectors; malformed/unknown schema/key rejection; focused and full CI. | Keep primitives unused; revert isolated PR. |
| **C — Witness protocol abstraction** | Interface, typed outcomes and deterministic in-memory Witness/Anchor fakes only. | Phase B green. | All protocol and fault-injection tests pass; no provider dependency. | No runtime binding; revert isolated PR. |
| **D — Independent Witness and Anchor service** | Separate repository/service, schema, uniqueness constraints, CAS, append-only retrieval, signer integration and retention-locked Anchor. | Phases A-C green; trust-domain and key-custody design approved. | Independent integration tests prove atomic identity uniqueness, per-shard CAS, append/readback, signed event envelopes, Anchor attestations, immutable archive and rollback detection. | Service remains unreferenced by Registry; disable its endpoint without affecting current Registry. |
| **E — Legacy baseline bootstrap** | One-time snapshot, signed per-shard LEGACY_BASELINE manifests, Witness identity-index seed and cutover fence. No new consume route. | D green; all 32 shard mapping and current local row/summary consistency validated. | All existing identity/digest rows seeded exactly once; per-shard/global roots and counts reconcile; interrupted/partial seed is resumable; historical aggregate audit data is preserved without fabricated events. | Keep current Registry as active authority; do not switch traffic; discard only an uncommitted candidate seed, never delete anchored evidence. |
| **F — Registry intent/outbox state machine** | Add operation ID, durable PREPARED intent, receipt inbox and ordered local projection. No recovery UI or Security Engine change. | D and E green. | Crash/timeout/concurrency matrix; local transaction tests; no success before anchored receipt and local apply. | Feature remains disabled; no consume path switches without explicit Staging authorization. |
| **G — Recovery and reconciliation** | Compare heads/roots; authenticated event replay; projection rebuild; quarantine and readiness gates. | F green with deterministic fixtures. | PITR-stale simulation, deleted-row/root mismatch, local-ahead/fork, Witness-behind-Anchor recovery, baseline consistency and idempotent replay tests. | Keep affected shards fail-closed; restore from verified archive only. |
| **H — Security Engine consumer** | Update master-brain-security-engine/tools/consume_replay_registry.py and workflow contract for operation ID, composite receipt and recovery responses. | F/G contracts frozen; consumer PR #38 baseline reviewed. | Consumer tests prove stable operation ID, no blind retry, 201 + verified CONSUMED only, and fail-closed recovery. | Keep consumer Draft/unmerged; no live secret required for local CI. |
| **I — Isolated Staging qualification** | Separate Witness/Anchor and Registry Staging only. No Production. | A-H green; independent credentials and key custody ready. | Authenticated live fault matrix, restore/replay, timeout ambiguity, concurrency, baseline cutover, key rotation/revocation, evidence tied to exact SHAs. | Disable candidate route; keep existing Production untouched. |
| **J — Adversarial review and evidence refresh** | Independent hostile review, source-pin refresh, full-history secret scan and evidence reconciliation. | I evidence complete. | No unresolved critical/high findings; exact HEAD checks pass; explicit GO/NO-GO record. | Retain Draft/NOT_IMPLEMENTED on any gap. |

## 14. Acceptance gates and status rules

The status must remain **anti_replay_status=NOT_IMPLEMENTED** until every required gate is satisfied. Passing unit tests, a green CI run, a deployed Worker, or a successful single POST is insufficient.

Required evidence before any status change:
1. Exact source SHA for Registry, Witness, Anchor and Security Engine consumer.
2. Focused and full CI on each exact candidate HEAD.
3. Full-history secret scan and allowlist integrity checks.
4. Independent Witness and Anchor administrative/control-plane evidence.
5. Signer key custody, public-key pinning, rotation and revocation evidence.
6. Authenticated live Staging consume, replay, conflict, concurrency and ambiguous-timeout matrix.
7. Real stale-PITR restore, deleted-row detection, Witness/Anchor disagreement, archive replay, legacy baseline seed/cutover, and projection-root reconciliation evidence.
8. Independent adversarial review and source-pin/conformance refresh.
9. Confirmation that no Production resources, secrets, data, deployments or migrations were changed during qualification.

**NOT IMPLEMENTED** remains correct while implementation or proof is absent. **BLOCKED** applies when a required independent authority, credential, key-custody proof, platform capability or live Staging test is unavailable. Neither status may be replaced by an inferred success.

## 15. Open decisions for later evidence

- Which independent platform/account will host TRA/Witness and Anchor, and who will administer each trust domain?
- Which immutable retention mechanism and deletion-protection policy are available and affordable?
- Which signing algorithm and KMS/HSM integration are supported by both Worker and consumer runtimes?
- What are the required retention, privacy, event-volume and recovery-time objectives?
- How will a shard-map migration be performed without weakening historical identity uniqueness?
- What is the operational approval and evidence procedure for PITR restore and QUARANTINED recovery?

These decisions are intentionally not guessed in Phase A. No credentials, account changes, service creation or deployment are authorized by this document.
