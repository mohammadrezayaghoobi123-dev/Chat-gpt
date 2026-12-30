# Replay Registry Witness / Anchor Protocol v1

**Phase:** C — contract and deterministic in-memory test fakes only.  
**Status:** Candidate interface; no provider, persistence, network client, signer, or live consume integration.

## Trust boundaries

- **Witness** owns operation-ID idempotency, first-consumption identity binding, per-shard sequence allocation, and the authoritative append log.
- **Anchor** independently retains every accepted event envelope and maintains its own per-shard checkpoint.
- **Registry** coordinates the two authorities and local projection. It must not report success before Witness append, Anchor retention, and local receipt finalization.
- **Signer** is a later independent component. The Phase C fakes use an unmistakable `test-only:<event_hash>` marker; this is not a cryptographic signature or trust proof.

## Wire versions and outcomes

Witness protocol: `master-brain-replay-witness/v1`.  
Anchor protocol: `master-brain-replay-anchor/v1`.

Business outcomes are exactly `CONSUMED`, `REPLAY`, and `IDENTITY_CONFLICT`.

Witness append statuses: `WITNESS_COMMITTED`, `ALREADY_COMMITTED`, `HEAD_MISMATCH`, `SHARD_MISMATCH`, `OPERATION_CONFLICT`, `UNAVAILABLE`, `AMBIGUOUS`. `WITNESS_COMMITTED` is not final success.

Anchor append statuses: `ANCHORED`, `ALREADY_ANCHORED`, `HEAD_MISMATCH`, `FORK`, `INVALID_EVENT`, `UNAVAILABLE`, `AMBIGUOUS`.

Finalization statuses: `COMMITTED`, `ALREADY_COMMITTED`, `NOT_FOUND`, `RECOVERY_REQUIRED`, `QUARANTINED`.

## Request and sequencing contract

A Witness append request contains namespace, pinned shard-map version, exact shard ID, epoch, operation ID, logical request hash, full workflow identity, record digest, and the expected shard sequence/hash. The logical request hash is SHA-256 over the compact JSON array [master-brain-replay-operation-v1, namespace, shard_map_version, shard_id, epoch, operation_id, issuer, workflow_identity, repository_id, run_id, run_attempt, record_sha256]; expected-head fields are excluded so a retry can refresh the CAS head without changing its logical operation identity.

- Operation ID is checked before expected-head comparison. A retry of the same operation ID and request hash returns the original event, even if the shard head has advanced.
- Reuse of an operation ID with a different request hash is an operation conflict; it never replaces the original decision.
- For a new operation, Witness recomputes the identity-derived v1 shard ID and rejects a mismatch as `SHARD_MISMATCH`. Anchor independently recomputes the same mapping and rejects a wrongly routed event.
- For a new operation, Witness compares the expected sequence/hash with its current head and allocates exactly the next sequence using compare-and-swap semantics.
- The first identity/digest pair is `CONSUMED`. The same identity and digest under a new operation ID is `REPLAY`. The same identity with a different digest is `IDENTITY_CONFLICT`; the original digest binding is never changed.
- Every accepted attempt is an append-only event. Replay/conflict events advance the shard sequence but do not change the first-consumption binding.
- Shard assignment is recomputed by both authorities from `SHA-256(UTF8(JSON.stringify([\"replay-registry-v1\", issuer, workflow_identity, repository_id, run_id, run_attempt])))`; interpret the first four digest bytes as an unsigned big-endian 32-bit integer, then take modulo 32. The resulting ID is `replay-registry-v1-shard-00` through `-31`. A caller-supplied shard ID that differs from this deterministic assignment is rejected by both Witness and Anchor.
- Each shard chain begins at sequence 1 with the fixed all-zero genesis hash. Later events must point to the exact previous event hash.
- Shard heads and sequences are independent. No cross-shard transaction or global ordering is claimed.

## Required call sequence

1. Registry persists a local PREPARED intent (later phase).
2. Witness appends the operation and returns `WITNESS_COMMITTED` plus the complete event envelope.
3. Anchor verifies the event chain and retains the complete envelope, then returns an attestation.
4. Witness finalizes the operation against the matching Anchor attestation.
5. Registry verifies the final receipt and applies the local projection (later phase). Only then may the caller receive a success response.

A lost response is ambiguous, not a failed append. Query by the same operation ID and retry the same event/request. Never mint a new operation ID to escape an ambiguous result.

## Recovery reads

Both authorities expose a per-shard head/checkpoint and ordered event-range reads. Anchor retains the complete event archive; a head-only checkpoint is insufficient for rebuilding local state. Read ranges are inclusive and sequence-ordered. Re-reading the same range is idempotent.

## Deterministic fake boundary

The in-memory Witness and Anchor fakes are test support only. They exercise operation idempotency, identity uniqueness, per-shard CAS, append ordering, anchor retention, archive reads, and injected before/after-commit failures. Their deterministic signature marker and in-memory state do not prove cryptography, durability, independent administration, key custody, or production rollback resistance.

No route, Worker binding, Durable Object schema, secret, deployment, Production data, or Security Engine live behavior changes in Phase C.
