# Replay Registry Receipt Contract v1

**Status:** Phase B contract freeze  
**Scope:** Pure canonicalization, event hashing, and TRA signature verification primitives  
**Runtime integration:** NOT IMPLEMENTED  
**Consumer integration:** NOT IMPLEMENTED

## 1. Canonical event envelope

The event core is a JSON object with exactly these fields:

| Field | Type and constraint |
|---|---|
| **schema_version** | Exact string master-brain-replay-event/v1. |
| **namespace** | Lowercase ASCII namespace matching [a-z0-9][a-z0-9._-]{0,127}. |
| **shard_map_version** | Exact string replay-registry-v1 in this version. |
| **shard_id** | Exact v1 shard name replay-registry-v1-shard-00 through replay-registry-v1-shard-31. |
| **epoch** | Positive JavaScript safe integer. |
| **sequence** | Positive JavaScript safe integer, strictly increasing per shard. |
| **previous_event_hash** | 64 lowercase hexadecimal characters; genesis is 64 zeroes. |
| **operation_id** | 16–128 ASCII characters matching [A-Za-z0-9._:-]; stable across retries. |
| **identity** | Object with exactly issuer, workflow_identity, repository_id, run_id, run_attempt. |
| **record_sha256** | 64 lowercase hexadecimal characters. |
| **outcome** | CONSUMED, REPLAY, or IDENTITY_CONFLICT. |
| **signer_id** | 1–128 ASCII authority identifier. |
| **key_id** | 1–128 ASCII signing-key identifier. |

The identity object contains non-empty bounded issuer/workflow strings and positive safe-integer repository, run, and attempt identifiers. Unknown, omitted, or malformed fields are rejected. No implicit defaults are applied.

The event core does **not** contain event_hash, signature, or anchor_reference. These values are derived or supplied by separate trust boundaries and must not be mixed into the hash input.

## 2. Canonical JSON

canonicalizeJcs(value) implements the JSON Canonicalization Scheme (JCS), RFC 8785, for JSON data values:

- Object member names are sorted by UTF-16 code units.
- Numbers use ECMAScript JSON number serialization; non-finite numbers are rejected.
- Unicode is preserved without normalization; lone UTF-16 surrogates are rejected.
- Strings use JSON escaping; ordinary Unicode and slash are not unnecessarily escaped.
- Only plain objects, dense arrays, strings, finite numbers, booleans and null are accepted.
- Cycles, accessors, symbol keys, non-enumerable properties, sparse arrays, extra array properties, custom prototypes, undefined, functions, symbols and BigInt are rejected.

No locale-dependent sorting, timestamp formatting, whitespace, or host-specific serialization is permitted.

## 3. Event hash

The event hash is:

lowercase_hex(SHA-256(UTF8(domain || JCS(event_core))))

The exact domain prefix is the UTF-8 byte sequence for:

MASTER_BRAIN_REPLAY_EVENT_V1 followed by one NUL byte (0x00).

This is domain separation: the same canonical JSON bytes used for another purpose must not produce an interchangeable protocol hash.

## 4. TRA signature

The TRA signs the canonical event plus its computed hash:

UTF8("MASTER_BRAIN_REPLAY_EVENT_SIGNATURE_V1" || NUL || JCS({ ...event_core, event_hash }))

Algorithm: Ed25519 through WebCrypto.

- Public key input: raw 32-byte Ed25519 public key.
- Signature input: raw 64-byte Ed25519 signature.
- Registry-side verification only; this phase does not create, store, or expose private signing keys.
- The Anchor attestation is a separate signature over its own canonical checkpoint/retention statement. It is not part of the TRA event hash or TRA signature. Composite receipt verification is a later phase.

Malformed event envelopes throw TypeError. Incorrect key/signature byte lengths or an invalid signature return false. A missing or unsupported WebCrypto implementation throws; callers must fail closed and must not convert provider errors into acceptance.

## 5. Frozen conformance vector

The following vector is deterministic and is shared by the Node and Cloudflare Workers runtime tests.

- Event hash: d5194b5473d6ebe0d25984aa3d57faddaf92cc12c240a5e25ec1a0db2ff0e91e
- Raw Ed25519 public key: d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a
- Raw Ed25519 signature: c66db9b5a53e5bd8eb04801198c9e3a5428c361e3d6677c4c25c311947e3134402543042fe819020ff33906fb771462f74000fad4da0d972aa23645221fd3807

The private seed used to generate this public conformance vector is a published test-only Ed25519 vector. It is not a production key and must never be provisioned into any Worker, Witness, Anchor, repository secret, or customer environment.

## 6. API surface in this phase

- canonicalizeJcs(value) returns a string.
- computeReplayEventHash(event) returns a Promise of lowercase SHA-256 hex.
- verifyReplayEventSignature(event, signatureBytes, publicKeyBytes) returns a Promise of boolean.

These functions are pure with respect to application state and perform no network, storage, key generation, signing, or side effects. Hashing and verification use the runtime WebCrypto implementation.

## 7. Explicit non-goals

This contract does not implement the Witness service, Anchor retention, identity uniqueness transaction, sequence compare-and-swap, receipt persistence, recovery, anti-rollback, caller operation-ID propagation, or Security Engine integration. anti_replay_status=NOT_IMPLEMENTED remains the correct system status until those later phases and their independent Staging evidence are complete.
