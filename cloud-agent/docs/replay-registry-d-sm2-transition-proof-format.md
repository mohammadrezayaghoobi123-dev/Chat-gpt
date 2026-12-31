# Replay Registry D-SM2 — Shard-Map Transition Proof Format

**Phase:** D — proof-format design only

**Status:** Proposed normative format; no runtime, schema, authority service, migration, or provider implementation is authorized by this document.

**Parent:** PR #903 D-SM1 reconciliation, exact HEAD `29bf93905ff5f8a0054d2dfe4b59528be49a8638`.
**Contract inputs:** `replay-registry-shard-map-epoch-transition-contract.md`; Phase D architecture; Event v2 wire contract; v2 keyset and Anchor checkpoint verifiers.

## 1. Purpose and invariants

D-SM2 specifies deterministic proof objects for a namespace-wide shard-map transition. It closes the gap identified by D-SM1: Event v2 binds `shard_map_version` and `authority_epoch`, but the current Event v2 and Anchor checkpoint envelopes do not bind the cryptographic hash of the complete shard-map document, the complete identity-index migration, or a third-administrative-domain observation of the transition.

This specification defines four linked objects:

1. **Transition Certificate v1 (TCv1):** signed authorization and evidence manifest for one old-to-new map transition.
2. **Identity Index Snapshot Proof v1 (IISPv1):** completeness proof for every namespace identity commitment and every PREPARED operation at a frozen source snapshot.
3. **Third-Domain Transition Checkpoint v1 (TDTCPv1):** independently signed, append-only observation of the exact TCv1 hash.
4. **Routing Activation Record v1 (RARv1):** monotonic publication of the new map after all prior proofs verify.

The following invariants are mandatory:

- At most one authoritative `CONSUMED` binding exists for a canonical identity within a namespace across all map versions and authority epochs.
- An existing PREPARED operation retains its original operation ID, request hash, map version, authority epoch, and selected shard.
- The old map is frozen before completeness snapshots are taken. No old-epoch authoritative append is accepted after the freeze fence.
- The successor map cannot accept writes before the TCv1, Anchor archive checkpoint, TDTCPv1, and RARv1 all verify.
- Any missing, partial, stale, contradictory, unverifiable, or UNKNOWN evidence blocks activation. Quarantine does not resolve UNKNOWN.
- After FROZEN, recovery is forward-only. There is no rollback to an earlier map or authority epoch and no dual-write interval.

## 2. Canonical encoding and domain separation

All proof cores use the same versioned canonicalization profile as Event v2: UTF-8 JCS after recursively normalizing string values and member names to Unicode NFC (`JCS_NFC`). Reject duplicate member names before object construction, NFC-colliding member names, invalid Unicode, non-I-JSON values, non-finite numbers, unsafe integers, unknown fields, and omitted required fields. Null is not an alternate representation. Arrays retain order.

All hashes are lowercase 64-character SHA-256 hex. Signatures and public keys use canonical unpadded base64url; decoded Ed25519 public keys are exactly 32 bytes and signatures exactly 64 bytes. Signature algorithms are Ed25519 only for this profile. No custom cryptography is permitted.

Hash and signature preimages are:

| Object | Hash preimage |
|---|---|
| Full shard map | `UTF8("MASTER-BRAIN-SHARD-MAP-V1\0") || JCS_NFC(map_document)` |
| Merkle leaf | `0x00 || JCS_NFC(leaf_record)` |
| Merkle node | `0x01 || left_hash_raw_32 || right_hash_raw_32` |
| Canonical identity digest | `UTF8("MASTER-BRAIN-CANONICAL-IDENTITY-V1\0") || JCS_NFC(canonical_identity_core)` |
| Identity commitment | `UTF8("MASTER-BRAIN-REPLAY-IDENTITY-COMMITMENT-V1\0") || JCS_NFC(commitment_core)` |
| Identity index snapshot | `UTF8("MASTER-BRAIN-IDENTITY-INDEX-SNAPSHOT-V1\0") || JCS_NFC(snapshot_core)` |
| Identity index snapshot signature | `UTF8("MASTER-BRAIN-IDENTITY-INDEX-SNAPSHOT-SIGNATURE-V1\0") || raw_32_bytes(snapshot_hash)` |
| Operation disposition snapshot signature | `UTF8("MASTER-BRAIN-OPERATION-DISPOSITION-SNAPSHOT-SIGNATURE-V1\0") || raw_32_bytes(disposition_hash)` |
| Snapshot page | `UTF8("MASTER-BRAIN-TRANSITION-SNAPSHOT-PAGE-V1\0") || JCS_NFC(page_core)` |
| Snapshot page records | `UTF8("MASTER-BRAIN-TRANSITION-SNAPSHOT-PAGE-RECORDS-V1\0") || JCS_NFC(records)` |
| Old shard final-head inventory | `UTF8("MASTER-BRAIN-OLD-SHARD-FINAL-HEADS-V1\0") || JCS_NFC(old_shard_final_heads)` |
| Witness freeze attestation | `UTF8("MASTER-BRAIN-WITNESS-FREEZE-ATTESTATION-V1\0") || JCS_NFC(freeze_core)` |
| Witness freeze signature | `UTF8("MASTER-BRAIN-WITNESS-FREEZE-SIGNATURE-V1\0") || raw_32_bytes(freeze_hash)` |
| Transition package manifest | `UTF8("MASTER-BRAIN-TRANSITION-PACKAGE-MANIFEST-V1\0") || JCS_NFC(manifest_core)` |
| Anchor transition archive checkpoint | `UTF8("MASTER-BRAIN-ANCHOR-TRANSITION-ARCHIVE-V1\0") || JCS_NFC(archive_core)` |
| Anchor transition archive signature | `UTF8("MASTER-BRAIN-ANCHOR-TRANSITION-ARCHIVE-SIGNATURE-V1\0") || raw_32_bytes(archive_hash)` |
| Operation disposition index | `UTF8("MASTER-BRAIN-OPERATION-DISPOSITION-INDEX-V1\0") || JCS_NFC(disposition_core)` |
| Destination import snapshot | `UTF8("MASTER-BRAIN-DESTINATION-IMPORT-SNAPSHOT-V1\0") || JCS_NFC(import_core)` |
| Destination import signature | `UTF8("MASTER-BRAIN-DESTINATION-IMPORT-SNAPSHOT-SIGNATURE-V1\0") || raw_32_bytes(import_hash)` |
| Transition certificate | `UTF8("MASTER-BRAIN-SHARD-MAP-TRANSITION-V1\0") || JCS_NFC(transition_core)` |
| TCv1 policy signature | `UTF8("MASTER-BRAIN-SHARD-MAP-TRANSITION-SIGNATURE-V1\0") || raw_32_bytes(transition_hash)` |
| Transition authority keyset | `UTF8("MASTER-BRAIN-TRANSITION-AUTHORITY-KEYSET-V1\0") || JCS_NFC(keyset_core)` |
| Transition authority keyset signature | `UTF8("MASTER-BRAIN-TRANSITION-AUTHORITY-KEYSET-SIGNATURE-V1\0") || raw_32_bytes(keyset_hash)` |
| Third-domain checkpoint | `UTF8("MASTER-BRAIN-THIRD-DOMAIN-CHECKPOINT-V1\0") || JCS_NFC(checkpoint_core)` |
| Third-domain signature | `UTF8("MASTER-BRAIN-THIRD-DOMAIN-SIGNATURE-V1\0") || raw_32_bytes(checkpoint_hash)` |
| Routing activation | `UTF8("MASTER-BRAIN-ROUTING-ACTIVATION-V1\0") || JCS_NFC(activation_core)` |
| Routing signature | `UTF8("MASTER-BRAIN-ROUTING-SIGNATURE-V1\0") || raw_32_bytes(activation_hash)` |

The v1 suffixes above are scoped to these proof object families. They do not alter or redefine Event v1 or Event v2 preimages.

## 3. Full shard-map document and map hash

A shard-map hash MUST cover the complete immutable map document, not merely its display version, shard count, routing algorithm name, or a mutable URI.

The canonical `map_document` MUST include:

- `schema_version` and a globally unique `map_schema_id`;
- namespace;
- immutable `shard_map_version`;
- identity canonicalization profile identifier;
- routing algorithm identifier and algorithm version; the routing function input is the raw 32-byte `canonical_identity_digest`, never transport JSON or a provider-specific identity serialization;
- the complete ordered shard set;
- every range, partition boundary, salt, seed, lookup table, routing parameter, exception, and rule that can affect identity-to-shard selection;
- the map issuer and immutable issue time;
- any referenced data that affects routing, embedded inline or represented by a content hash whose bytes are independently retrievable and verified.

The shard array is sorted by canonical ASCII `shard_id`; duplicate shard IDs are invalid. Map schema validation MUST reject unknown or omitted routing-affecting fields. External mutable references are prohibited. If a referenced object is used, its content hash and immutable retrieval locator are part of the map document and the referenced bytes are verified before map acceptance.

`shard_map_hash = SHA-256(UTF8("MASTER-BRAIN-SHARD-MAP-V1\0") || JCS_NFC(map_document))`.

The certificate carries both the old and new complete map hashes and their schema IDs. A version label is not a substitute for a hash. Reusing a map version with different bytes is a fork and MUST fail closed.

## 4. Merkle tree and completeness proof profile

IISPv1 uses a deterministic binary Merkle tree with the leaf and node domains defined in Section 2. The tree is built over the complete, canonical, strictly sorted record sequence. The tree size is explicit and is part of every proof. For a non-power-of-two tree, the split point is the largest power of two strictly smaller than the current subtree size; this fixes the tree shape independently of implementation.

Each proof record includes:

- zero-based `leaf_index`;
- `tree_size`;
- canonical `leaf_record`;
- ordered `inclusion_path` of lowercase SHA-256 hashes;
- the referenced snapshot ID and root hash.

Verification MUST prove that the record is at the claimed index in the exact tree size. A proof with a different tree size, duplicated index, missing index, overlapping page, gap, wrong ordering, wrong root, or wrong namespace is invalid.

A complete export is a sequence of pages bound to one immutable source snapshot. Each page envelope has exactly `page_core`, `page_hash`, and `records`. `page_core` has exactly `snapshot_id`, `page_index`, `page_count`, `first_leaf_index`, `last_leaf_index`, `record_count`, `previous_page_hash`, `first_leaf_hash`, `last_leaf_hash`, and `records_hash`; `records_hash` is the SHA-256 digest of the ordered records array under the snapshot-page-records domain. `page_hash` uses the snapshot-page domain in Section 2. Each page contains all records with their inclusion proofs. Pages MUST cover exactly the half-open interval `[0, leaf_count)`, in order, with no gaps or overlaps. Page zero uses the all-zero previous-page hash. The terminal page hash is bound into the snapshot core. An expired snapshot, partial final page, missing page, repeated page, or changed page hash is UNKNOWN and cannot qualify as complete.

An empty index has `leaf_count = 0`, `page_count = 0`, `terminal_page_hash` equal to 64 zeroes, and the RFC 6962 empty-tree root `SHA-256(empty_bytes)`. A non-empty index MUST have at least one page and a nonzero terminal page hash.

This profile deliberately uses per-record inclusion proofs and contiguous index coverage as the first correctness implementation. A compact Merkle range-proof optimization is a later protocol version and MUST NOT weaken the v1 completeness semantics.

## 5. Identity Index Snapshot Proof v1 (IISPv1)

The identity index is namespace-wide and independent of shard-map version. It includes every identity with a prior authoritative `CONSUMED` decision, including identities whose original event is stored in any old shard. The snapshot contains no plaintext replay identity where a deterministic commitment is sufficient.

### 5.1 Identity commitment leaf

`commitment_core` has exactly:

- `schema_version = 1`;
- `namespace`;
- `identity_canonicalization_profile`;
- `canonical_identity_digest`;
- `original_operation_id_hash`;
- `original_request_hash`;
- `original_event_hash`;
- `original_event_keyset_checkpoint_hash`;
- `original_anchor_checkpoint_hash`;
- `original_anchor_keyset_checkpoint_hash`;
- `original_map_version`;
- `original_map_hash`;
- `original_authority_epoch`;
- `original_shard_id`;
- `original_sequence`;
- `outcome = "CONSUMED"`.

`identity_canonicalization_profile` is exactly `event-v2-identity-jcs-nfc-v1`; no alternate profile or implicit upgrade is accepted. `canonical_identity_digest` is computed as `SHA-256(UTF8("MASTER-BRAIN-CANONICAL-IDENTITY-V1\0") || JCS_NFC(canonical_identity_core))`, where `canonical_identity_core` has exactly `schema_version = 1`, `namespace`, `identity_canonicalization_profile`, and the exact Event v2 identity object (`issuer`, `workflow_identity`, `repository_id`, `run_id`, `run_attempt`) as pinned by the PR #904 golden vector. The Event v2 identity field types and bounds apply unchanged. The commitment hash is `SHA-256(UTF8("MASTER-BRAIN-REPLAY-IDENTITY-COMMITMENT-V1\0") || JCS_NFC(commitment_core))`; the commitment record core is the Merkle leaf record. The map routing function is a deterministic, side-effect-free function of the raw 32-byte canonical identity digest and the complete map document. This allows an independent verifier to recompute destination shard selection without disclosing plaintext identity values. Two records with the same namespace and canonical identity digest are duplicates and invalidate the snapshot. The leaf sequence is sorted by (namespace, canonical_identity_digest) byte order.

### 5.2 Snapshot core

The signed `snapshot_core` has exactly:

- `schema_version = 1`;
- `snapshot_id`;
- `namespace`;
- `source_map_version` and `source_map_hash`;
- `source_authority_epoch`;
- `identity_canonicalization_profile`;
- `leaf_count`;
- `identity_index_root`;
- `page_count`;
- `terminal_page_hash`;
- `source_snapshot_sequence`;
- `source_authority_checkpoint_hash`;
- `freeze_fence_id` and `freeze_fence_sequence`;
- `snapshot_time_ms`;
- `source_authority_id`;
- `source_authority_role = WITNESS`;
- `source_keyset_checkpoint_hash`;
- `source_signer_key_id` and `source_signer_key_epoch`.

`source_snapshot_sequence` MUST equal `freeze_fence_sequence`; the identity-index snapshot is a complete view at the exact old-epoch freeze fence, not a pre-freeze approximation.

The snapshot envelope has exactly `snapshot_core`, `snapshot_hash`, and `source_signature`. `snapshot_hash` is computed with the identity-index snapshot domain in Section 2. The source authority signs that hash using the identity-index snapshot signature domain and a key authorized for the source namespace and epoch. The signature is verified against the exact `source_keyset_checkpoint_hash` and independently checkpointed Event v2 keyset; the selected source key must have role WITNESS and its authority ID must equal `source_authority_id`. The snapshot is immutable: a repeated snapshot ID with a different hash is a fork. Each page envelope contains its exact `page_core`, `page_hash`, and ordered record proofs; the page hash uses the snapshot-page domain in Section 2, and page zero uses the all-zero previous-page hash.

### 5.3 Destination import and set-equality proof

The destination import proof MUST prove a one-to-one preservation of every source identity commitment. It contains the destination namespace, new map version/hash, destination authority epoch, destination leaf count/root, source snapshot hash, imported record count, and a mapping Merkle root.

Each mapping leaf binds exactly:

- `schema_version = 1`, namespace, and transition ID;
- old map hash, new map hash, and new authority epoch;
- source identity commitment hash;
- canonical identity digest (32-byte digest in lowercase hex), as included in the source commitment record;
- original event hash and original immutable locator;
- destination shard ID selected by the new full map;
- destination index leaf hash;
- destination map hash.

For every source commitment, exactly one mapping leaf and exactly one destination commitment MUST exist. The verifier checks equal counts, exact source commitment set equality, unique destination commitment membership, recomputed destination routing from each canonical identity digest under the complete new map document, and the destination root. Extra destination commitments are permitted only if they are independently evidenced new identities created after activation; they MUST NOT appear in the pre-activation import snapshot. No source commitment may be omitted, duplicated, or assigned to two destination shards.

The destination import snapshot core has exactly `schema_version`, `namespace`, `transition_id`, `source_snapshot_hash`, `new_map_version`, `new_map_hash`, `new_authority_epoch`, `destination_leaf_count`, `destination_index_root`, `imported_record_count`, `mapping_leaf_count`, `mapping_root`, `page_count`, `terminal_page_hash`, `destination_snapshot_sequence`, `destination_authority_checkpoint_hash`, `snapshot_time_ms`, `destination_authority_id`, `destination_authority_role = WITNESS`, `destination_keyset_checkpoint_hash`, `destination_signer_key_id`, and `destination_signer_key_epoch`. Its envelope has exactly `import_core`, `import_hash`, and `destination_signature`; the hash uses the destination import snapshot domain and the signature uses the destination import signature domain in Section 2 and is verified against the exact `destination_keyset_checkpoint_hash` in the Event v2 keyset; the selected destination key must have role WITNESS and its authority ID must equal `destination_authority_id`. The destination import snapshot is frozen before activation. A subsequent write is admitted only after RARv1 makes the successor map ACTIVE.

## 6. PREPARED operation disposition proof

The transition MUST account for every operation that had a durable PREPARED record at the old epoch's freeze fence, not only operations already present in the Witness event log.

A disposition leaf has one of two exact variants. Both variants bind `schema_version = 1`, namespace, transition ID, operation ID hash, request hash, original map version/hash, original authority epoch, original shard ID, PREPARED record hash, freeze-fence ID, and freeze-fence sequence.

- Event-backed terminal variant: `terminal_disposition` is exactly one of `CONSUMED`, `REPLAY`, or `IDENTITY_CONFLICT`; it additionally binds the same `event_outcome`, event hash, exact event keyset checkpoint hash, exact Anchor checkpoint hash, exact Anchor keyset checkpoint hash, and immutable Witness/Anchor locator. Rejection-only fields are absent.
- Rejection terminal variant: `terminal_disposition = REJECTED`; it additionally binds the exact signed rejection-evidence hash, authority checkpoint hash, and rejection keyset checkpoint hash. Event-backed fields are absent.

No null placeholders, extra fields, missing fields, or ambiguous combinations are permitted. Disposition leaves are sorted by operation ID hash byte order.

Allowed terminal dispositions are `CONSUMED`, `REPLAY`, `IDENTITY_CONFLICT`, and `REJECTED` only when authoritative evidence is complete and independently verified. `REPLAY` and `IDENTITY_CONFLICT` are non-consuming audit outcomes and MUST NOT be imported into the namespace identity index; only `CONSUMED` contributes an identity commitment. `UNKNOWN`, `PENDING`, `QUARANTINED`, `MISSING`, or an operator assertion is not a terminal disposition and MUST block certification.

The disposition snapshot core has exactly `schema_version`, `namespace`, `transition_id`, `old_map_hash`, `old_authority_epoch`, `freeze_fence_id`, `freeze_fence_sequence`, `prepared_count`, `resolved_count`, `unresolved_count`, `disposition_root`, `page_count`, `terminal_page_hash`, `source_snapshot_id`, `source_authority_id`, `source_authority_role = WITNESS`, `source_authority_checkpoint_hash`, `source_keyset_checkpoint_hash`, `source_signer_key_id`, `source_signer_key_epoch`, and `snapshot_time_ms`. Its envelope has exactly `disposition_core`, `disposition_hash`, and `source_signature`; the hash uses the operation-disposition index domain in Section 2 and the signature uses the operation disposition snapshot signature domain. Certification requires `resolved_count = prepared_count` and `unresolved_count = 0`. The PREPARED inventory is independently reconciled against the consumer intent store and Witness operation lookup. A source that cannot prove inventory completeness is UNKNOWN.

## 7. Transition Certificate v1 (TCv1)

The TCv1 envelope has exactly three members:

- `transition_core`;
- `transition_hash`;
- `policy_signature`.

The `transition_core` has exactly:

- `schema_version = 1`;
- `protocol_version = "master-brain-shard-map-transition-v1"`;
- `namespace` and `transition_id`;
- `identity_canonicalization_profile`;
- `old_map_version`, `old_map_schema_id`, `old_map_hash`;
- `new_map_version`, `new_map_schema_id`, `new_map_hash`; new map version and hash MUST both differ from the old map, and a map version is never reused within a namespace;
- `old_authority_epoch` and `new_authority_epoch`, where new is exactly `old_authority_epoch + 1` and must equal the successor epoch authorized by the policy checkpoint;
- `old_shard_final_heads`, sorted by shard ID, each binding shard ID, final sequence, final event hash, final-event keyset checkpoint hash, final Anchor checkpoint hash, final-Anchor keyset checkpoint hash, and exact range snapshot hash;
- `identity_index_snapshot_hash`, `identity_index_root`, `identity_index_leaf_count`;
- `destination_import_snapshot_hash`, `destination_import_root`, `destination_import_leaf_count`;
- `mapping_root` and `mapping_leaf_count`;
- `operation_disposition_snapshot_hash`, `operation_disposition_root`, `prepared_count`, `resolved_count`, `unresolved_count`;
- `witness_freeze_attestation_hash`;
- `policy_authority_id`;
- `policy_keyset_checkpoint_hash`;
- `previous_routing_checkpoint_hash`;
- `activation_not_before_ms`;
- `policy_signer_key_id` and `policy_signer_key_epoch`;
- `issued_at_ms`.

Every shard in the old map MUST appear exactly once in `old_shard_final_heads`. Empty shards use sequence `0`, the all-zero final event hash, all-zero event/Anchor keyset checkpoint hashes, an explicit empty-range snapshot, and the all-zero per-event Anchor checkpoint hash; non-empty shards require exact event and Anchor keyset checkpoint hashes, a verifiable Anchor checkpoint, and a complete range snapshot. Duplicate, missing, or unknown shard IDs invalidate TCv1.

The old and new map documents, all snapshot cores, page manifests, and proof records are content-addressed by their hashes. TCv1 binds the immutable roots and counts; the full proof packages remain retrievable from Anchor by transition ID and exact hash. An unavailable package or a mismatch between package and certificate is UNKNOWN.

The policy authority verifies every source proof and signs the transition hash. This signature is the transition approval; no separate unbound approval boolean is accepted. The certificate is not valid merely because a Witness or Anchor signed an individual artifact. The Anchor archive checkpoint and third-domain checkpoint are produced only after TCv1 is signed; their hashes are deliberately excluded from `transition_core` and are bound by TDTCPv1 and RARv1. The `previous_routing_checkpoint_hash` in TCv1 MUST equal the last independently verified routing checkpoint for the namespace (all-zero only before the first activation); RARv1 MUST bind the same hash. The policy signer key is resolved from the exact `policy_keyset_checkpoint_hash` in the monotonic Event v2 keyset, must have role POLICY, and its authority ID must equal `policy_authority_id`; it must be authorized for transition approval in the namespace.

## 8. Witness freeze, Anchor archive, and third administrative domain

### 8.1 Witness freeze attestation

The freeze attestation envelope has exactly `freeze_core`, `freeze_hash`, and `witness_signature`. Its core has exactly `schema_version`, `namespace`, `transition_id`, `old_map_version`, `old_map_hash`, `old_authority_epoch`, `freeze_fence_id`, `freeze_fence_sequence`, `old_shard_final_heads_hash`, `prepared_inventory_snapshot_hash`, `witness_keyset_checkpoint_hash`, `frozen_at_ms`, `witness_authority_id`, `witness_signer_key_id`, and `witness_signer_key_epoch`. The Witness signs the hash with the dedicated freeze-signature domain in Section 2. The attestation is valid only when the exact `witness_keyset_checkpoint_hash` resolves a WITNESS-role key whose authority ID equals `witness_authority_id` and every old shard is fenced against further authoritative append, the final heads match the signed head inventory, and the PREPARED inventory snapshot is taken at the exact freeze-fence sequence. A freeze attestation cannot be backdated or reused for another transition.

### 8.2 Anchor transition archive

Before the third-domain checkpoint, Anchor archives the complete TCv1 envelope and all referenced proof packages under an immutable transition locator:

`(namespace, transition_id, transition_hash)`.

Anchor verifies the TCv1 policy signature, all package hashes, source/destination snapshot signatures, all Merkle inclusion proofs, exact page coverage, old shard range/head checkpoints, operation dispositions, and destination set-equality proof. Every historical Event v2 signature and every per-event Anchor checkpoint in a range package MUST carry the exact keyset checkpoint hash used at signing time; the verifier checks that historical keyset checkpoint against its monotonic authority chain and never substitutes the latest keyset for an absent historical checkpoint. The package manifest core has exactly `schema_version`, `namespace`, `transition_id`, `transition_hash`, and `artifacts`; each artifact entry has exactly `artifact_type`, `sha256`, `byte_length`, and `immutable_locator`, sorted by `(artifact_type, sha256)`. The manifest hash uses the transition package manifest domain in Section 2. Artifact entries MUST be unique by `(artifact_type, sha256)` and by immutable locator. Every referenced artifact MUST appear exactly once, and every artifact MUST be retrievable by its immutable locator and match its declared byte length and hash. Anchor returns a dedicated transition archive checkpoint. Its envelope has exactly `archive_core`, `archive_hash`, and `anchor_signature`; the core has exactly `schema_version`, `namespace`, `transition_id`, `transition_hash`, `archive_identity`, `retention_policy_id`, `package_manifest_hash`, `package_count`, `checkpoint_time_ms`, `anchor_authority_id`, `anchor_key_id`, `anchor_key_epoch`, `anchor_keyset_checkpoint_hash`, and `previous_archive_checkpoint_hash`. Hash and signature use the dedicated Anchor transition archive domains in Section 2. The exact `anchor_keyset_checkpoint_hash` must resolve an ANCHOR-role key whose authority ID equals `anchor_authority_id`. The archive checkpoint chain is scoped to `(namespace, archive_identity)`. A normal per-event Anchor checkpoint is not a substitute for this transition archive checkpoint.

### 8.3 Third-Domain Transition Checkpoint v1

The routing authority MUST be separately administered from Policy, Witness, Anchor, and the consumer; it may verify and publish routing activation but cannot rewrite any proof source. The third domain MUST be independently administered from Policy, Witness, Anchor, the consumer, and the routing authority. Independence requires distinct administrative credentials and approval paths; a separate bucket, namespace, database, or project under the same administrator is not independent evidence.

The TDTCPv1 envelope has exactly `checkpoint_core`, `checkpoint_hash`, and `signature`. Its core has exactly:

- `schema_version = 1`;
- `domain_id`;
- `namespace`;
- `transition_id`;
- `transition_hash`;
- `anchor_transition_archive_checkpoint_hash`;
- `checkpoint_epoch`;
- `previous_checkpoint_hash`;
- `issued_at_ms`;
- `retention_policy_id`;
- `third_domain_keyset_checkpoint_hash`;
- `checkpoint_signer_key_id` and `checkpoint_signer_key_epoch`.

The third-domain checkpoint hash and signature use the dedicated domains in Section 2. Its monotonic chain is scoped to `(domain_id, namespace)`. Genesis uses the all-zero previous checkpoint hash and checkpoint epoch 1. Subsequent checkpoints require exact epoch increment, exact previous checkpoint hash, monotonic issue time, and idempotent exact retries. Same-epoch different-hash forks, rollback, stale key epochs, and repeated transition IDs with different transition hashes fail closed.

The third domain stores the full TCv1 hash and Anchor archive checkpoint hash, not a mutable pointer alone. It returns an independently verifiable signed checkpoint and immutable retrieval locator. The third-domain checkpoint is deliberately outside TCv1 to avoid a circular hash dependency.

### 8.4 Separate transition-authority keyset checkpoints

The Event v2 keyset checkpoint defined by PR #904 permits exactly POLICY, WITNESS, and ANCHOR roles. It MUST NOT be stretched to represent the third domain or routing authority. Those two roles have separate trust roots and administrative boundaries.

A Transition Authority Keyset Checkpoint v1 envelope has exactly `keyset_core`, `keyset_hash`, and `signature`. Its core has exactly `schema_version = 1`, `authority_id`, `authority_role` (exactly `THIRD_DOMAIN` or `ROUTING`), `bootstrap_key_id`, `keyset_epoch`, `previous_checkpoint_hash`, `issued_at_ms`, and `keys`. Each key record has exactly `signer_id`, `key_id`, `algorithm = Ed25519`, `public_key`, `key_epoch`, `activated_at_ms`, and `revoked_at_ms`. Keys are strictly sorted by `(signer_id, key_id)` byte order; duplicate signer/key/epoch tuples, duplicate public-key material across identities, reuse of the bootstrap root key, malformed public keys, invalid activation intervals, unknown roles, and unknown fields are rejected. A key is valid at signing time only when `activated_at_ms <= signed_at_ms` and (`revoked_at_ms = 0` or `signed_at_ms < revoked_at_ms`); zero is the only not-revoked sentinel. `key_epoch` increases monotonically for each `(signer_id, key_id)` across keyset checkpoints.

The keyset hash and signature use the Transition Authority Keyset domains in Section 2. Genesis requires `keyset_epoch = 1` and the all-zero previous hash. Later checkpoints require exact epoch increment, exact previous hash, monotonic issue time, and idempotent exact retries. Same-epoch different-hash forks and rollback fail closed. The bootstrap public key for each authority is provisioned out-of-band and is unique to that authority; `bootstrap_key_id` MUST resolve to that exact pinned root key, and the keyset signature MUST verify directly against it. The THIRD_DOMAIN bootstrap root MUST NOT equal or be administered by the POLICY, WITNESS, ANCHOR, or ROUTING root; the ROUTING root MUST NOT equal or be administered by the THIRD_DOMAIN root or Policy/Witness/Anchor roots.

TDTCPv1 verification resolves its signer only from the independently checkpointed THIRD_DOMAIN keyset whose `authority_id` equals `domain_id`; its `third_domain_keyset_checkpoint_hash` must match the exact verified keyset. RARv1 verification resolves its signer only from the independently checkpointed ROUTING keyset; its `routing_keyset_checkpoint_hash` must match. Neither verifier may accept a caller-supplied public key or a key from the Event v2 POLICY/WITNESS/ANCHOR keyset as a fallback.

### 8.5 Transition-authority verifier state and safety boundary

The verifier requires a non-empty keys array. authority_id, bootstrap_key_id, signer_id, and key_id are non-empty NFC-valid strings bounded to 128 UTF-8 bytes; numeric epoch and timestamp fields are non-negative or positive safe integers as appropriate. These bounds are part of this implementation profile and are enforced before cryptographic work.

The Transition Authority Keyset v1 verifier maintains an implementation state separate from the signed wire envelope. The key_epoch_high_water field is the complete observed key-version history, ordered by UTF-8 byte order of NFC-normalized (signer_id, key_id), then increasing key_epoch. Each history record retains the complete key record. Historical versions MUST NOT be discarded. The state also contains bootstrap_key_id and bootstrap_root_digest. The digest is SHA-256 over the domain MASTER-BRAIN-TRANSITION-AUTHORITY-BOOTSTRAP-ROOT-V1, a NUL byte, and canonical NFC JSON of the exact tuple (authority_id, authority_role, bootstrap_key_id, public_key). Every successor and exact retry MUST match both the pinned bootstrap key ID and root digest.

The implementation state MUST contain a contiguous per-identity key_epoch history beginning at epoch 1. A public-key byte string MUST identify exactly one signer/key identity across the complete history; it MUST NOT be aliased under another identity, reused for a later epoch, or equal the bootstrap root key. Persisted high-water state is validated against these invariants before it can authorize a transition.

A keyset is a complete authority snapshot. A previously active (signer_id, key_id) MUST NOT disappear from the next snapshot unless its record has an explicit non-zero revoked_at_ms. A revocation may advance from zero to one non-zero timestamp exactly once and MUST NOT be reversed. Reusing a key epoch requires identical public key and activation time. Advancing the key epoch for the same pair requires the prior version to be revoked, a fresh public key, and an activation time no earlier than the prior revocation. These rules prevent silent key removal, same-epoch key substitution, and historical key-material reuse.

The verifier is a pure cryptographic/state-transition function. Its previousState input is not self-authenticating and the function alone does NOT provide persistence, atomicity, anti-rollback, or administrative independence. A runtime MUST load the previous state from its authoritative store and commit the returned state using an atomic compare-and-swap against the exact prior (authority_id, authority_role, bootstrap_key_id, bootstrap_root_digest, keyset_epoch, keyset_hash). A stale or missing authoritative state MUST fail closed. Any bootstrap-root public-key or key-ID change MUST fail closed; root rotation requires a separately specified, explicitly authorized transition protocol and is not supported by v1. The idempotent path MUST prove that reconstructed key history exactly matches the stored history.

The trust-root validator can detect duplicate authority IDs, bootstrap key IDs, and public keys, and requires exactly one THIRD_DOMAIN and one ROUTING root. It cannot prove that the root operators, credentials, approval paths, or recovery administrators are independent. That evidence remains an operational governance requirement and MUST NOT be inferred from distinct key bytes.

## 9. Routing Activation Record v1 (RARv1)

Only after TCv1 is archived and TDTCPv1 is independently checkpointed may the routing authority issue RARv1.

The RARv1 envelope has exactly `activation_core`, `activation_hash`, and `routing_signature`. Its core has exactly:

- `schema_version = 1`;
- `namespace`;
- `routing_authority_id`;
- `transition_id` and `transition_hash`;
- `old_map_version` and `old_map_hash`;
- `new_map_version` and `new_map_hash`;
- `new_authority_epoch`;
- `anchor_transition_archive_checkpoint_hash`;
- `third_domain_checkpoint_hash`;
- `previous_routing_checkpoint_hash`;
- `activation_not_before_ms`;
- `issued_at_ms`;
- `routing_keyset_checkpoint_hash`;
- `routing_signer_key_id` and `routing_signer_key_epoch`.

The routing authority ID in the verified ROUTING keyset must match the namespace routing-authority assignment. The routing authority verifies the full evidence package and all signatures independently; the `previous_routing_checkpoint_hash` MUST equal the last independently verified activation checkpoint for the namespace; the first routing checkpoint uses the all-zero previous hash, and subsequent activation records form one monotonic chain per namespace; it does not trust a consumer-provided boolean or database status. The activation record is monotonic and signed. Consumers accept only the highest independently verified ACTIVE record for new PREPARED intents. Existing PREPARED intents continue to use their immutable old epoch and operation ID for recovery. A lost activation acknowledgement is recovered by exact transition ID and activation hash lookup; a second activation record MUST NOT be created as a retry.

The routing activation record is the only event that changes the new map from VERIFIED to ACTIVE. Deployment, DNS change, config edit, or mutable directory row is not an activation record.

## 10. Verification order and fail-closed outcomes

A verifier processes a transition in this order:

1. Validate exact field sets, schema versions, canonical encoding, and all hash/signature encodings.
2. Verify old and new full map documents and recompute both map hashes.
3. Verify the exact Event v2 keyset checkpoints and require POLICY for TCv1, WITNESS for freeze/snapshot/disposition/import, and ANCHOR for archive; verify separate THIRD_DOMAIN and ROUTING keyset checkpoints and every signature against its bound keyset hash and authority ID.
4. Verify exact page coverage, Merkle tree sizes, record ordering, inclusion proofs, counts, and snapshot roots.
5. Verify every old event range and final shard head against Anchor snapshots and freeze attestations.
6. Verify every PREPARED operation has a terminal CONSUMED, REPLAY, IDENTITY_CONFLICT, or REJECTED disposition; require zero UNKNOWN/PENDING/QUARANTINED.
7. Verify the source-to-destination identity set equality, destination routing under the full new map, destination root, and uniqueness constraints.
8. Verify TCv1 policy signature and monotonic keyset epoch.
9. Verify Anchor transition archive checkpoint and complete package retention.
10. Verify TDTCPv1 signature, independent domain identity, exact transition/archive hashes, checkpoint continuity, and retention.
11. Verify RARv1 signature, previous routing checkpoint, exact map and epoch binding, and not-before time.
12. Persist the new monotonic routing high-water state atomically before any new PREPARED intent can use the new map.

Any failure returns a typed non-success result: `INVALID`, `STALE`, `FORK`, `INCOMPLETE`, or `UNKNOWN`. The verifier MUST NOT collapse these states into a generic success, auto-repair a missing proof, retry with a new transition ID, or fall back to an old map after freeze.

## 11. Atomicity, idempotency, and recovery

- A transition ID is unique within the namespace.
- Every mutating stage uses an idempotency key bound to the exact immutable object hash.
- Same ID + same hash returns the original artifact; same ID + different hash is a conflict and quarantines the transition.
- A stage acknowledgement timeout is resolved by strong lookup of the exact ID/hash. It never causes a second certificate, archive, checkpoint, or activation record.
- The freeze fence is monotonic. After FROZEN, the old epoch cannot resume authoritative writes even if later stages fail.
- No new epoch writes occur until RARv1 has been durably accepted and independently observed.
- Recovery after FROZEN is forward-only. If the candidate map is unusable, a separately certified successor transition is required; the old epoch is not reactivated.
- All high-water state updates are atomic compare-and-swap operations against the previous verified checkpoint hash and epoch.

## 12. D-SM2 acceptance matrix

Before D-SM2 can be marked VERIFIED, deterministic tests MUST cover:

1. Any routing-affecting map byte change changes the map hash; display-version-only changes cannot hide content forks.
2. Old/new map namespace mismatch, schema mismatch, missing shard, duplicate shard, altered range/seed/salt, or mutable external reference is rejected.
3. Merkle proof rejects wrong leaf, wrong index, wrong tree size, wrong root, duplicate index, missing index, and reordered records.
4. Snapshot page coverage rejects a gap, overlap, duplicate page, missing terminal page, stale snapshot, and changed terminal page hash.
5. Duplicate canonical identity commitments within one namespace invalidate the source snapshot.
6. Cross-namespace identity proof reuse is rejected even when record hashes match.
7. Destination import count/root mismatch, missing source identity, extra pre-activation identity, duplicate destination mapping, or wrong destination shard blocks activation.
8. Any PREPARED operation with UNKNOWN, PENDING, QUARANTINED, or missing disposition blocks certification; REPLAY and IDENTITY_CONFLICT are terminal non-consuming dispositions only.
9. A terminal disposition with wrong Event v2 outcome, operation ID hash, request hash, event hash, locator, or source checkpoint is rejected; REPLAY/IDENTITY_CONFLICT never seed the identity index.
10. Witness freeze attestation that predates the final append or does not bind the final shard heads is rejected.
11. Missing or partial Anchor event range, changed archived envelope, missing historical keyset checkpoint, or mismatched final head is UNKNOWN.
12. Policy signature with wrong namespace, map hash, epoch, key ID, key epoch, or revoked key is rejected.
13. Third-domain checkpoint from the same administrative domain, reused bootstrap root, stale checkpoint epoch, wrong previous hash, same-epoch fork, or wrong transition hash is rejected.
14. Routing activation with missing third-domain checkpoint, reused third-domain bootstrap root, stale prior routing checkpoint, wrong routing authority ID/keyset, premature not-before time, or wrong map hash is rejected.
15. Lost acknowledgements at every stage recover the exact same object by ID/hash without creating duplicates.
16. Process restart after freeze, after TCv1, after Anchor archive, after third-domain checkpoint, and after RARv1 preserves monotonic state.
17. Two concurrent transitions for the same namespace cannot both activate.
18. A new-epoch write attempted before verified RARv1 is rejected; an old-epoch write after FROZEN is rejected.
19. A cross-tenant proof package cannot be used to seed another namespace's identity index.
20. No test can convert UNKNOWN or QUARANTINED into VERIFIED without new authoritative evidence.

The D-SM3 harness MUST implement these tests across independent processes and independently controlled service fakes. Shared in-memory mocks alone do not qualify the protocol.

## 13. Source contracts and lineage

This proof profile refines, and does not silently amend, the following contracts:

- [Shard-map epoch transition contract](replay-registry-shard-map-epoch-transition-contract.md).
- [Phase D independent authorities and Witness/Anchor model](replay-registry-independent-authorities-phase-d.md).
- Chat-gpt PR #899 Event v2 wire contract, exact source SHA `6b35d984c79eaff9652f3a804dfe465e03767ca3`; the contract remains a separate Draft candidate and is not yet present in this PR base.
- Chat-gpt PR #904 keyset and Anchor checkpoint verifier, exact source SHA `d31287f0c8a304ab911a3faa48d6169ffe46bcea`; Security Engine PR #47 Python parity, exact source SHA `95254b1bdda6ac7d810a7ca1d5083e00b840fab5`.
- [D-SM1 source and candidate reconciliation](replay-registry-d-sm1-contract-reconciliation.md).

The current Event v2 event and Anchor checkpoint schemas do not yet carry `shard_map_hash`, identity-index roots, or transition-certificate hashes. This D-SM2 document specifies a separate proof family and does not mutate those existing schemas. A later protocol change must define how the new proof family is bound to Event v2 and the routing authority without changing the Event v1 or v2 preimages.

## 14. D-SM2 completion gate and explicit limits

D-SM2 is complete only when the proof formats, canonical preimages, Merkle tree shape, completeness semantics, role separation, verification order, typed outcomes, and acceptance matrix are frozen and independently reviewed. D-SM3 then implements deterministic adversarial multi-process tests. Provider integration remains a later gate.

This document does **not** claim that any of the following exists: full shard-map documents or map hashes in Event v2; identity-index export/import; operation disposition snapshots; Witness freeze attestations; transition certificate signer; transition archive; independent third domain; routing activation service; atomic high-water persistence; anti-replay or anti-rollback in Production.

Until those implementations and independent proofs exist, shard-map transition and cross-epoch uniqueness remain **NOT ESTABLISHED**. No schema mutation, database migration, Worker deployment, credential creation, secret change, Main/default branch change, merge, or Production action is authorized.
