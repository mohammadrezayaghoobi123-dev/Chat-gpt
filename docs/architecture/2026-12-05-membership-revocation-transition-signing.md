# Membership Revocation Transition and Finalization Contract

## Status

The current branch implements durable TenantDirectory revocation intent, short-lived Ed25519 transition issuance, idempotent Ledger fencing, immutable Ledger receipt lookup through the internal Durable Object binding, TenantDirectory receipt verification, append-only finalization, and bounded crash-recovery reconciliation.

This is not proof of global immediate revocation. Ledger currently fences completion-review leases; invalidation of execution-start permits, Task Leases, execution-start reservations, and issued receipts remains a separate required scope.

## Trust boundaries

- TenantDirectory owns the tenant membership record, authorization epoch, durable revocation intent, and final membership projection.
- TenantDirectory commits the immutable `PENDING` intent before signing a transition assertion.
- Ledger accepts a transition only after verifying an Ed25519 assertion against its configured public-key registry.
- Ledger's fence transaction is the linearization point for Ledger-owned authorization writes and persists an immutable receipt.
- TenantDirectory does not accept a receipt object from a caller. It retrieves the receipt from the canonical pooled `ORCHESTRATOR_LEDGER` Durable Object instance selected by `idFromName("platform-task-admission-global-v1")`, using the exact transition ID. Scheduler Task admission/reconciliation and membership fence/receipt operations must use this same pooled instance; tenant/project isolation is enforced by Ledger authorization checks and tenant-scoped records, not by per-tenant Durable Object IDs.
- TenantDirectory verifies every receipt field against the durable intent before atomically recording an immutable finalization and changing the membership from `suspended` to `revoked`.

TenantDirectory and Ledger are separate Durable Objects. There is no shared ACID transaction and no claim of distributed serializability. Receipt authenticity currently derives from the trusted internal Durable Object binding and Ledger-owned append-only storage, not from a separate cryptographic signature over the receipt.

## Transition assertion

TenantDirectory uses these dedicated runtime bindings:

- `TENANT_AUTHORIZATION_TRANSITION_SIGNING_KEY_ID`
- `TENANT_AUTHORIZATION_TRANSITION_SIGNING_PRIVATE_KEY_PKCS8_B64URL`

The private key must be an Ed25519 PKCS#8 key. The code accepts the canonical base64url encoding of the 48-byte PKCS#8 representation and never reads key material from request fields. The decoded byte buffer is zeroed after import. No key is committed, generated for deployment, or provisioned by this change.

The Ledger verifier uses `TENANT_AUTHORIZATION_TRANSITION_PUBLIC_KEYS`. Each registry entry has exactly these fields:

- `notAfter`: inclusive end of the key's Unix-time validity interval in seconds
- `notBefore`: beginning of the key's validity interval in seconds
- `publicKey`: canonical base64url raw Ed25519 public key
- `purpose`: `tenant-authorization-transition`
- `status`: `ACTIVE`

The signed token has the form `t1.<kid>.<canonical-claims>.<signature>`. Claims are restricted to the exact allowlist enforced by `orchestrator-authorization-transition.js`; token lifetime is at most 60 seconds and verifier clock skew is at most five seconds.

## Durable protocol and retry semantics

1. TenantDirectory verifies the tenant-scoped administrative assertion.
2. In one local storage transaction, it suspends the membership, advances its membership version and authorization epoch, disables applicable project policies, and persists the immutable `PENDING` intent.
3. After the local transaction commits, TenantDirectory signs the exact transition claims.
4. Ledger verifies the signed assertion and atomically persists the authorization fence, invalidates the Reviewer leases in its current revocation scope, and writes one immutable receipt.
5. TenantDirectory retrieves that receipt through the same pooled Ledger namespace and canonical instance ID. It checks transition ID, tenant, principal, membership ID, prior and next membership versions, prior and next authorization epochs, receipt ID, key ID, digest, commit time, and fenced lease count against the durable intent.
6. In one local transaction, TenantDirectory changes the membership projection to `revoked`, writes an immutable finalization record, appends an audit event, and reads back the persisted state.
7. Repeating finalization returns the existing verified finalization. A bounded keyset-paged reconciler scans unfinalized intents (1–50 per call) and returns a `nextCursor`; callers can advance past permanently pending or failed rows so they cannot starve newer finalizable intents. An absent Ledger receipt leaves the membership suspended and pending; an exact receipt completes finalization; mismatches fail closed.

The intent table remains append-only and retains its `PENDING` state. Terminal state is represented by a separate append-only finalization table rather than mutating the original intent. A crash after the Ledger commit but before local finalization is recoverable by the reconciler. A crash before the Ledger commit leaves the membership suspended until a later retry commits the fence.

A timeout or signing failure is not proof that the Ledger fence was applied. A pending intent is never reported as a completed revocation.

## Key custody and rotation boundaries

The following are deployment prerequisites, not actions performed by this branch:

- An operator-controlled custody process must provision the TenantDirectory private key and the matching Ledger public-key registry entry.
- Key ID, validity interval, status, and purpose must match across the two environments.
- Key rotation must preserve verification of valid in-flight assertions during the chosen bounded overlap; retiring a key must not silently invalidate a committed Ledger receipt.
- No default, embedded, or test key may be used in a deployed environment.
- Missing, expired, wrong-purpose, malformed, or mismatched key material must fail closed.

No signing key was provisioned or rotated. The owner has not authorized secret provisioning, Worker route activation, Staging mutation, Production changes, or deployment.

## Explicitly not implemented

- A Worker-level orchestration route that automatically invokes TenantDirectory, Ledger, and TenantDirectory finalization in one request lifecycle.
- A separately cryptographically signed Ledger receipt. The current receipt lookup is authenticated by the internal Durable Object binding and Ledger's immutable storage boundary.
- Complete revocation of execution-start permits, Task Leases, execution-start reservations, and already-issued execution receipts. The current implementation must not be described as global immediate revocation.
- Initial projection reconciliation for every legacy membership and every reactivation path.
- Live Staging or Production verification.

## Required hostile tests before integration

- Missing or malformed private key: pending intent persists, no unsigned token is returned.
- Wrong key ID, wrong purpose, expired key, malformed PKCS#8, and invalid signature: Ledger rejects.
- Same transition ID and unchanged business claims with renewed `jti`/`iat`/`exp`: one immutable receipt is replayed.
- Same transition ID with changed tenant, principal, membership, version, or epoch: conflict.
- Same JTI with a different transition ID or business payload: conflict.
- Missing Ledger receipt: TenantDirectory remains suspended and pending.
- Receipt with any mismatched field: TenantDirectory refuses finalization.
- Lost response after Ledger commit, retry after assertion expiry, process restart, and duplicate concurrent retries: no duplicate fence and no false finalization.
- Crash after Ledger commit but before TenantDirectory finalization: bounded reconciliation completes from the exact immutable receipt.
- Finalization record update, delete, or replacement: rejected by database integrity guards.
- Revocation races against every authorization surface covered by the final approved policy.
