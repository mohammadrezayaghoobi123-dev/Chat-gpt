# Registry Admission Reservation Key Snapshot — Schema v18 Design

**Status:** Design only; not implemented  
**Date:** 2026-12-16  
**Target:** Draft follow-up to Chat-gpt PR #707  
**Current verified code baseline:** PR #707 head before this design: `d8895b301e2e9cc10548411d95c16e81797ed9b7`  
**Current schema in code:** v17

## 1. Problem statement

Schema v17 stores the reservation assertion, key ID, and reservation timestamp, but does not persist the public key or a reservation-time trust-state snapshot. Historical verification therefore depends on mutable runtime key configuration. Removing a key-status entry is ambiguous: it can represent routine retirement, a key that was never trusted, or deletion after compromise.

The fail-closed correction in PR #707 prevents the ambiguous missing-status case from being accepted. It is intentionally conservative and can reject legitimate historical proofs after a key is removed from configuration. Schema v18 is intended to remove that dependency without weakening revocation.

## 2. Security invariants

1. A reservation snapshot is created only after the existing write verifier accepts the assertion under an explicitly `active` key.
2. The snapshot is committed in the same SQLite transaction as the reservation row. There must be no reservation row with a missing or partial snapshot for new writes.
3. The snapshot binds the exact `tenant_id`, `admission_id`, `reservation_key_id`, `reserved_at`, status-at-reservation, and canonical public JWK.
4. The snapshot is append-only. Existing reservation immutability triggers protect it together with the reservation row.
5. The snapshot digest is recomputed during historical verification. A stored digest is not trusted merely because it is present.
6. A currently explicit `revoked` status always takes precedence over a historical snapshot and rejects the proof.
7. A missing live status may be accepted only when a valid reservation-time snapshot proves the key was active at reservation time.
8. Unknown, malformed, mismatched, or unverifiable snapshot state fails closed.
9. Legacy v17 rows are not backfilled from today's mutable key configuration. Their reservation-time key state cannot be reconstructed reliably; absent independent historical evidence they remain unknown/fail-closed.
10. No production migration, deployment, or Main-branch change is authorized by this design.

## 3. Proposed v18 storage

Add two nullable columns to `tenant_directory_registry_admission_reservations`:

- `reservation_key_snapshot TEXT`
- `reservation_key_snapshot_digest TEXT`

They remain nullable at the SQL column level only to preserve existing v17 rows. A new v18 insert guard must reject every new row where either value is null, empty, malformed, or where the digest is not a lowercase 64-character SHA-256 hex value.

The canonical snapshot object is:

```json
{
  "v": 1,
  "tenantId": "<tenant id>",
  "admissionId": "<admission id>",
  "keyId": "<reservation key id>",
  "statusAtReservation": "active",
  "reservedAt": 0,
  "publicJwk": {
    "kty": "OKP",
    "crv": "Ed25519",
    "x": "<public key material>"
  }
}
```

The actual JWK must be the validated public JWK selected by the existing verifier for the exact `keyId`. Persist only the public verification material; never persist a private JWK, signing secret, or credential. Canonical serialization uses the repository's `canonicalJson` implementation. The digest is `sha256Canonical(snapshot)`.

The schema guard should validate presence and basic digest shape in SQLite. Application code must additionally parse the snapshot, enforce the exact allowed key set, validate the JWK, bind all identifiers and timestamps to the row, and recompute the digest. SQLite JSON extension availability must not be assumed.

## 4. Migration protocol

Implement `applyTenantDirectoryRegistrySchemaMigrationV18` with these preconditions:

- Current migration version is exactly 17.
- The v17 reservation table, all five v17 guards, and the v17 trigger definitions pass the existing integrity verifier.
- Required v17 columns and indexes are present.
- The migration runs inside `ctx.storage.transactionSync`.

Within the transaction:

1. Add the two nullable snapshot columns.
2. Install a dedicated v18 insert guard that requires both snapshot fields for all new inserts.
3. Verify the resulting table columns and exact trigger definitions.
4. Verify legacy-row count and confirm all pre-existing rows remain null in both new columns; do not fabricate snapshots.
5. Insert migration version 18 only after every invariant passes.

Update the schema upper bound, migration invocation, post-migration integrity checks, `ping()` result, and all schema-version tests from 17 to 18. A partially applied or inconsistent v18 state must fail as schema corruption, not silently self-heal.

## 5. Reservation write path

After `verifyRegistryAdmissionReservationAssertion` succeeds:

1. Read the selected public JWK from the same parsed public-key map using `verified.keyId`.
2. Construct the exact snapshot object from the verified tenant/admission identity, verified key ID, the trusted reservation timestamp, status `active`, and the selected public JWK.
3. Canonicalize and hash the snapshot before entering the synchronous SQLite transaction.
4. Inside the existing reservation transaction, re-check the live claim tuple exactly as today.
5. Insert the reservation and both snapshot columns in one SQL statement.
6. Read the inserted row back and independently verify the snapshot digest and row bindings before returning success.
7. An identical replay must compare the persisted snapshot digest and key ID as part of replay equality. A legacy v17 reservation without a snapshot must not be upgraded from current configuration or reported as self-contained historical proof.

The snapshot is not a substitute for the signed assertion. The signed assertion remains stored and verified; the snapshot supplies the exact public key and trust-at-reservation evidence needed for durable historical verification.

## 6. Historical verification policy

Historical verification must use the persisted snapshot's public JWK, after validating its digest and row bindings.

Policy precedence:

1. Explicit current `revoked` status: reject, regardless of snapshot.
2. Valid `active` current status: verify with the reservation snapshot and enforce all assertion/row bindings.
3. Valid `verify_only` current status: preserve the existing verify-only interval policy unless a separately reviewed policy change is approved.
4. Missing current status: accept only with a fully valid snapshot proving `active` at the exact reservation time.
5. Unknown status values, malformed status objects, missing snapshot, bad digest, key-ID mismatch, tenant/admission mismatch, timestamp mismatch, or signature mismatch: reject / unknown; never infer historical trust.

The assertion-verification helper should receive an explicit validated snapshot argument rather than synthesizing an `active` or `verify_only` entry in mutable configuration. This avoids silently changing current key policy to make an old assertion pass.

## 7. Required tests

### Migration
- v17 → v18 succeeds atomically.
- Failure during column/trigger/integrity verification leaves migration version at 17 and no partial v18 state.
- Unsupported versions >18 reject.
- Corrupt v17 predecessor rejects before mutation.
- Existing v17 rows remain null and are not backfilled.
- Re-running ensureSchema on v18 is idempotent.
- Missing or altered v18 trigger definition causes schema-corrupt failure.

### Reservation writes
- Active key writes snapshot and digest atomically with reservation.
- Non-active, missing, malformed, or unknown key status cannot write.
- Snapshot key ID, tenant, admission ID, reserved timestamp, and JWK are bound exactly.
- Identical replay returns the same snapshot digest.
- Conflicting replay does not mutate either reservation or snapshot.
- Snapshot serialization is deterministic across property order.
- No private JWK fields are persisted.

### Historical reads
- Valid snapshot works after public-key and status entries are removed from live configuration.
- Explicit current revocation rejects even with a valid snapshot.
- Missing status without snapshot rejects.
- Missing or malformed snapshot rejects.
- Tampered snapshot bytes, digest, key ID, tenant, admission ID, timestamp, or JWK reject.
- Signature is verified against the snapshot JWK, not a replacement key from mutable config.
- Legacy v17 rows remain unknown/fail-closed.
- Verify-only interval behavior remains unchanged and is tested at both boundaries.

### Adversarial / concurrency
- Concurrent identical reservations produce one immutable row and one stable snapshot.
- Concurrent conflicting reservations fail without partial rows.
- INSERT OR REPLACE, UPDATE, DELETE, and direct trigger bypass attempts are rejected or detected.
- Corrupted persisted snapshot fails historical lookup without mutating state.

## 8. Cross-component contract impact

The reservation read adapter currently returns a historical proof derived from the TenantDirectory Durable Object. Schema v18 must preserve the existing public response shape unless a separately versioned contract change is required. If snapshot metadata is exposed across the adapter boundary, it must be explicitly versioned and must not expose private material.

Before implementation, trace all consumers of `getRegistryAdmissionReservation`, `reservationKeyId`, and `reservationAssertion` across the Chat-gpt repository and the pinned Hub/Security Engine contracts. Confirm whether any consumer independently re-verifies the assertion and what key material it expects. Do not silently change a cross-repository contract.

## 9. Release gates

Schema v18 is not complete until all of the following are evidenced on the exact same HEAD SHA:

- focused Node and Cloudflare Durable Object tests pass;
- full connector test suite passes;
- JavaScript syntax and Wrangler dry-run checks pass;
- dependency audit passes or a separately reviewed, evidence-based exception is approved;
- full-history secret scan passes;
- Gitar/security review has no unresolved findings;
- SonarQube Quality Gate passes;
- migration integrity tests prove v17 compatibility and fail-closed behavior;
- cross-repository contract checks pass against pinned source commits.

A green result on a parent PR, a previous SHA, or another repository does not satisfy this gate.

## 10. Explicit non-goals

- No migration of live Durable Object data.
- No production or staging deployment.
- No Main merge.
- No automatic acceptance of legacy rows.
- No weakening of explicit revocation.
- No claim of exactly-once execution or complete external trust independence.
