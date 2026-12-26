# Directory-Serialized Lease Renewal Authorization

Date: 2026-12-07
Status: Design gate for PR #605; not an implementation or production authorization.

## Scope

Close the revocation-propagation race in Lease renewal. The Ledger's projected
membership fence remains a defense for Ledger-local authorization operations,
but it cannot veto an exact renewal reservation after TenantDirectory has
serialized it. For Lease renewal, TenantDirectory is the membership authority
and the sole authorization linearization point; it serializes new reservation
creation against membership revocation in its own Durable Object transaction.
An exact reservation committed first remains replayable after later revocation
and Ledger fence projection; a revoke-first request receives no reservation.

This design does not claim cross-Durable-Object ACID, does not cancel external
work, and does not change Main or Production.

## Observed baseline

- `TenantDirectory.reserveExecutionStart()` verifies a Ledger worker assertion,
  then commits an immutable reservation in `transactionSync()`. Its exact
  replay is resolved before current membership/policy reads. This is the
  established reserve-first/revoke-first linearization pattern.
- `TenantDirectory` currently exposes only `executionStartStore` through
  `identity/tenant-directory-adapter.js`; no renewal reservation API exists.
- `identity/tenant-directory-signer-assertion.js` currently allowlists
  `provisionExecutionKey`, `signExecutionPermit`, and
  `rewrapExecutionKey`. Its signed assertion schema binds a start reservation
  ID but has no renewal reservation identity.
- `admission-signer/worker.js` exposes a generic internal signing route, but
  the signer caller assertion is operation-specific. Reusing
  `signExecutionPermit` or overloading `startReservationId` for renewal would
  weaken domain separation and is prohibited.
- `OrchestratorLedger.renewLease()` currently verifies a Worker assertion and
  updates `lease_until` in a Ledger transaction. It has a projected revocation
  fence check, but no Directory-authoritative renewal permit.

## Normative contract

### 1. Renewal reservation identity and immutable request

Each logical renewal has a caller-generated, high-entropy
`leaseRenewalReservationId`. The request digest is computed over a canonical,
strictly allowlisted record containing at minimum:

- tenant, project, task, principal, membership ID and membership version;
- worker ID and action;
- task digest, task version and task state;
- lease generation, lease worker ID, and the exact observed lease expiry;
- requested lease duration and a stable renewal operation/idempotency ID;
- the renewal reservation ID.

Unknown fields are rejected. The request digest and all snapshot fields are
persisted in an append-only Directory reservation row. A unique constraint
prevents one logical renewal operation from acquiring multiple reservation IDs.

### 2. Directory linearization

TenantDirectory verifies an authenticated Ledger assertion whose operation is
specifically `reserveLeaseRenewal` and whose request digest matches the exact
renewal request.

Inside one Directory `transactionSync()` transaction:

1. Resolve exact reservation replay first. Same ID + same digest returns the
   immutable original reservation; same ID + different digest is a conflict.
2. Reject a renewal operation ID already bound to another reservation/digest.
3. Read the current membership row and require active status plus exact
   principal, membership ID and membership version.
4. Validate the task/lease snapshot and bounded renewal parameters supplied by
   the authenticated Ledger assertion. Directory must not trust an unauthenticated
   caller or a caller-provided identity.
5. Insert the immutable reservation and audit event in the same transaction.

This transaction commit is the renewal authorization linearization point.

- **Revoke-first:** if revocation commits first, a new renewal reservation is
  denied.
- **Reserve-first:** if the renewal reservation commits first, that exact
  reservation may be completed after a later revocation. This is a bounded,
  one-operation authorization, not continuing membership validity.
- **After revocation:** any new renewal reservation is denied.
- Exact retry may recover the same reservation after revocation; it may not
  mint a new reservation or change its bound snapshot.

### 3. Dedicated signer operation and permit

Add a distinct signer operation `signLeaseRenewalPermit`; do not reuse
`signExecutionPermit`. The Directory-to-signer HMAC assertion must bind:
tenant, key ID, project, task, `leaseRenewalReservationId`, request digest,
message digest, and the exact operation name.

The Ed25519 renewal permit must have an exact, versioned claim schema binding:

- tenant/project/task/principal/membership/version;
- worker identity;
- renewal reservation ID and request digest;
- task digest/version/state;
- lease generation, lease snapshot expiry and lease worker;
- requested lease duration and renewal operation ID;
- signer key ID, JTI, issued-at and expiry.

The signer rejects unknown/missing claims, wrong operation, wrong scope,
oversized payloads, expired assertions, and stale/revoked signing keys. The
Ledger verifies the signature against authenticated Directory public-key
metadata, never a caller-supplied key.

### 4. Atomic Ledger consumption

Ledger consumes the verified permit and updates the Lease in one SQLite
transaction. It must:

- compare every permit field against the current task, admission receipt,
  assignee, Lease row and immutable reservation snapshot;
- reject stale task version/digest/state, changed lease worker/generation/expiry,
  expired Lease, mismatched principal/membership, or bounded-duration violation;
- enforce unique permit JTI and reservation ID consumption;
- persist the exact result (including computed `leaseUntil`) with the consumed
  permit so a retry after a lost response returns the same result;
- never extend the Lease twice for the same permit/retry;
- reject a different permit or digest reusing the same reservation ID;
- do not re-check the projected Ledger revocation fence in the consuming
  transaction or before Directory exact-replay resolution. Doing so would
  incorrectly invalidate a reserve-first reservation after the revocation
  projection arrives. The projection remains enforced by Ledger-local
  authorization operations; TenantDirectory's serialized reservation decides
  renewal authorization.

A reserve-first permit is valid only for the exact immutable reservation and
snapshot. It cannot resurrect a Lease that has expired or changed since the
snapshot. A consumed permit cannot be replayed to extend TTL again.

### 5. Failure and recovery semantics

Directory reservation and Ledger consumption are separate Durable Object
transactions. No distributed atomic commit is claimed.

- Reservation committed, signer RPC lost: exact retry may obtain the same
  authorization and finish signing while the key remains valid.
- Permit signed, Ledger RPC lost: exact permit retry returns the persisted
  Ledger result if already consumed, or consumes once if not yet consumed.
- Reservation committed but never consumed: it expires as an authorization
  opportunity; it does not create or extend a Lease.
- Revocation projection delayed: new Directory reservations are still denied
  after Directory revocation; a previously committed reserve-first reservation
  remains valid only for its exact bounded operation.
- Recovery/reconciliation must distinguish reserved, signed, consumed, expired,
  rejected and unknown. Unknown is not success.

## Required hostile test matrix (RED before implementation)

1. Revoke commits before reservation: reservation denied.
2. Reservation commits before revoke: exact reservation replay remains valid.
3. A new reservation after revoke: denied.
4. Exact reservation retry after signer timeout: same ID, digest and snapshot.
5. Same reservation ID with changed digest: conflict.
6. Same operation ID with another reservation ID: conflict.
7. Principal or membership ID mismatch: denied.
8. Membership version stale or inactive: denied.
9. Task digest/version/state changes after reservation: Ledger consumption denied.
10. Lease worker/generation/expiry changes after reservation: Ledger consumption denied.
11. Lease expires before consumption: denied; no resurrection.
12. Exact permit replay after successful consumption: same stored result, no TTL extension.
13. Same JTI with changed request or reservation: denied.
14. Different JTI for already consumed reservation: denied.
15. Delayed Ledger revocation projection: Directory still denies new reservations.
16. Signer assertion wrong operation, wrong renewal reservation ID or digest: rejected.
17. Signer key rotates/revokes during RPC: stale key snapshot cannot be returned.
18. Renewal duration at bounds and beyond bounds: enforce configured maximum.
19. Lost Directory response and lost Ledger response: deterministic recovery.
20. Schema migration from every supported prior version: idempotent and fail-closed.
21. Exact reservation replay after Directory revocation and Ledger fence
    projection remains consumable only for the original request digest and
    snapshot; it must not extend the Lease twice.

## Implementation sequence

A. Add RED tests for Directory reservation semantics and signer assertion domain
separation. No production code change in this step.
B. Add Directory schema migration, immutable reservation table/triggers,
adapter method and `reserveLeaseRenewal()`; run focused tests.
C. Extend the signer assertion protocol with a dedicated operation and renewal
reservation identity; add signer route and permit verifier with exact claims.
D. Add Ledger atomic permit consumption and persisted idempotent result; remove
the unsafe direct renewal path or make it fail closed unless a valid permit is
consumed.
E. Add race/replay/stale-snapshot/migration tests, full CI, secret scan, and
hostile review. Keep PR Draft until every gate is evidenced.

## Explicit non-goals / unresolved design constraints

- No claim that revocation cancels already-running external work.
- No claim of cross-DO transactionality.
- No bypass based solely on a Ledger projection.
- No signer operation overloading or reuse of Start Reservation identifiers.
- No Main/Production writes or deployment.
