# Replay Registry Authority Protocol — Phase C

**Status:** deterministic test abstraction only. No production adapter or runtime binding exists.

## Boundaries

The protocol coordinates two separately injected authorities:

- **Witness adapter:** append an operation idempotently, retrieve an operation by ID, and read the current per-shard head.
- **Anchor adapter:** retain an event envelope idempotently, retrieve an anchored envelope by event hash, read its per-shard head, and list retained events for a shard.
- **Verification callbacks:** verify the signed Witness envelope against an already authorized keyset, and verify an Anchor attestation against the expected event. This module does not discover keys or establish trust roots.

The abstraction returns a successful `COMMITTED` result only after both verification callbacks succeed and Anchor acknowledges the exact event. It does not imply a distributed transaction.

## Witness adapter contract

- `append({ event, request_hash, expected_head })` returns one of:
  - `{ status: "COMMITTED", envelope, head }`
  - `{ status: "HEAD_CONFLICT", head }`
  - `{ status: "OPERATION_ID_CONFLICT" }`
  - `{ status: "UNAVAILABLE" }`
- `getByOperationId(operationId)` returns `FOUND` with the original envelope, `NOT_FOUND`, or `UNAVAILABLE`.
- `getHead(event)` returns the current per-shard epoch, sequence and event hash.
- Reusing an operation ID with a different logical request hash is a terminal conflict. A retry with the same operation ID and request hash must return the original event.

## Anchor adapter contract

- `append({ envelope })` retains the exact signed envelope and returns `{ status: "ANCHORED", attestation }`.
- Duplicate append of the same event hash must return the original attestation.
- `getByEventHash(eventHash)` returns the original attestation or `NOT_FOUND`.
- `getHead(event)` and `listEvents(event)` expose the shard checkpoint and retained event sequence.
- An Anchor outage, lost acknowledgment, sequence gap or fork must never be represented as a successful composite receipt.

## Protocol behavior

- `append(event, { expectedHead })` computes a deterministic logical request hash, asks Witness to append with compare-and-swap, independently recomputes and checks the canonical event hash, verifies the returned signed envelope, then asks Anchor to retain it and verifies the attestation.
- `recover(operationId)` also recomputes the canonical event hash before trusting an existing Anchor record or attempting idempotent retention.
- `HEAD_CONFLICT` is a typed result for caller-controlled head refresh/retry using the same operation ID.
- `recover(operationId)` reads the original Witness decision and idempotently completes or retrieves its Anchor record. It never creates a new operation or event.
- A lost acknowledgment is ambiguous, not a negative decision. Recovery must use the original operation ID.
- All unknown, unavailable, malformed, or invalid authority responses fail closed.

## Deterministic fakes

`createInMemoryReplayAuthorities` is a test double with deterministic per-shard sequencing, operation-ID idempotency, identity-to-first-digest uniqueness, REPLAY and IDENTITY_CONFLICT outcomes, and fault injection for unavailable authorities and lost acknowledgments.

The fakes use process memory only. They are not durable across restart, do not provide cryptographic signing, do not establish independent administration or key custody, and are not suitable for production. Test verification callbacks are injected by tests and must not be confused with real signature verification.

## Non-goals

No network client, service schema, durable store, signer, keyset management, key rotation/revocation, baseline import, Registry consume route, local intent/outbox, projection, reconciliation, Staging deployment, or Production behavior is introduced. `anti_replay_status` remains `NOT_IMPLEMENTED`.
