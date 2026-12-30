# Replay Registry Event v1 — Canonical Encoding Contract

**Status:** Phase B candidate contract; pure primitives only. No service, storage, network, consume-path or enforcement behavior is introduced.

## Canonical payload

The event is a JSON object with exactly these fields:

- `schema_version`: integer exactly `1`.
- `namespace`: non-empty, well-formed Unicode string, at most 128 UTF-8 bytes.
- `shard_map_version`: exact string `replay-registry-v1`.
- `shard_id`: exact v1 shard identifier derived from the workflow identity using SHA-256 over the JSON tuple `[\"replay-registry-v1\", issuer, workflow_identity, repository_id, run_id, run_attempt]`; the first four digest bytes are interpreted as unsigned big-endian and reduced modulo 32, producing `replay-registry-v1-shard-00` through `-31`. Witness and Anchor must independently recompute this mapping; a syntactically valid but mismatched shard ID is rejected.
- `epoch`, `sequence`: positive safe integers no greater than `9007199254740991`.
- `previous_event_hash`, `record_sha256`: exactly 64 lowercase hexadecimal characters.
- `operation_id`: ASCII identifier, 16–128 characters; callers persist and reuse the same ID across retries.
- `identity`: object with exactly `issuer`, `workflow_identity`, `repository_id`, `run_id`, `run_attempt`; the last three are positive safe integers.
- `outcome`: one of `CONSUMED`, `REPLAY`, `IDENTITY_CONFLICT`.
- `signer_id`, `key_id`: non-empty, well-formed Unicode strings, at most 128 UTF-8 bytes.

Unknown fields, unknown schema versions, unsupported shard-map versions or IDs, non-integer numbers, booleans in integer positions, unsafe integers, control characters, and unpaired UTF-16 surrogates are rejected. The event and identity must be plain JSON objects containing only own enumerable data properties; accessors and exotic object prototypes are rejected before field values are read. The namespace intentionally permits well-formed Unicode up to 128 UTF-8 bytes for international tenant identifiers; this is a frozen v1 choice and supersedes the earlier provisional ASCII-only namespace suggestion in Phase A.

## Canonical tuple encoding

Do not serialize the event object directly. Build this fixed-position JSON array, in exactly this order:

```json
[
  "master-brain-replay-event-v1",
  schema_version,
  namespace,
  shard_map_version,
  shard_id,
  epoch,
  sequence,
  previous_event_hash,
  operation_id,
  [issuer, workflow_identity, repository_id, run_id, run_attempt],
  record_sha256,
  outcome,
  signer_id,
  key_id
]
```

The canonical bytes are UTF-8 encoding of compact JSON serialization of that array. Strings use JSON escaping; no insignificant whitespace is emitted. All numeric values are safe integers. When `sequence` is `1`, `previous_event_hash` must be exactly 64 zeroes (the fixed shard genesis hash). Later sequence continuity and predecessor equality are enforced by the Witness/Anchor protocol, not inferred by this pure encoder. This is a versioned Master Brain tuple encoding, not a claim of generic RFC 8785 compatibility. Changing field order or representation requires a new encoding version and cross-runtime vectors.

## Domain-separated hash and signature

- Event hash: `SHA-256(UTF8("master-brain-replay-event-hash-v1\\0") || canonical_bytes)`.
- Ed25519 signed message: `UTF8("master-brain-replay-event-signature-v1\\0") || raw_32_byte_event_hash`.
- The envelope carries `event`, lowercase `event_hash`, and unpadded base64url `signature`.
- Trusted key metadata carries `signer_id`, `key_id`, and unpadded base64url raw 32-byte Ed25519 `public_key`.
- Verification requires exact signer/key ID match, exact 32-byte public key, exact 64-byte signature, recomputed hash equality, and Ed25519 verification. Any malformed/unknown key or crypto failure returns false. The supplied `trustedKey` must already be obtained from an independently pinned and policy-authorized keyset. This primitive does not establish trust roots, discover keys, enforce key rotation or revocation, or authorize a signer; callers must enforce those controls before accepting a verified event.

The private key is never part of this package, fixture, Worker, repository or test output. The fixed fixture signature is generated from a public test-only seed and must never be reused for a real authority.

## Shared golden vector

`test/fixtures/replay-event-v1.json` in the Hub and `tests/fixtures/replay-event-v1.json` in Security Engine contain the same event, canonical UTF-8 string, event hash, test public key and signature. Both runtimes must produce the exact same bytes and digest. The Worker package additionally verifies the Ed25519 envelope through WebCrypto.

## Scope and non-goals

This phase adds pure deterministic primitives and tests only. It does not add a Witness/Anchor client, durable intent, operation ID to the live endpoint, a new database table, receipt persistence, recovery routes, key provisioning, staging calls, or Production behavior. `anti_replay_status` remains `NOT_IMPLEMENTED`.
