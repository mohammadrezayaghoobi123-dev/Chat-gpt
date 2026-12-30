# Replay Registry Event v2 — Wire and Compatibility Contract

**Status:** Phase D proposed contract; no v2 serializer, signer, policy authority, Witness, Anchor, or keyset service is implemented.

## 1. Compatibility boundary

Phase B replay-registry-receipt-v1.md and src/replay-receipt.js define a legacy v1 format: a fixed-position JSON tuple with the master-brain-replay-event-hash-v1\0 and master-brain-replay-event-signature-v1\0 domains. That format is not RFC 8785 JCS and does not contain the Phase D policy-authorization binding.

Phase D MUST use schema_version = 2 and the v2 envelope below for every new authoritative Witness event. A v1 envelope MUST NOT be reinterpreted as v2, upgraded by field injection, or accepted through a fallback path. Historical v1 receipts may be verified only by the explicitly selected legacy verifier and legacy pinned keyset; they cannot authorize new consumption, shard-map cutover, or v2 Anchor confirmation. The v1 implementation and golden vector remain unchanged.

## 2. V2 signed envelope

The wire envelope has exactly four top-level members:

- event_core: the immutable event fields listed below;
- event_hash: lowercase 64-character SHA-256 hex;
- witness_signature: unpadded base64url Ed25519 signature (64 decoded bytes);
- policy_authorization: the separately signed one-time authorization envelope.

event_core has exactly these fields, with no optional members:

| Field | Type / constraint |
|---|---|
| schema_version | integer exactly 2 |
| namespace | non-empty well-formed Unicode, max 128 UTF-8 bytes |
| shard_map_version | lowercase ASCII identifier, 1–64 characters |
| shard_id | ASCII identifier, 1–128 characters |
| authority_epoch, sequence | positive safe integers; authority_epoch is the monotonically increasing namespace authority-log epoch, distinct from shard_map_version, key_epoch, and policy_epoch. sequence is monotonic within (namespace, shard_map_version, shard_id) and MUST NOT reset when authority_epoch or key epochs change |
| previous_event_hash | lowercase SHA-256 hex; genesis is 64 zeroes |
| operation_id | ASCII identifier, 1–128 characters |
| identity | exact v1 identity object: issuer, workflow_identity, repository_id, run_id, run_attempt |
| request_hash | lowercase SHA-256 hex over request_core |
| record_sha256 | lowercase SHA-256 hex |
| outcome | CONSUMED, REPLAY, or IDENTITY_CONFLICT |
| created_at_ms | positive safe integer from the Witness authority clock |
| clock_quality_ms | non-negative safe integer, bounded by policy |
| signer_id, key_id | non-empty well-formed Unicode, max 128 UTF-8 bytes |
| signature_algorithm | literal Ed25519 |
| key_epoch | positive safe integer |
| policy_authorization_id | ASCII identifier, 1–128 characters |
| policy_epoch | positive safe integer |
| policy_authorization_hash | lowercase SHA-256 hex |

The identity object has exactly the five v1 identity fields. repository_id, run_id, and run_attempt are positive safe integers. Unknown fields, duplicate JSON member names, invalid Unicode, non-finite values, floats in integer fields, booleans in integer fields, and integers outside the safe range are rejected.

## 3. Request and one-time policy authorization

request_core has exactly:

- schema_version = 2;
- namespace;
- identity;
- record_sha256;
- protocol_version = "replay-registry-v2";
request_hash = SHA-256(UTF8("MASTER-BRAIN-REPLAY-REQUEST-V2\0") || JCS_NFC(request_core)).

policy_authorization has exactly authorization_core, authorization_hash, and policy_signature. authorization_core has exactly:

- schema_version = 2;
- authorization_id;
- namespace, identity, operation_id, and request_hash;
- authority_epoch, shard_map_version, shard_id, expected_sequence, and expected_previous_event_hash;
- policy_epoch, policy_key_id, max_clock_quality_ms, not_before_ms, and expires_at_ms.

The independent Policy / Key Authority signs the canonical authorization core:

1. authorization_hash = SHA-256(UTF8("MASTER-BRAIN-REPLAY-AUTHORIZATION-V2\0") || JCS_NFC(authorization_core)).
2. policy_signature = Ed25519.Sign(policy_private_key, UTF8("MASTER-BRAIN-REPLAY-POLICY-SIGNATURE-V2\0") || raw_32_bytes(authorization_hash)).

The Witness atomically consumes authorization_id with the append and binds it to the exact namespace, identity, operation ID, request hash, authority epoch, shard-map version, shard, expected sequence, and previous hash. One authorization ID can authorize at most one operation and one expected head. max_clock_quality_ms is a non-negative safe integer and event_core.clock_quality_ms MUST NOT exceed it. not_before_ms and expires_at_ms are positive safe integers with not_before_ms < expires_at_ms; event_core.created_at_ms must fall within that interval.

The event/authorization equality checks are exact: event_core.policy_authorization_id = authorization_core.authorization_id; event_core.policy_authorization_hash = authorization_hash; event_core.policy_epoch = authorization_core.policy_epoch; and namespace, identity, operation_id, request_hash, authority_epoch, shard_map_version, and shard_id must match byte-for-byte after JCS_NFC normalization. event_core.sequence = authorization_core.expected_sequence + 1 and event_core.previous_event_hash = authorization_core.expected_previous_event_hash. Anchor independently verifies the policy signature and every field binding. Anchor also enforces a unique (namespace, authorization_id) index across all archived events, independent of shard-map epoch; a second event using the same authorization ID is rejected even if its event hash and shard locator differ. A retry of an already committed operation with the same operation ID and request hash returns the original event without consuming another authorization; it must not mint a new operation ID or authorization to resolve an ambiguous acknowledgement.

## 4. Canonicalization, hash, and signature preimages

The v2 JSON envelope input is limited to 65,536 UTF-8 bytes and 16 nested container levels; reject oversized or deeper input before materialization. Use UTF-8 JCS after recursively normalizing every string value and member name to Unicode NFC (JCS_NFC). This is a versioned Master Brain profile layered on RFC 8785; it is not the v1 tuple encoding. Reject duplicate object member names before parsing into an object, invalid Unicode, non-I-JSON values, non-finite numbers, unknown fields, and unsafe integers. All required fields are present; null is not used; omission is not an alternate representation. Arrays retain order. Object member names are sorted by JCS ordering after normalization; reject two distinct original member names that collide after NFC normalization.

The preimages are non-recursive and fixed:

1. request_hash = SHA-256(UTF8("MASTER-BRAIN-REPLAY-REQUEST-V2\0") || JCS_NFC(request_core)).
2. authorization_hash = SHA-256(UTF8("MASTER-BRAIN-REPLAY-AUTHORIZATION-V2\0") || JCS_NFC(authorization_core)).
3. event_hash = SHA-256(UTF8("MASTER-BRAIN-REPLAY-EVENT-V2\0") || JCS_NFC(event_core)).
4. witness_signature = Ed25519.Sign(witness_private_key, UTF8("MASTER-BRAIN-REPLAY-SIGNATURE-V2\0") || raw_32_bytes(event_hash)).

event_hash, witness_signature, and the authorization envelope are not members of event_core. policy_authorization_hash and policy_authorization_id are members of event_core; the full signed authorization is carried separately. Hashes are lowercase hex; signatures and public keys are canonical unpadded base64url. Algorithm and key sizes remain subject to documented cryptographic review; use approved standard libraries/HSM APIs only.

## 5. Keyset and Anchor checkpoints

A signed keyset checkpoint has a canonical keyset_core with exactly schema_version = 2, authority_id, keyset_epoch, previous_checkpoint_hash, issued_at_ms, and keys. The genesis previous_checkpoint_hash is 64 zeroes. keys is sorted by (authority_role, signer_id, key_id) and each key record binds authority role, signer ID, key ID, algorithm, public key, key epoch, activation time, and revocation time/status; duplicate key identities are rejected. Compute keyset_checkpoint_hash = SHA-256(UTF8("MASTER-BRAIN-REPLAY-KEYSET-CHECKPOINT-V2\0") || JCS_NFC(keyset_core)); sign the raw 32-byte hash with Ed25519 using the MASTER-BRAIN-REPLAY-KEYSET-SIGNATURE-V2\0 domain. The checkpoint is signed by the independently administered Policy / Key Authority.

An Anchor checkpoint core has exactly schema_version = 2, namespace, shard-map version, shard ID, sequence, event hash, archive identity, retention policy ID, checkpoint time, Anchor key ID/epoch, and previous checkpoint hash. The genesis previous checkpoint hash is 64 zeroes. Compute anchor_checkpoint_hash = SHA-256(UTF8("MASTER-BRAIN-REPLAY-ANCHOR-CHECKPOINT-V2\0") || JCS_NFC(anchor_checkpoint_core)); sign the raw 32-byte hash with Ed25519 using the MASTER-BRAIN-REPLAY-ANCHOR-SIGNATURE-V2\0 domain.

Anchor and reconciler must obtain keyset checkpoints through an independently controlled distribution path and persist a monotonic high-water mark. A missing, stale, rolled-back, or unverifiable checkpoint is UNKNOWN and blocks successful confirmation.

## 6. Verification order and fail-closed outcomes

Anchor verification order:

1. Validate exact v2 field sets, schema version, text, integer, and encoding constraints.
2. Resolve the independently checkpointed, non-revoked Witness and Policy public keys for the declared key epochs.
3. Recompute request_hash, authorization_hash, and event_hash from their canonical cores.
4. Verify the Policy signature and exact authorization binding.
5. Verify the Witness Ed25519 signature over the event hash.
6. Verify namespace, authority epoch, shard-map version, shard, sequence, previous hash, and exact immutable event locator.
7. Only then append the full envelope and return a signed Anchor checkpoint.

A v1 envelope, unknown schema version, stale keyset, revoked key, expired authorization, altered payload/hash/signature, field mismatch, sequence gap, fork, or missing policy authorization is rejected or UNKNOWN as specified; no fallback to a local receipt or weaker verifier is permitted.

## 7. Required golden vectors and adversarial tests

Before any provider implementation, publish language-neutral v2 golden vectors containing the exact request core, authorization core, event core, normalized canonical UTF-8 bytes, request hash, authorization hash, event hash, public keys, signatures, keyset checkpoint, and Anchor checkpoint. Do not include real private keys; use deterministic public test-only key material.

Required tests:

1. Existing v1 golden vector remains byte-for-byte valid only in the v1 verifier and is rejected by the v2 verifier.
2. V2 vectors match byte-for-byte across Node/WebCrypto and the Security Engine runtime.
3. NFC-equivalent input strings produce the same canonical bytes; malformed Unicode and duplicate JSON member names fail closed.
4. Unknown fields, missing fields, null/omitted substitutions, non-finite values, floats, unsafe integers, and alternate base64url encodings are rejected.
5. Wrong, revoked, stale, or rolled-back Policy/Witness/Anchor key epochs fail closed.
6. Policy authorization tampering, expiry, reuse under another operation ID, reuse under another expected head, and reuse after commit are rejected.
7. Witness signature, event hash, request hash, and authorization hash tampering are independently detected.
8. A committed operation retry returns the exact original v2 envelope without consuming another authorization.
9. Anchor rejects a v1 event, an unsigned v2 event, a valid Witness signature with invalid Policy authorization, and a valid authorization bound to a different event.
10. Anchor checkpoint and keyset checkpoint rollback are detected against independently retained high-water marks.

## 8. Explicit non-claims

This contract does not implement v2 primitives, keyset distribution, Policy / Key Authority, Witness signing, Anchor verification, retention-locked storage, third-domain checkpoint custody, durable PREPARED intent, or provider/service-boundary qualification. Phase B v1 remains a historical primitive only. anti_replay_status=NOT_IMPLEMENTED remains unchanged until later phases provide exact-head implementation and operational evidence.
