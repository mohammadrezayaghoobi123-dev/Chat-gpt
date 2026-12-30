# Replay Registry D-SM2 — Shard-Map Transition Proof Format

**Status:** DESIGN CANDIDATE / NOT IMPLEMENTED / NO-GO FOR CUTOVER
**Parent:** PR #903, exact base `29bf93905ff5f8a0054d2dfe4b59528be49a8638`
**Normative contracts:** `replay-registry-shard-map-epoch-transition-contract.md`; `replay-registry-independent-authorities-phase-d.md`
**Related candidates:** Event v2 PR #899; Node checkpoint verifier PR #904; Python parity PR #47.

## 1. Purpose and boundaries

D-SM2 defines deterministic proof objects for a shard-map transition. It binds the old and new full-map hashes, complete old-epoch event ranges, the namespace-wide identity commitment index, every PREPARED-operation disposition, destination uniqueness import, Policy approval, Witness freeze, Anchor archive, and a third-administrative-domain checkpoint into one transition certificate.

This is a design-only contract. It does not add fields to Event v1 or v2, change their signature preimages, implement routing or an identity index, or authorize data movement, schema changes, staging, or Production cutover. A map version label, shard list, database row, successful deployment, partial page, or sampled proof is not evidence of completeness.

## 2. Normative invariants

1. A canonical identity has at most one consuming terminal decision per namespace across all map epochs.
2. `shard_map_version` is descriptive; every transition binds both old and new full-map hashes.
3. A map hash covers every route-affecting input: algorithm/profile and version, parameters, seed commitment, shard membership, weights/ranges/virtual nodes, fallback behavior, and identity canonicalization profile.
4. Every old-map shard, event range, and PREPARED operation is accounted for exactly once. Missing, inaccessible, expired, partial, contradictory, or UNKNOWN evidence blocks activation.
5. The successor proves it enforces the complete prior namespace-wide set of consuming identity commitments before accepting writes.
6. Policy, Witness, Anchor, and third-domain evidence must bind the same transition hash. A signature alone does not activate a map.
7. After FROZEN, recovery is forward-only; no fallback to the old map, local store, or unverified provider.

These preserve the existing [transition state machine and completeness contract](replay-registry-shard-map-epoch-transition-contract.md#L36-L63), [namespace-wide uniqueness rules](replay-registry-shard-map-epoch-transition-contract.md#L67-L79), and [independent authority boundaries](replay-registry-independent-authorities-phase-d.md#L30-L44).

## 3. Canonical map manifest and hash

### 3.1 Exact manifest envelope

`map_core` is strict UTF-8 JSON parsed under the v2 strict parser rules and canonicalized with JCS_NFC. Its exact top-level fields are:

| Field | Type | Rule |
|---|---|---|
| `schema_version` | integer | Exactly 1. |
| `namespace` | string | NFC-normalized namespace. |
| `shard_map_version` | string | Immutable and never reused within a namespace. |
| `identity_canonicalization_version` | string | Exact canonicalization profile; independent of map version. |
| `routing_profile` | string | Registered deterministic algorithm ID and version. |
| `routing_parameters` | object | All profile-defined route inputs, including hash function, public seed/seed commitment, keyspace, weights, fallback and virtual-node behavior. |
| `shards` | array | Complete shard set, unique IDs, canonical normalized-ID order, and profile-required routing descriptors. |
| `created_at_ms` | positive safe integer | Informational, but hash-bound. |

A versioned routing-profile registry defines exact parameter/descriptor schemas and executable routing semantics. Unknown profiles, unknown fields, missing route inputs, duplicate shard IDs, non-canonical ordering, or ambiguous fallback rules are rejected. A verifier cannot accept an unknown profile as opaque-but-valid. Secret route material is never embedded; if essential, a stable commitment and independent custody/use proof are required. A commitment alone does not prove custody.

### 3.2 Full-map hash

`map_hash = SHA-256(UTF8("MASTER-BRAIN-SHARD-MAP-V1\0") || JCS_NFC(map_core))`

The map envelope is exactly `{ "map_core": ..., "map_hash": ... }`; the hash is 64 lowercase hexadecimal characters. Recompute from the full manifest. Do not hash only the version, shard IDs, a subset, or a mutable database representation. Retain exact canonical bytes and immutable content-addressed references for both maps. A missing manifest, hash mismatch, or reused version with another hash is rejected.

## 4. Namespace-wide identity commitment index

### 4.1 Leaf definition

The index contains only authoritative `CONSUMED` identities. `REPLAY` and `IDENTITY_CONFLICT` remain in event-range evidence but do not create another consuming leaf.

`identity_commitment = SHA-256(UTF8("MASTER-BRAIN-REPLAY-IDENTITY-V1\0") || JCS_NFC({"namespace": namespace, "identity_canonicalization_version": profile, "canonical_identity": canonical_identity}))`

`canonical_identity` is produced only by the exact profile named in both maps. Raw identity is not exposed in the public index. Each leaf has exactly:

- `identity_commitment` (lowercase SHA-256 hex);
- `source_shard_map_version`, `source_shard_id`, `source_sequence`, `source_event_hash`;
- `operation_id_commitment = SHA-256(UTF8("MASTER-BRAIN-REPLAY-OPERATION-ID-V1\0") || JCS_NFC({"namespace": namespace, "operation_id": operation_id}))`;
- `outcome`, exactly `CONSUMED`.

Leaves are sorted lexicographically by the 32 raw commitment bytes; duplicate commitments across any old shard invalidate the index.

### 4.2 Deterministic Merkle tree

- `leaf_hash = SHA-256(0x00 || UTF8("MASTER-BRAIN-REPLAY-IDENTITY-LEAF-V1\0") || JCS_NFC(leaf))`.
- `node_hash = SHA-256(0x01 || UTF8("MASTER-BRAIN-REPLAY-IDENTITY-NODE-V1\0") || left_hash_raw_32 || right_hash_raw_32)`.
- `empty_root = SHA-256(0x02 || UTF8("MASTER-BRAIN-REPLAY-IDENTITY-EMPTY-V1\0"))`.

For `n > 1`, split at the largest power of two strictly less than `n`, recursively hash each side, then hash the pair. Never duplicate the final node or use implementation-defined padding. Inclusion proofs carry index, total count and sibling path; orientation and path length are derived from index/count and must be validated. Reject impossible indices, paths, or encodings.

The index manifest binds namespace, canonicalization profile, source map hash, leaf count, Merkle root and snapshot ID. Empty index means count zero and the exact `empty_root` above.

### 4.3 Completeness proof (not just inclusion)

A Merkle inclusion proof does not prove completeness. The signed snapshot manifest MUST bind:

- snapshot ID, namespace, old map hash and canonicalization profile;
- exactly one contiguous event-range descriptor for every old-map shard, including empty shards;
- each range's first/final sequence, event count, first previous hash, final event hash, Anchor checkpoint hash and range root;
- total event count, total `CONSUMED` count, index leaf count and index root;
- ordered page descriptors: start/end cursor, item count, page digest and next-cursor binding;
- terminal cursor and `complete=true`;
- Witness and Anchor attestations over the same snapshot hash.

The verifier independently enumerates all pages under one immutable snapshot, proves cursor continuity with no gaps/overlaps/cycles, checks contiguous event hash chains and byte-for-byte Anchor archive equality, derives the consuming leaves, and recomputes exact counts/root. Expired snapshots, missing shards/pages, partial reads, duplicate events, count/root mismatch, or absent terminal cursor are UNKNOWN and block activation. A service's `complete=true` claim alone is insufficient.

### 4.4 Exact event-range snapshot core

`event_range_snapshot_core` has exactly `schema_version`, `snapshot_id`, `namespace`, `source_map_hash`, `identity_canonicalization_version`, `shards`, `total_event_count`, `total_consumed_count`, `page_descriptors`, `terminal_cursor`, `complete`, and `created_at_ms`. `schema_version` is 1. `shards` is sorted by the exact old-map shard order and contains one descriptor per old-map shard. Each descriptor has exactly `shard_id`, `first_sequence`, `last_sequence`, `event_count`, `first_previous_event_hash`, `final_event_hash`, `anchor_checkpoint_hash`, and `range_root`.

For a non-empty shard, `first_sequence` is 1, `last_sequence` is the frozen head sequence, `event_count = last_sequence`, and the first/last hashes and Anchor checkpoint are independently checked against the full contiguous range. `range_root` is a domain-separated Merkle root over event hashes in sequence order. For an empty shard, the descriptor uses `first_sequence=0`, `last_sequence=0`, `event_count=0`, all three head/checkpoint hash sentinels equal to 64 zeroes, and the domain-separated empty range root. These zero sentinels are not claimed to be signed per-event checkpoints; the Witness and Anchor snapshot attestations bind the explicit empty-shard statement.

`page_descriptors` is ordered by contiguous `page_index` starting at zero. Each page descriptor has exactly `page_index`, `cursor_before`, `cursor_after`, `item_count`, and `page_hash`. The first `cursor_before` is null; all subsequent `cursor_before` values equal the preceding `cursor_after`; non-empty pages have positive `item_count` and unique non-empty `cursor_after`. Empty snapshots have no pages and `terminal_cursor=null`. Otherwise `terminal_cursor` equals the final page's `cursor_after`. The sum of page item counts equals `total_event_count`.

Compute `event_range_snapshot_hash = SHA-256(UTF8("MASTER-BRAIN-REPLAY-EVENT-RANGE-SNAPSHOT-V1\0") || JCS_NFC(event_range_snapshot_core))`. The signed snapshot envelope is exactly `{snapshot_core, snapshot_hash, witness_signature, anchor_signature}`. Each signature object has exactly `{signer_id,key_id,key_epoch,signature}`. Witness signs the raw 32-byte hash under `MASTER-BRAIN-REPLAY-EVENT-RANGE-SNAPSHOT-WITNESS-SIGNATURE-V1\0`; Anchor signs it under `MASTER-BRAIN-REPLAY-EVENT-RANGE-SNAPSHOT-ANCHOR-SIGNATURE-V1\0`. Keys resolve only from their matching independently verified roles; neither role can substitute for the other.

The identity index core has exactly `schema_version`, `namespace`, `identity_canonicalization_version`, `source_map_hash`, `event_range_snapshot_hash`, `leaf_count`, and `merkle_root`. Compute `identity_index_hash = SHA-256(UTF8("MASTER-BRAIN-REPLAY-IDENTITY-INDEX-MANIFEST-V1\0") || JCS_NFC(identity_index_core))`. The leaf count MUST equal the independently derived `total_consumed_count`.

Each page hash is `SHA-256(UTF8("MASTER-BRAIN-REPLAY-EVENT-RANGE-PAGE-V1\0") || JCS_NFC({"page_index": page_index, "cursor_before": cursor_before, "cursor_after": cursor_after, "events": events}))`; `item_count` equals the event-array length. The per-shard range root uses sequence-ordered leaves `SHA-256(0x00 || UTF8("MASTER-BRAIN-REPLAY-EVENT-RANGE-LEAF-V1\0") || U64BE(sequence) || raw_event_hash)` and internal nodes `SHA-256(0x01 || UTF8("MASTER-BRAIN-REPLAY-EVENT-RANGE-NODE-V1\0") || left_raw_32 || right_raw_32)`, with the same largest-power-of-two split rule and a distinct domain-separated empty root.
The exact empty range root is `SHA-256(0x02 || UTF8("MASTER-BRAIN-REPLAY-EVENT-RANGE-EMPTY-V1\0"))`. Each shard range descriptor hash is `SHA-256(UTF8("MASTER-BRAIN-REPLAY-EVENT-RANGE-DESCRIPTOR-V1\0") || JCS_NFC(shard_range_descriptor))`.

## 5. PREPARED operation disposition index

Every operation durably PREPARED before freeze appears exactly once. Each entry binds operation-ID commitment, request hash, original map hash/version, original shard and one disposition:

- `WITNESS_COMMITTED_ANCHORED` — exact event and Anchor checkpoint references;
- `AUTHORITATIVELY_REJECTED` — exact signed rejection receipt;
- `NOT_COMMITTED_PROVEN` — independent strong lookup plus complete operation-range evidence proving absence;
- `UNKNOWN` — blocks transition; quarantine alone does not resolve it.

The disposition index uses the same tree shape with exact domains: leaf `SHA-256(0x00 || UTF8("MASTER-BRAIN-REPLAY-PREPARED-DISPOSITION-LEAF-V1\0") || JCS_NFC(disposition_leaf))`, node `SHA-256(0x01 || UTF8("MASTER-BRAIN-REPLAY-PREPARED-DISPOSITION-NODE-V1\0") || left_raw_32 || right_raw_32)`, and empty root `SHA-256(0x02 || UTF8("MASTER-BRAIN-REPLAY-PREPARED-DISPOSITION-EMPTY-V1\0"))`. Its manifest binds prepared count, counts per disposition, unknown count, root, snapshot ID and old-map hash. Counts must sum exactly; `unknown_count` must be zero for verification. A caller-supplied list without a complete PREPARED-store snapshot and Witness lookup evidence is insufficient.

The disposition manifest core has exactly `schema_version`, `namespace`, `old_map_hash`, `prepared_snapshot_hash`, `prepared_count`, `witness_committed_anchored_count`, `authoritatively_rejected_count`, `not_committed_proven_count`, `unknown_count`, and `merkle_root`. Compute `prepared_disposition_manifest_hash = SHA-256(UTF8("MASTER-BRAIN-REPLAY-PREPARED-DISPOSITION-MANIFEST-V1\0") || JCS_NFC(disposition_manifest_core))`. The prepared snapshot digest binds a complete immutable enumeration of the consumer PREPARED store and matching strong Witness operation lookups at one freeze boundary. All four disposition counts sum to `prepared_count`; `unknown_count` MUST be zero.
The prepared snapshot core has exactly `schema_version`, `snapshot_id`, `namespace`, `old_map_hash`, `freeze_fence_id`, `prepared_count`, `prepared_entries_hash`, `witness_lookup_snapshot_hash`, `complete`, and `created_at_ms`. Compute `prepared_snapshot_hash = SHA-256(UTF8("MASTER-BRAIN-REPLAY-PREPARED-SNAPSHOT-V1\0") || JCS_NFC(prepared_snapshot_core))`. `complete` MUST be true; the consumer-store and Witness lookup snapshots must refer to the same freeze fence. Prepared entries are sorted by raw operation-ID commitment bytes. Compute `prepared_entries_hash = SHA-256(UTF8("MASTER-BRAIN-REPLAY-PREPARED-ENTRIES-V1\0") || JCS_NFC(sorted_prepared_entries))`; each entry binds the operation-ID commitment, request hash, original map hash/version, original shard and PREPARED timestamp.

## 6. Transition certificate

### 6.1 Exact transition core

`transition_core` has exactly these fields:

| Field | Meaning |
|---|---|
| `schema_version` | Exactly 1. |
| `transition_id` | Immutable globally unique ID. |
| `namespace` | One namespace only. |
| `old_authority_epoch`, `new_authority_epoch` | Positive; new is exactly old + 1. |
| `old_map_version`, `old_map_hash` | Exact old map identity. |
| `new_map_version`, `new_map_hash` | Exact successor map identity; version and full map hash both differ, and the hash is recomputed. |
| `identity_canonicalization_version` | Must match both map manifests. |
| `old_shard_heads` | Complete canonical set of every old-map shard with final sequence, event hash, Anchor checkpoint hash and range snapshot reference. |
| `new_map_genesis_snapshot_hash` | Signed complete genesis snapshot for every shard in the successor map; proves the new map is empty before its first consume. |
| `event_range_snapshot_hash` | Complete old-epoch range snapshot manifest digest. |
| `identity_index_manifest_hash` | Complete namespace-wide identity index manifest digest. |
| `prepared_disposition_manifest_hash` | Complete PREPARED disposition manifest digest. |
| `new_import_manifest_hash` | Destination import proof digest, including count/root equality and uniqueness mode. |
| `freeze_attestation_hash` | Signed old-epoch freeze fence/final-head attestation digest. |
| `policy_approval_hash` | Signed Policy/key-authority approval digest. |
| `evidence_package_hash` | Canonical content-addressed evidence package manifest digest. |
| `created_at_ms` | Positive safe integer; informational only. |

Every old-map shard appears exactly once in `old_shard_heads`, including zero-event shards; no foreign shard is allowed. Proof references are content-addressed and immutable. Retrieval failure is UNKNOWN.
Compute `old_shard_heads_hash = SHA-256(UTF8("MASTER-BRAIN-SHARD-MAP-OLD-HEADS-V1\0") || JCS_NFC(old_shard_heads))`; this is the exact value placed in the freeze attestation.

The evidence-package manifest has exactly `schema_version`, `transition_id`, `artifacts`, and `created_at_ms`. `artifacts` is sorted by `(artifact_type, artifact_id)` and each item has exactly `artifact_type`, `artifact_id`, `content_hash`, and `immutable_locator`; duplicate artifact identities are rejected. Compute `evidence_package_hash = SHA-256(UTF8("MASTER-BRAIN-SHARD-MAP-EVIDENCE-PACKAGE-V1\0") || JCS_NFC(evidence_package_manifest))`. Each content hash is recomputed from the fetched bytes before verification.

The `old_shard_heads` array item has exactly `shard_id`, `final_sequence`, `final_event_hash`, `anchor_checkpoint_hash`, and `range_descriptor_hash`. It is sorted by the old map canonical shard order. The values MUST equal the corresponding event-range snapshot shard descriptor. For an empty shard, final sequence is zero and the final event/checkpoint hash sentinels are 64 zeroes; the range descriptor hash still binds the signed empty-range statement. The transition certificate MUST reject a missing, extra, duplicate, or reordered shard head.

The freeze attestation core has exactly `schema_version`, `namespace`, `transition_id`, `old_authority_epoch`, `old_map_hash`, `frozen_at_ms`, `old_shard_heads_hash`, `prepared_disposition_manifest_hash`, and `unresolved_count`. Compute `freeze_attestation_hash = SHA-256(UTF8("MASTER-BRAIN-SHARD-MAP-FREEZE-ATTESTATION-V1\0") || JCS_NFC(freeze_attestation_core))`. `unresolved_count` MUST be zero. Witness signs the raw 32-byte hash under `MASTER-BRAIN-SHARD-MAP-FREEZE-SIGNATURE-V1\0`; the signature envelope binds signer/key ID/epoch and resolves to the WITNESS role.

The Policy approval core has exactly `schema_version`, `namespace`, `transition_id`, `old_authority_epoch`, `new_authority_epoch`, `old_map_hash`, `new_map_hash`, `identity_canonicalization_version`, `identity_index_manifest_hash`, `prepared_disposition_manifest_hash`, `new_import_manifest_hash`, and `approved_at_ms`. Compute `policy_approval_hash = SHA-256(UTF8("MASTER-BRAIN-SHARD-MAP-POLICY-APPROVAL-V1\0") || JCS_NFC(policy_approval_core))`. Policy signs the raw 32-byte hash under `MASTER-BRAIN-SHARD-MAP-POLICY-APPROVAL-SIGNATURE-V1\0`; the signature envelope binds signer/key ID/epoch and resolves to the POLICY role. Both attestations MUST be independently verified before verifying the transition certificate.

### 6.2 Hash, signatures and independent checkpoints

`transition_hash = SHA-256(UTF8("MASTER-BRAIN-SHARD-MAP-TRANSITION-V1\0") || JCS_NFC(transition_core))`.

The signed envelope is exactly `{ "transition_core": ..., "transition_hash": ..., "policy_signature": {"signer_id": ..., "key_id": ..., "key_epoch": ..., "signature": ...}, "witness_freeze_signature": {"signer_id": ..., "key_id": ..., "key_epoch": ..., "signature": ...} }`. Each signature object has exactly those four fields. Policy and Witness signatures cover the raw 32-byte transition hash under separate domains `MASTER-BRAIN-SHARD-MAP-TRANSITION-POLICY-V1\0` and `MASTER-BRAIN-SHARD-MAP-TRANSITION-WITNESS-V1\0`. Keys resolve only from the independently verified keyset and correct role. Unknown, duplicate, expired, or revoked key epochs are rejected; one role cannot substitute for another.

Anchor archives the exact envelope and evidence-package manifest. Its checkpoint core has exactly `schema_version`, `anchor_id`, `namespace`, `transition_id`, `transition_hash`, `archive_identity`, `retention_policy_id`, `immutable_locator`, and `checkpoint_time_ms`. Compute `anchor_checkpoint_hash = SHA-256(UTF8("MASTER-BRAIN-SHARD-MAP-ANCHOR-CHECKPOINT-V1\0") || JCS_NFC(anchor_checkpoint_core))`; the signature preimage uses `MASTER-BRAIN-SHARD-MAP-ANCHOR-SIGNATURE-V1\0` plus the raw 32-byte checkpoint hash. The signed envelope binds signer ID, key ID and key epoch and is resolved through the independent Anchor role.

A third administrative domain issues a monotonic checkpoint whose exact core fields are `schema_version`, `domain_id`, `namespace`, `transition_id`, `transition_hash`, `anchor_checkpoint_hash`, `sequence`, `previous_checkpoint_hash`, and `checkpoint_time_ms`. Compute `third_domain_checkpoint_hash = SHA-256(UTF8("MASTER-BRAIN-THIRD-DOMAIN-TRANSITION-CHECKPOINT-V1\0") || JCS_NFC(third_domain_checkpoint_core))`; its signature preimage uses `MASTER-BRAIN-THIRD-DOMAIN-TRANSITION-SIGNATURE-V1\0` plus the raw 32-byte checkpoint hash. The signed envelope binds signer/key ID/epoch and resolves only against the separately provisioned third-domain trust root.

The routing activation record has exactly `schema_version`, `namespace`, `authority_epoch`, `shard_map_version`, `shard_map_hash`, `transition_id`, `transition_hash`, `third_domain_checkpoint_hash`, `sequence`, `previous_activation_hash`, and `activated_at_ms`. Compute `activation_hash = SHA-256(UTF8("MASTER-BRAIN-SHARD-MAP-ACTIVATION-V1\0") || JCS_NFC(activation_core))`; its signature preimage uses `MASTER-BRAIN-SHARD-MAP-ACTIVATION-SIGNATURE-V1\0` plus the raw 32-byte activation hash. The signed envelope binds signer ID, key ID and key epoch and resolves against the independent routing-authority role. It monotonically advances the namespace activation sequence. Activation requires the certificate, Anchor checkpoint, third-domain checkpoint and activation record to verify against independent trust roots and be retrievable by content hash.

## 7. Map-cutover locator and sequence semantics

Event v2 defines `sequence` as monotonic within `(namespace, shard_map_version, shard_id)` and forbids reset when only `authority_epoch` or key epochs change (Chat-gpt PR #899, `replay-registry-event-v2-wire-contract.md`, lines 24–28). Anchor event locators also include the immutable map version. D-SM2 therefore fixes the map-transition boundary as follows:

- The successor MUST use a new, never-reused `shard_map_version` and a different full `map_hash`.
- Each shard stream under the new map is a new immutable locator namespace and begins at sequence `1`, with zero `previous_event_hash` and zero `previous_checkpoint_hash`. The transition certificate binds every old-map final head and every new-map genesis head.
- The old map becomes read-only at the signed freeze fence. No event may be appended to an old-map locator after FROZEN; stale old-map writers are rejected even if their old per-shard sequence is otherwise valid.
- `authority_epoch` advances exactly once for the namespace at cutover (`new_authority_epoch = old_authority_epoch + 1`). Changing only authority/key epochs within one unchanged map MUST NOT reset a shard sequence.
- Event-v2 per-event Anchor checkpoints remain governed by their existing v2 wire contract. The D-SM2 transition-level Anchor checkpoint is a separate proof object with a different domain separator; neither can be substituted for the other.

This resolves the D-SM1 open sequence-boundary question without altering Event v1/v2 fields or preimages.

## 8. Destination import and routing proof

Before destination import, the successor map must have a complete genesis snapshot. Its core has exactly `schema_version`, `namespace`, `new_map_hash`, `new_authority_epoch`, `shards`, `complete`, and `created_at_ms`. `shards` contains exactly one item for every shard in the new map, sorted by canonical shard order; each item has exactly `shard_id`, `initial_sequence`, `initial_event_hash`, and `initial_checkpoint_hash`. Every item MUST have `initial_sequence=0` and both hashes equal to 64 zeroes. Compute `new_map_genesis_snapshot_hash = SHA-256(UTF8("MASTER-BRAIN-SHARD-MAP-GENESIS-SNAPSHOT-V1\0") || JCS_NFC(new_map_genesis_snapshot_core))`. `complete` MUST be true. Witness and Anchor sign the raw hash under separate `MASTER-BRAIN-SHARD-MAP-GENESIS-WITNESS-SIGNATURE-V1\0` and `MASTER-BRAIN-SHARD-MAP-GENESIS-ANCHOR-SIGNATURE-V1\0` domains. The transition core binds this snapshot hash. Any pre-existing event/checkpoint under the new map version, missing shard, non-zero initial sequence/hash, or incomplete genesis snapshot rejects activation. The first appended event on a successor shard is sequence 1 and links both previous hashes to zero.

The successor MUST prove one of two uniqueness modes:

1. A separately administered namespace-wide atomic uniqueness authority proves the old index root/count is registered as its baseline; or
2. A complete identity import commits exact old root/count parity and collision rejection before a write fence is lifted.

For every identity commitment, the routing proof recomputes its destination shard from the exact new map manifest and registered routing profile. It binds source commitment, destination shard and new map hash. Every commitment maps to exactly one shard present in the new map; no omission, duplication or sample-only proof is accepted. Destination uniqueness state must be committed before activation.

The destination import core has exactly `schema_version`, `namespace`, `new_map_hash`, `source_identity_index_hash`, `imported_leaf_count`, `imported_merkle_root`, `uniqueness_mode`, `routing_proof_hash`, `destination_index_checkpoint_hash`, and `committed_at_ms`. `uniqueness_mode` is exactly `NAMESPACE_AUTHORITY` or `FULL_IMPORT`. Compute `new_import_manifest_hash = SHA-256(UTF8("MASTER-BRAIN-REPLAY-DESTINATION-IMPORT-V1\0") || JCS_NFC(destination_import_core))`. For `FULL_IMPORT`, imported count/root equal the source index count/root exactly and the destination checkpoint proves the atomic import commit. For `NAMESPACE_AUTHORITY`, the independent uniqueness authority checkpoint binds the source root/count as its baseline. The routing proof hash binds a complete deterministic destination assignment for every leaf.
The routing proof core has exactly `schema_version`, `namespace`, `new_map_hash`, `source_identity_index_hash`, `assignment_count`, and `assignments`. Each assignment has exactly `identity_commitment` and `destination_shard_id`, sorted by raw identity-commitment bytes with duplicates rejected. Compute `routing_proof_hash = SHA-256(UTF8("MASTER-BRAIN-SHARD-MAP-ROUTING-PROOF-V1\0") || JCS_NFC(routing_proof_core))`. D-SM2 proposes this privacy-preserving rule (not an assertion about current runtime): to make the proof independently recomputable without disclosing raw identities, each registered routing profile MUST route on the 32-byte `identity_commitment` as its input; the verifier recomputes the profile function against the full new map manifest for every leaf and compares the exact destination shard. Profiles requiring raw identity as routing input are unsupported by this proof format unless a separately reviewed zero-knowledge proof extension is specified.

## 9. Verifier result and state machine

Return only:

- `VERIFIED_INACTIVE`: all cryptographic/completeness/import/signature checks pass, but third-domain activation is not committed;
- `ACTIVATION_AUTHORIZED`: all checks pass and third-domain checkpoint plus monotonic routing activation record bind the same transition hash;
- `UNKNOWN`: missing, inaccessible, stale, expired, partial, contradictory or unverifiable evidence;
- `REJECTED`: deterministic schema/hash/signature/continuity/uniqueness violation.

Only `ACTIVATION_AUTHORIZED` permits publishing the successor ACTIVE. UNKNOWN is never coerced to success. After FROZEN, failed transition remains frozen/quarantined and may proceed only through separately evidenced forward recovery; it cannot roll back to old ACTIVE.

## 10. Adversarial conformance matrix

1. Change any route-affecting map field while retaining version/hash: recomputed hash differs; reject.
2. Reuse map version with another hash in the same namespace: reject.
3. Omit a zero-event old shard from heads: reject completeness.
4. Duplicate/reorder shard IDs or use unknown profile/missing route input: reject.
5. Alter identity leaf, source event hash, count, tree shape, sibling direction or index: root/proof mismatch.
6. Duplicate one identity commitment across old shards: reject.
7. Omit/repeat/overlap a page, skip sequence, cycle cursor, expire snapshot or falsify terminal cursor: UNKNOWN; no activation.
8. Mismatch index count against independently derived CONSUMED count: reject.
9. Omit/duplicate PREPARED disposition or leave UNKNOWN: no activation.
10. Claim NOT_COMMITTED_PROVEN without complete strong lookup/range evidence: reject.
11. Alter map hash, authority epoch, old head, index root/count or import root after signing: hash/signature failure.
12. Substitute Policy for Witness signature or vice versa: reject role mismatch.
13. Omit Anchor or third-domain checkpoint, or bind another transition hash: no activation.
14. Replay/fork third-domain checkpoint or stale activation record: reject rollback/fork.
15. Route an imported identity to a shard absent from new map or prove only a sample: reject.
16. Cross-namespace map/index/event/certificate substitution: reject before disclosing identity existence.
17. Lose activation acknowledgement: resolve exact transition ID/hash; never create another successor epoch.
18. New map shard genesis starts at sequence 1; old map final sequence remains bound and old-map writes are rejected after freeze.
19. Change only authority/key epoch without changing map: existing shard sequence cannot reset.
20. Restart each authority between freeze, snapshot, certificate, archive, third-domain checkpoint and activation: monotonic state preserved; no implicit activation.
21. Pre-populate a successor-map shard or omit/change one genesis shard head: reject activation.
22. Any UNKNOWN operation or inaccessible source shard after FROZEN: successor remains inactive.

## 11. Interfaces and implementation gates (not implemented)

Provider-neutral read-only verifier interfaces:

- `canonicalizeShardMapV1(rawManifest) -> canonicalBytes | REJECTED`;
- `hashShardMapV1(canonicalBytes) -> mapHash`;
- `verifyEventRangeSnapshotV1(snapshot, oldMap, witnessVerifier, anchorVerifier) -> VERIFIED | UNKNOWN | REJECTED`;
- `verifyIdentityIndexV1(manifest, pages, verifiedEventRanges) -> root/count | UNKNOWN | REJECTED`;
- `verifyPreparedDispositionIndexV1(manifest, entries, preparedSnapshot, witnessLookups) -> root/count | UNKNOWN | REJECTED`;
- `verifyDestinationImportV1(importManifest, identityIndex, newMap) -> VERIFIED | UNKNOWN | REJECTED`;
- `verifyTransitionCertificateV1(envelope, evidencePackage, keyset, previousThirdDomainState) -> state`.

No verifier writes to Witness, Anchor, routing authority or database. Persistence and activation are separate atomic authority operations; callers persist high-water state with compare-and-swap and report activation only after the independent checkpoint and routing activation record are durable.

D-SM2 exit requires: exact map/profile schemas; independent recomputation of both map hashes; complete event/PREPARED snapshots; cross-runtime golden vectors for map hash, identity leaves/tree/count/proofs and certificate hash/signatures; exact destination root/count parity and full routing proof; Anchor/third-domain binding; all adversarial tests in JS and Python; and independent hostile review. D-SM3 implementation is blocked until the routing-profile registry, manifest contract and provider-independent evidence APIs are grounded in repository code.

## 12. Explicit unresolved engineering decisions

The currently inspected contracts do not identify the deployed routing implementation or proof providers. Therefore these remain unresolved rather than assumed:

1. Exact supported routing profiles and parameter schemas (rendezvous, consistent hash, range partitioning, etc.); each needs a versioned validator and executable route function. The proposed identity-commitment routing input must be reviewed against any existing compatibility requirements before D-SM3.
2. Which uniqueness mode is actually implemented: independent namespace-wide authority or complete successor import.
3. Which genuinely separate administrative domain and signing custody boundary issues third-domain checkpoints; another service in the same account/control plane is insufficient.
4. Which immutable snapshot/content-addressed storage API proves full-range enumeration and retention.

Until repository evidence and independent provider qualification settle these, status remains DESIGN CANDIDATE / UNKNOWN. No schema/runtime/cutover work is authorized.

## 13. Source references

- Event-v2 authority-epoch and per-map sequence semantics: Chat-gpt PR #899, `replay-registry-event-v2-wire-contract.md`, lines 24–28.
- [Transition states and evidence requirements](replay-registry-shard-map-epoch-transition-contract.md#L36-L63).
- [Namespace-wide uniqueness and no dual-write](replay-registry-shard-map-epoch-transition-contract.md#L67-L79).
- [Failure and adversarial acceptance requirements](replay-registry-shard-map-epoch-transition-contract.md#L85-L115).
- [Independent authority roles](replay-registry-independent-authorities-phase-d.md#L30-L44), [event and Anchor binding](replay-registry-independent-authorities-phase-d.md#L65-L85), [Witness atomicity](replay-registry-independent-authorities-phase-d.md#L91-L101), [Anchor range completeness](replay-registry-independent-authorities-phase-d.md#L103-L115).
- Existing v2 checkpoint candidates are Chat-gpt PR #904 and Security Engine PR #47; neither implements this transition proof format.
