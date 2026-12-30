# Replay Registry Witness Protocol Abstraction

**Status:** Phase C — protocol abstraction and deterministic test fakes only.
**Implementation status:** No external Witness or Anchor service is implemented or connected.

## Boundary

This module defines the minimum method surface and stable error vocabulary for future Witness and Anchor adapters. It does not create network clients, credentials, signing keys, storage, migrations, Worker routes, or consume-path integration.

The in-memory implementations under `test/helpers/` are deterministic test doubles. Their behavior is useful for protocol conformance and fault injection only; it is not evidence of independent authority, immutable retention, cryptographic attestation, production identity uniqueness, or anti-rollback.

## Witness adapter

An adapter passed to `assertWitnessAuthority` must expose:

- `append(request)`: atomically enforce operation-ID uniqueness, identity uniqueness, and compare-and-swap against the expected shard head; return the authoritative outcome and receipt.
- `lookupByOperation({ operation_id, identity_key, request_hash, namespace, shard_map_version })`: strongly consistent lookup for ambiguous append outcomes; return the same committed receipt or `NOT_FOUND`.
- `getHead({ shard_id })`: return the monotonic per-shard sequence and event hash.
- `readEvents({ shard_id, from_sequence, to_sequence })`: return the complete ordered event range needed for reconciliation.

The adapter must not infer absence from an unavailable, stale, or contradictory read. A retry must reuse the original operation ID and request hash.

## Anchor adapter

An adapter passed to `assertAnchorAuthority` must expose:

- `append(receipt)`: idempotently retain the complete event envelope and advance the per-shard checkpoint only when sequence and previous hash are contiguous.
- `lookupEvent({ shard_id, sequence, event_hash })`: retrieve the exact retained event.
- `getHead({ shard_id })`: return the independently maintained sequence and event hash.
- `readEvents({ shard_id, from_sequence, to_sequence })`: retrieve the complete retained archive range.

A production Anchor must additionally verify the Witness signature, enforce retention/deletion controls, and return a cryptographically verifiable attestation. Those requirements are not implemented by this Phase C fake.

## Typed failures

`ReplayAuthorityError` exposes a stable `code` and boolean `retryable`. It intentionally does not retain or serialize provider response bodies, credentials, or raw causes. Unknown/unavailable outcomes must fail closed.

The current error vocabulary includes invalid adapter/request, authority unavailable/not found, operation-ID conflict, stale head, acknowledgement lost, Anchor fork/gap/previous-hash mismatch, and quarantine.

## Deterministic fault injection

The test-only fake exposes explicit switches for:
- Witness unavailable before mutation;
- Witness commit followed by dropped acknowledgement;
- Anchor unavailable before mutation;
- Anchor retention followed by dropped acknowledgement.

It models stable operation lookup, identity uniqueness, per-shard compare-and-swap, contiguous Anchor retention, readback, and immutable snapshots. It is intentionally not imported by runtime Worker code.

## Exit criteria and non-claims

The Phase C suite must prove idempotent append/retry, identity and operation uniqueness, stale-head rejection, lost-ack recovery, Anchor continuity/fork rejection, independent head readback, and fail-closed unavailability.

Passing these local tests does not satisfy Phase D: independent deployment/control-plane separation, real signer custody, retention-locked archive, and authenticated Witness/Anchor integration remain unimplemented. `anti_replay_status=NOT_IMPLEMENTED` remains unchanged.
