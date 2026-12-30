# Replay Registry Shard-Map Epoch Transition Contract

**Phase:** D — architecture and assurance design only  
**Status:** Proposed; no shard migration, directory, provider, credential, schema, or runtime path is implemented.  
**Parent:** Phase D independent Witness/Anchor architecture, PR #887 exact HEAD `20518ecb295a8e159fb6c4430b340e37a68d5e5f`.

## 1. Purpose

Close a correctness gap in the Phase D architecture: including `shard_map_version` in an event does not, by itself, prevent one canonical replay identity from being decided in two shards when routing changes.

This contract defines a fail-closed, monotonic transition between shard-map epochs. It applies to re-sharding, shard split/merge, namespace relocation, provider migration, and any change that can route the same identity to a different authority partition.

No transition may weaken the invariant:

> For a namespace, a canonical replay identity has at most one authoritative terminal decision across all shard-map epochs.

## 2. Immutable identity and epoch binding

Every PREPARED consumer intent and Witness event MUST bind:

- namespace / tenant scope;
- canonical replay identity and its canonicalization version;
- immutable `operation_id` and request hash;
- shard-map epoch ID and cryptographic hash of the complete map;
- shard ID selected by that map;
- protocol version.

The identity canonicalization version is independent of the shard-map epoch. A shard-map change MUST NOT change the meaning or hash of an existing identity. Any identity-canonicalization change is a separate protocol migration and is out of scope here.

The original operation ID, request hash, and epoch are immutable after PREPARED. An ambiguous retry MUST route to the original epoch and reuse the original operation ID. It MUST NOT be re-routed to the new epoch or assigned a replacement operation ID.

## 3. Epoch state machine

Allowed forward states:

`ACTIVE(E_n) -> DRAINING(E_n) -> FROZEN(E_n) -> VERIFIED(E_n,E_{n+1}) -> ACTIVE(E_{n+1})`

- **ACTIVE:** new PREPARED intents may bind to this epoch.
- **DRAINING:** no new intents bind to the old epoch; already PREPARED intents may finish only against the old epoch. New requests are rejected as not accepted before a PREPARED record is created; they are not silently queued, assigned a new epoch, or admitted through a fallback authority. The caller may retry only after a verified successor epoch becomes ACTIVE.
- **FROZEN:** no new Witness decisions are accepted in the old epoch. Every known operation is either conclusively committed/rejected or explicitly quarantined; UNKNOWN blocks activation.
- **VERIFIED:** independent verifiers have validated the old epoch's final heads, complete identity commitments, Anchor archive, and transition certificate.
- **ACTIVE(new):** the new epoch may accept new intents only after the transition certificate is independently anchored and the routing authority publishes a monotonic activation record.

No rollback to a prior epoch is permitted. An aborted transition before activation may leave the old epoch ACTIVE only if the freeze fence was never committed; after FROZEN, recovery is forward-only. If safe activation cannot be proven, remain frozen/quarantined. Quarantine is containment, not resolution: any unresolved UNKNOWN operation, including one marked QUARANTINED, blocks FROZEN -> VERIFIED and prevents activation of the successor epoch. Only exact authoritative recovery or a separately specified, independently evidenced terminal resolution can clear that blocker.

## 4. Required transition evidence

A transition certificate MUST be deterministic, signed, versioned, and bound to:

1. namespace / tenant scope and transition ID;
2. old and new epoch IDs, full shard-map hashes, and canonicalization version;
3. a per-old-shard final sequence and final event hash;
4. proof that every old-epoch event range was read completely and matched Anchor byte-for-byte;
5. a complete identity-commitment index root, record count, canonicalization profile, and range/completeness proofs;
6. disposition of every PREPARED operation, including explicit proof that no UNKNOWN operation was silently omitted;
7. mapping of each old identity commitment to its new shard under the new map;
8. the new epoch's imported/retained uniqueness commitments and proof that no identity can be admitted twice across the epoch boundary;
9. policy/key-authority approval, Witness freeze attestation, Anchor checkpoint, and third-domain checkpoint;
10. activation not-before time, signer key IDs/epochs, and the previous routing-authority checkpoint.

The transition certificate itself MUST be archived by Anchor and independently checkpointed in a third administrative domain before activation. A mutable database row or a successful deployment is not transition evidence.

If any event range, identity index, operation disposition, signature, checkpoint, or completeness proof is missing, the result is UNKNOWN and activation is prohibited.

## 5. Cross-epoch uniqueness and routing

The new epoch MUST enforce uniqueness against all prior identity commitments in the namespace, not merely identities newly written to the destination shard.

Acceptable implementation strategies require proof of one of:
- a globally authoritative uniqueness service whose namespace scope and atomicity span all epochs; or
- a complete, verified import of prior identity commitments into the new epoch before it accepts writes.

A best-effort asynchronous backfill, partial index, Bloom filter without a definitive exact lookup, or eventual-consistency cache is insufficient as the sole uniqueness guard.

The routing authority MUST publish a signed, monotonic epoch activation record. Consumers MUST reject stale, unsigned, rolled-back, or contradictory routing records. A consumer with an existing PREPARED intent uses the epoch stored in that intent; new intents use only the highest independently verified ACTIVE epoch.

Old-epoch authorities become read-only after activation. They remain queryable for exact operation recovery and audit. They MUST NOT accept new decisions.

No dual-write period is allowed for authoritative decisions. If old and new epochs can both commit the same identity during a transition, uniqueness is NOT established.

## 6. Failure and recovery semantics

| Condition | Required result |
|---|---|
| Old epoch has unresolved PREPARED operation | Keep transition DRAINING; recover same operation ID against old epoch |
| Witness or Anchor unavailable during freeze | UNKNOWN; no activation |
| Missing event range or incomplete identity index | FROZEN / QUARANTINED; no activation |
| Old head differs from Anchor checkpoint | Quarantine scope; preserve both evidence sets |
| New epoch import count/root mismatch | Reject transition; no new writes |
| Stale or rolled-back routing record | Reject routing; retain last verified epoch |
| Lost activation acknowledgement | Lookup exact transition ID and certificate hash; never create a new epoch |
| Duplicate identity appears in new epoch | Reject and quarantine; do not rewrite old history |
| Transition signer/key epoch invalid | Reject certificate and quarantine |
| Failure after activation | Do not reactivate old epoch; forward recovery under a newly evidenced epoch only |

A failed transition MUST NOT trigger automatic fallback to local SQLite, an unverified provider, or a previous epoch.

## 7. TDD and adversarial qualification

Before any provider implementation, the test harness MUST include:

1. Same identity concurrently submitted at old and new shard routes; at most one terminal decision.
2. Old PREPARED intent retried after DRAINING; exact operation ID and old epoch are preserved.
3. UNKNOWN old operation prevents FROZEN -> VERIFIED.
4. Missing one old event from the identity index prevents activation.
5. Identity-index root, count, or range proof mismatch prevents activation.
6. New epoch rejects a replay identity already committed in any old shard.
7. Stale/unsigned/rolled-back routing records are rejected.
8. Lost transition-certificate acknowledgement recovers by exact transition ID/hash.
9. Process restart at every transition state preserves the monotonic fence.
10. Concurrent transition attempts cannot activate two successor epochs.
11. Anchor or third-domain checkpoint omission blocks activation.
12. Cross-tenant transition material cannot be used to seed another namespace's uniqueness index.
13. A failed post-freeze transition remains frozen and requires an explicit forward recovery plan.
14. Full event-range and identity-index verification is bounded, paginated, and proves completeness rather than relying on a partial page.

Tests must include multi-process races, process-kill/restart, delayed/lost acknowledgements, partial range reads, stale checkpoints, and adversarial administrator actions. In-memory tests are necessary but do not qualify independent service boundaries.

## 8. Implementation gates

- **D-SM1 — Contract:** identity canonicalization and epoch binding are frozen.
- **D-SM2 — Proof format:** transition certificate, identity-index completeness proof, and third-domain checkpoint formats are specified.
- **D-SM3 — Harness:** adversarial cross-epoch tests pass against deterministic independent-process fakes.
- **D-SM4 — Provider qualification:** atomic uniqueness and immutable archive controls are demonstrated in isolated non-production resources.
- **D-SM5 — Staging:** explicit authorization, exact SHA evidence, signed transition and rollback/recovery drills; no Production implication.

## 9. Explicit non-claims

This document does not establish that shard-map epochs, routing authority, identity index import, transition certificates, or independent checkpoints are implemented. It does not authorize migration, deployment, schema changes, or Production use.

Until all required evidence exists, cross-epoch uniqueness and safe shard-map migration remain NOT ESTABLISHED.