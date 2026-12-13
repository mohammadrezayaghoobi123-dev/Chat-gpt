# MBREG1 v1 authenticated registry snapshot contract

Status: reference implementation and conformance contract; not production-authorized.

The Cloud Connector B-side verifier is implemented in `security-gate-registry-snapshot.js`. Its cross-language test vector is byte-identical to the A-side Security Engine fixture:

- A: `tests/vectors/mbreg1-v1-authenticated-registry-test-vector.json`
- B: `test-vectors/mbreg1-v1-authenticated-registry-test-vector.json`

The fixture is marked `TEST_ONLY_NOT_FOR_PRODUCTION`. It contains no private signing key. Do not configure its root public key as a production trust anchor.

## Wire format

`mbreg1.<revision>.<payload_b64url>.<signature_b64url>`

Exactly four ASCII dot-separated segments. Revision is canonical positive decimal without a leading zero. Base64URL is unpadded and canonical. The root signature is Ed25519 over:

`MB-SECURITY-GATE-REGISTRY-SNAPSHOT-V1\0 || payload_bytes`

The root public key is a 32-byte value pinned by trusted local configuration and captured by `createAuthenticatedRegistryVerifier`. It must never come from the request or envelope.

Bounds: 128 KiB envelope, 96 KiB decoded payload, 256 records, 64-byte signature, 32-byte Ed25519 public keys.

## Payload schema

Canonical UTF-8 JSON with exactly:

- `schema_version`: integer 1
- `revision`: positive safe integer equal to the transport segment
- `generated_at`: positive safe integer Unix seconds
- `records`: array, at most 256 items

Duplicate JSON members, invalid UTF-8, non-canonical JSON bytes, non-finite/unsafe numbers, unknown or missing fields, stale snapshots, and timestamps beyond configured future skew are rejected.

## Record schema

Each record contains exactly:

`kid, issuer, purpose, audience, algorithm, public_key, not_before, not_after, status, record_version`

- `kid`: `^[a-z0-9][a-z0-9_-]{0,63}$`; period is forbidden because it is the transport delimiter.
- `algorithm`: `Ed25519`.
- `public_key`: canonical unpadded Base64URL of exactly 32 bytes.
- `not_before`, `not_after`, `record_version`: positive safe integers; end must exceed start.
- `status`: `pending | active | retired | revoked`.
- Scoped tuple `(kid, issuer, purpose, audience)` must be unique.

## B-side behavior

`createAuthenticatedRegistryVerifier({ rootPublicKeyRaw, maxSnapshotAgeSeconds, maxClockSkewSeconds })` returns a verifier instance with `verifySnapshot`, `resolveKey`, and `verifyMbtg1Signature` methods. The root key is copied into that instance. Its private `WeakSet` binds accepted snapshots to that exact verifier instance; a snapshot verified under a different root/verifier instance, or a caller-constructed object with `integrityVerified: true`, is rejected. `resolveKey` selects exactly one active key matching all four scope dimensions and enforces the key validity interval.

`verifyMbtg1Signature` resolves the key from that verifier instance's authenticated snapshot and verifies the MBTG1 Ed25519 signature. It does not validate MBTG1 claims, compare them with the authoritative ledger, consume a one-time claim, verify GitHub OIDC, or authorize a workflow.

## Explicit limitations

- No persistent revision floor or anti-rollback state is implemented in B. Snapshot signature and freshness verification alone do not prevent replay of an older still-fresh signed snapshot.
- No production root authority, independent approval, root-key rotation/revocation, or production trust anchor is established.
- The parser's canonical JSON support is intentionally restricted to the MBREG1 schema's safe-integer/string/array/object data model; it does not claim complete RFC 8785 support for arbitrary JSON.
- SQLite anti-rollback in the A-side reference adapter remains vulnerable to host/database rollback.
- Runtime, ledger, OIDC, and workflow wiring remain separate acceptance gates.

## Verification command

From `cloud-engineering-connector`:

`node --experimental-loader ./test/cloudflare-workers-loader.js --test test/security-gate-registry-snapshot.test.js`
