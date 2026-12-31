# Replay Registry High-Water Coordination and Recovery Design

**Status:** Owner-approved architecture mapping; Phase D contract refinement and test-harness work only.
**Parent:** `d31287f0c8a304ab911a3faa48d6169ffe46bcea`.
**Normative parent:** `cloud-agent/docs/replay-registry-independent-authorities-phase-d.md`, `replay-registry-event-v2-wire-contract.md`, `replay-registry-witness-protocol.md`, and `replay-registry-recovery-anti-rollback-design.md`.

## 1. Corrected architecture decision

Do not create a second high-water database, a competing TRA authority, or a second Witness log.

- **Witness remains the authoritative linearizable decision log.** Its existing atomic append transaction owns namespace-wide operation uniqueness, namespace-wide CONSUMED identity uniqueness, one-time Policy authorization consumption, shard sequence allocation, event append, and the Witness head.
- **Anchor remains the independently administered append-only archive.** It verifies complete Witness-signed envelopes and policy authorization, retains complete envelopes, advances its own monotonic archive checkpoint, and exposes verifiable exact/range readback.
- **Policy / Key Authority remains the key and authorization authority.** It issues one-time append authorizations and signed Keyset checkpoints. Keyset epoch monotonicity is not conflated with Witness event sequence or Anchor archive sequence.
- **Consumer owns durable PREPARED intent.** It persists the stable operation ID and canonical request hash before the first authority call.
- **TRA is a coordination/reconciliation facade only.** It coordinates the existing Witness and Anchor contracts, retries the same operation, resolves ambiguous acknowledgements, and returns typed state. It owns no independent decision log, no competing revision counter, and no authority private key.

The term High-Water is a set of separately scoped monotonic heads, not one global counter:
1. Witness per active shard stream, with namespace-wide operation and identity indexes.
2. Anchor per immutable archive locator/stream and its signed checkpoint.
3. Policy/Key Authority keyset epoch, independently checkpointed and externally witnessed.
4. Third-domain observation of Anchor/Keyset checkpoint heads, outside the administrative control of Witness and Anchor.

## 2. Why this mapping is required

A second TRA store would create dual-write ambiguity: Witness could commit while TRA did not, or TRA could advance while Witness did not. A local transaction cannot atomically commit across independent administrative services. The design therefore uses explicit durable intent, idempotent authority operations, signed receipts/checkpoints, and reconciliation—not a fictitious distributed ACID transaction.

The Witness append is the linearization point for the decision. Anchor confirmation is a separate evidence/finality step. A result is fully archived only after exact Anchor confirmation. A timeout after either mutation is UNKNOWN until the same operation/event is resolved by strongly consistent lookup.

## 3. Authority invariants

1. Namespace-wide `operation_id` uniqueness is independent of shard-map epoch.
2. Namespace-wide `CONSUMED` identity uniqueness is independent of shard-map epoch.
3. The same operation ID and same request hash recover the original immutable Witness envelope; same ID with a different request hash is a conflict.
4. Policy authorization is consumed exactly once, atomically with Witness append; exact committed retry does not consume another authorization.
5. Witness event sequence and previous-event hash use compare-and-swap under the active fenced shard-map epoch.
6. Anchor retains the complete signed Witness envelope and independently verifies Witness and Policy signatures, key epochs, namespace, authorization, event hash, locator, sequence, and predecessor.
7. Anchor archive checkpoint and Keyset checkpoint high-water are distinct streams and must not be conflated with Witness event sequence.
8. Keyset epoch rollback, same-epoch fork, skipped epoch, invalid previous checkpoint hash, and issue-time regression fail closed.
9. A third independently administered observation domain retains/verifies signed Anchor and Keyset checkpoint heads; Anchor cannot be its own sole rollback witness.
10. Consumer PREPARED intent precedes authority mutation; local projection is derived and never self-authorizing.
11. No timeout, partial read, stale read, empty response, or unavailable authority is interpreted as NOT_FOUND or success.
12. Reconciliation can append explicit recovery evidence or quarantine; it never rewrites/truncates history or lowers a head.

## 4. TRA facade contract

TRA is stateless with respect to authoritative decisions. It may use bounded, non-authoritative caches, but every decision is derived from the underlying authorities and verified evidence.

Suggested orchestration operations:
- `submitPreparedOperation(intent)`: validate immutable intent and call Witness append using the existing operation ID/request hash and one-time Policy authorization.
- `resolveWitnessOperation(scope, operation_id, request_hash)`: strong lookup; exact matching envelope means WITNESS_COMMITTED; conflicting binding means QUARANTINED; unavailable/stale/contradictory means UNKNOWN.
- `archiveWitnessEnvelope(envelope)`: send the exact complete signed envelope to Anchor; exact retry is idempotent.
- `resolveAnchorEvent(locator, event_hash)`: exact strong lookup and checkpoint verification.
- `reconcileOperation(intent)`: compare consumer PREPARED, Witness operation/identity/head, Anchor exact event/head, and checkpoint evidence; return a typed state.
- `reconcileHighWater(stream)`: compare Witness head, Anchor checkpoint, signed Keyset checkpoint, and third-domain observation without merging their sequence spaces.

All operations carry explicit namespace, protocol version, operation/event identity, correlation ID, and authority epoch where applicable. Correlation IDs are not operation IDs.

## 5. State machine and typed outcomes

Primary flow:
`PREPARED -> WITNESS_COMMITTED -> ANCHOR_CONFIRMED -> LOCAL_PROJECTED`

Control outcomes:
- `PENDING`: a known in-flight stage with a stable operation identity.
- `UNKNOWN`: evidence is insufficient or unavailable; no success or absence claim.
- `REJECTED`: a verifiable authoritative replay/identity/policy rejection.
- `QUARANTINED`: contradictory evidence, fork, rollback, signature/key failure, or incomplete immutable archive.
- `RECOVERY_REQUIRED`: an authority commit is proven but the next stage/local projection needs same-operation recovery.

Only `ANCHOR_CONFIRMED` may be reported as fully archived. Whether a business action may be acknowledged at `WITNESS_COMMITTED` is a separate consumer contract decision and must not be silently inferred by this facade.

## 6. Atomicity and recovery

No distributed ACID transaction is claimed. The protocol is a durable-intent + idempotent-append + reconciliation saga.

- Consumer commits PREPARED before calling Witness.
- Witness atomically checks operation/identity uniqueness, one-time authorization, expected shard head, and event append.
- If Witness acknowledgement is lost, lookup/retry uses the same operation ID and request hash. Never mint a replacement ID.
- Anchor receives the exact signed Witness envelope. If its acknowledgement is lost, exact locator/hash lookup resolves it; never create a second event.
- If Anchor is unavailable after Witness commit, state remains WITNESS_COMMITTED/RECOVERY_REQUIRED; no full archive success.
- If local projection fails after both authorities commit, replay the same verified evidence and idempotently rebuild projection.
- If Witness and Anchor disagree, or either head regresses against a third-domain checkpoint, quarantine the affected namespace/shard/keyset stream.
- A missing operation lookup without a signed, strongly consistent absence proof is UNKNOWN. The first implementation must not fabricate absence proofs.

## 7. High-water stream semantics

Do not compare numeric revisions across different authority domains.

- **Witness event head:** `(namespace, authority_epoch, shard_map_version, shard_id, sequence, event_hash)`. Namespace-wide uniqueness indexes survive shard-map changes; old epoch is fenced/read-only after verified cutover.
- **Anchor archive head:** `(namespace, authority_epoch, shard_map_version, shard_id, sequence, event_hash, checkpoint_hash)`, with complete envelope retention and snapshot-bound range proofs. Sequence remains continuous across authority-epoch advances for the same `(namespace, shard_map_version, shard_id)` stream.
- **Keyset head:** `(authority_id, bootstrap_root_key_id, bootstrap_root_digest, keyset_epoch, checkpoint_hash, issued_at)`. The root digest is domain-separated SHA-256 over the canonical NFC bootstrap-root tuple `(authority_id, signer_id, key_id, key_epoch, public_key)` under `MASTER-BRAIN-REPLAY-KEYSET-BOOTSTRAP-ROOT-V2`. Every successor and exact retry must match the persisted root key ID and digest; a root substitution fails closed. Genesis and each successor must also satisfy exact epoch progression, previous hash link, monotonic issue time, and valid signer/role/key intervals.
- **Third-domain observation:** binds authority identity, stream locator, observed revision/epoch, head/checkpoint hash, observation sequence/time, and prior observation hash. Its signer and administrators must be independent of Witness, Anchor, Policy/Key Authority, and consumer.

A same-revision different hash is a fork. A lower revision/epoch than a previously trusted observation is rollback. A gap or missing predecessor is UNKNOWN/QUARANTINED according to whether contradictory evidence is proven. No automatic reset is allowed.

## 8. Trust boundaries

Witness, Anchor, Policy/Key Authority, and third-domain checkpoint observer require independently controlled administration, service identities, key custody, and backup/restore authority. TRA and consumer are clients/orchestrators, not authority domains.

A Worker test runtime or two classes in one Cloudflare account cannot prove this independence. D4 provider qualification must use separate non-production accounts/projects and independently administered credentials. HSM/KMS custody and retention-lock evidence are external gates. No credentials or key material are provisioned by this change.

## 9. TDD / qualification matrix

Before adapter implementation, add provider-neutral contract tests and deterministic fault-injection coverage for:
- same operation ID/same request hash after Witness commit + dropped acknowledgement returns byte-identical original envelope;
- same operation ID/different request hash rejected without mutation;
- concurrent same identity across different shard-map epochs yields at most one CONSUMED;
- consumed Policy authorization cannot bind a second operation or head;
- stale expected Witness head rejected; same-sequence different hash quarantined;
- Anchor stores the complete envelope and exact retry is idempotent;
- Anchor rejects invalid Witness/Policy signature, revoked/wrong epoch, altered envelope, gap, predecessor mismatch, locator conflict, and event hash reuse;
- Anchor range pagination cannot claim completeness from a partial page or changed snapshot;
- Witness/Anchor outage and stale/contradictory lookup yield UNKNOWN, not NOT_FOUND;
- Anchor and Keyset heads cannot be compared by numeric revision;
- keyset epoch rollback/fork/gap/time regression rejected;
- third-domain checkpoint detects restored stale Anchor/Keyset state;
- consumer restart recovers from durable PREPARED with same operation ID;
- local projection rollback cannot lower an authoritative head;
- namespace/tenant isolation and non-disclosing cross-scope denial.

In-memory fakes prove contract logic only. D4 needs multi-process/provider tests and independent control-plane evidence.

## 10. Phase gates and scope

This child change is limited to:
- D1: precise high-water/TRA coordination contract refinement.
- D2: explicit trust-boundary and third-domain observation model.
- D3: provider-neutral conformance tests/fault-injection where they do not pretend to prove external independence.

It does not implement a new authority database or deployable TRA, real Witness/Anchor providers, consumer live path, external checkpoint observer, HSM/KMS integration, signed absence proofs, cloud resources, staging or production deployment.

D4 provider implementation and D5 staging evidence require separate isolated repositories/resources and explicit authorization. `anti_replay_status=NOT_IMPLEMENTED` remains unchanged.


## 11. Local consistency comparator (D3 scope)

The Cloud Agent exposes `reconcileReplayRegistryHighWaterV2` as a pure consistency comparator. Its inputs are:
- a strongly consistent Witness head;
- when Anchor is behind Witness, a cryptographically authenticated Witness ancestry proof for the exact Anchor sequence and immutable stream locator, explicitly bound to the exact observed Witness head `(authority_epoch, sequence, event_hash)`; absence or head-binding mismatch yields `UNKNOWN`, and a hash/scope/epoch conflict yields `QUARANTINED`;
- the state returned by successful Anchor checkpoint verification;
- the state returned by successful Keyset checkpoint verification;
- the latest independently authenticated third-domain observation for the exact Anchor stream;
- the latest independently authenticated third-domain observation for the exact Keyset authority.

The caller MUST authenticate the Witness/Anchor reads and cryptographically verify Anchor, Keyset, and third-domain evidence before passing the normalized states to this comparator. For `witness_ancestor`, the caller MUST verify the Witness Ed25519 signature over a domain-separated canonical proof digest whose signed body includes the immutable locator, `authority_epoch`, ancestor sequence/hash, and the exact Witness head sequence/hash. The normalized proof metadata includes the proof digest, Witness key ID, and key epoch; the comparator checks all head/scope bindings but does not re-verify the signature. The comparator itself does not authenticate adapters, establish strong consistency, persist state, perform network calls, or prove independence. A caller must not treat arbitrary JSON objects as authenticated evidence.

The comparator never compares Anchor sequence numbers with Keyset epochs. `PENDING_ARCHIVE` is permitted only when a cryptographically authenticated Witness ancestry proof binds the Anchor event hash at its exact sequence and immutable locator to the exact current Witness head, including authority epoch; a lower Anchor sequence or an unbound ancestor tuple is insufficient evidence of a valid prefix. For an Anchor-behind state, the ancestry epoch MUST equal the Anchor high-water epoch and MUST NOT exceed the current Witness head epoch. A monotonic Witness epoch advance while Anchor is still at a prior, proven prefix is valid archive lag and remains `PENDING_ARCHIVE`; an ancestor epoch ahead of the current Witness epoch is an epoch regression and MUST be `QUARANTINED`. When Anchor and Witness sequences are equal, their authority epochs MUST match. It returns only:
- `CONSISTENT`: Witness, Anchor, Keyset, and their third-domain observations match exactly.
- `PENDING_ARCHIVE`: Anchor is behind the Witness head, and the third domain confirms the exact current Anchor head.
- `PENDING_OBSERVATION`: the local Anchor/Keyset state is ahead of its last third-domain observation; final confirmation waits for a new independent observation. For the Anchor stream, an older observation may carry a lower authority epoch only when its sequence is also lower; a newer observation may carry a higher epoch only when its sequence is also higher. A crossed epoch/sequence ordering or an equal-sequence epoch mismatch is `QUARANTINED`.
- `UNKNOWN`: evidence is incomplete, malformed, unavailable, or the local read is behind the third-domain observation.
- `QUARANTINED`: scope mismatch, confirmed Anchor-ahead-of-Witness, or same-revision/hash fork.

The comparator is deliberately not a persistence mechanism. The actual monotonic observation log must be held by the separately administered third-domain service. The consumer must preserve its PREPARED intent and stable operation ID independently. Passing local tests proves only deterministic comparison behavior.


### 11.1 Normalized input schemas

The D3 comparator accepts exact, accessor-free, own-data-property objects:

- `witness_head`: `namespace`, `authority_epoch`, `shard_map_version`, `shard_id`, `sequence`, `event_hash`. The Witness adapter must attach the requested immutable namespace, authority epoch, and shard-map scope to its strongly consistent `getHead` result; the adapter must not infer or substitute scope.
- `witness_ancestor`: `namespace`, `authority_epoch`, `shard_map_version`, `shard_id`, `sequence`, `event_hash`, `witness_head_sequence`, `witness_head_event_hash`, `proof_hash`, `witness_key_id`, `witness_key_epoch`. The proof must be cryptographically verified by the adapter and bound to the exact supplied Witness head; the comparator independently checks the binding tuple.
- `anchor_state`: the exact state object returned by `verifyAnchorCheckpointV2`: `namespace`, `authority_epoch`, `shard_map_version`, `shard_id`, `sequence`, `previous_event_hash`, `event_hash`, `checkpoint_hash`, `checkpoint_time_ms`. The signed Anchor checkpoint core MUST bind `authority_epoch`.

- `keyset_state`: the exact state object returned by `verifyKeysetCheckpointV2`: `authority_id`, `bootstrap_root_key_id`, `bootstrap_root_digest`, `keyset_epoch`, `checkpoint_hash`, `issued_at_ms`. The digest pins the complete bootstrap-root tuple, including signer ID, key epoch, and public-key bytes.
- `observed_anchor`: the independently authenticated observation normalized to `namespace`, `authority_epoch`, `shard_map_version`, `shard_id`, `sequence`, `event_hash`, `checkpoint_hash`.
- `observed_keyset`: the independently authenticated observation normalized to `authority_id`, `bootstrap_root_key_id`, `bootstrap_root_digest`, `keyset_epoch`, `checkpoint_hash`. A root key ID or digest mismatch is quarantined even when authority ID, epoch, and checkpoint hash match.

All sequences/epochs/timestamps must be positive safe integers; hashes must be lowercase 64-character SHA-256 hex. The input and each nested record reject extra fields, inherited fields, accessors, symbols, and malformed values. The comparator does not invoke getters. A normalized observation is still untrusted unless its source signature and consistency guarantees were verified by the caller.
