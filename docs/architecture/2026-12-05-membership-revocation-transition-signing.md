# Membership Revocation Transition Signing Contract

## Status

Implementation contract for the TenantDirectory-to-Ledger revocation hand-off. The current branch implements signed transition issuance and Ledger idempotency across assertion renewal. It does not implement receipt authentication, finalization, or end-to-end orchestration.

## Trust boundaries

- TenantDirectory is the authority for the tenant membership record and the durable revocation intent.
- TenantDirectory commits `REVOCATION_PENDING` before producing a transition assertion.
- Ledger accepts a transition only after verifying an Ed25519 assertion against its configured public-key registry.
- Ledger's fence transaction is the linearization point for Ledger-owned authorization writes.
- TenantDirectory must not mark the membership `revoked` based on a caller-supplied receipt object. A separately authenticated Ledger receipt and a durable finalization protocol are still required.

TenantDirectory and Ledger are separate Durable Objects. There is no shared ACID transaction and no claim of distributed serializability.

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

The signed token has the form `t1.<kid>.<canonical-claims>.<signature>`. Claims are restricted to the exact allowlist enforced by `orchestrator-authorization-transition.js`; the token lifetime is at most 60 seconds and verifier clock skew is at most five seconds.

## Durable intent and retry semantics

1. TenantDirectory verifies the tenant-scoped administrative assertion.
2. In one local storage transaction, it suspends the membership, advances its membership version and authorization epoch, disables applicable project policies, and persists the immutable `PENDING` intent.
3. After the local transaction commits, TenantDirectory signs the exact transition claims.
4. If signing configuration is absent or invalid, the method fails closed but does not roll back the committed pending intent. A retry with the same transition ID and scope can produce a fresh short-lived assertion after signing configuration becomes available.
5. Every reissued assertion may have a new `jti`, `iat`, `exp`, or signing `kid`. Ledger idempotency therefore hashes the immutable business claims while excluding only those four transient signature metadata fields. The transition ID, tenant, principal, membership ID, and exact before/after versions and epochs remain digest-bound.
6. Reuse of a transition ID with altered business claims remains a conflict. Reuse of a JTI for a different business transition also remains a conflict.

A timeout or signing failure is not proof that the Ledger fence was applied. The durable state remains pending until a separately authenticated reconciliation/finalization step exists.

## Key custody and rotation boundaries

The following are deployment prerequisites, not actions performed by this branch:

- An operator-controlled custody process must provision the TenantDirectory private key and the matching Ledger public-key registry entry.
- Key ID, validity interval, status, and purpose must match across the two environments.
- Key rotation must preserve verification of valid in-flight assertions during the chosen bounded overlap; retiring a key must not silently invalidate a committed Ledger receipt.
- No default, embedded, or test key may be used in a deployed environment.
- Missing, expired, wrong-purpose, malformed, or mismatched key material must fail closed.

The owner has not authorized secret provisioning or key rotation in this work.

## Explicitly not implemented

- A Worker-level orchestration route that invokes TenantDirectory, Ledger, and TenantDirectory finalization.
- A cryptographically verifiable Ledger receipt, receipt lookup bound to the exact transition digest, or TenantDirectory finalization method.
- Crash-safe `PENDING → LEDGER_COMMITTED → REVOKED` reconciliation.
- Fencing of all execution-start permits, Task Leases, and execution-start reservations/receipts. Current Ledger revocation fencing must not be described as global immediate revocation.
- Live Staging or Production verification.

## Required hostile tests before integration

- Missing or malformed private key: pending intent persists, no unsigned token is returned.
- Wrong key ID, wrong purpose, expired key, malformed PKCS#8, and invalid signature: Ledger rejects.
- Same transition ID and unchanged business claims with renewed `jti`/`iat`/`exp`: one immutable receipt is replayed.
- Same transition ID with changed tenant, principal, membership, version, or epoch: conflict.
- Same JTI with a different transition ID or business payload: conflict.
- Lost response after Ledger commit, retry after assertion expiry, process restart, and duplicate concurrent retries: no duplicate fence and no false finalization.
- Receipt forgery and stale receipt replay: TenantDirectory remains pending.
- Revocation races against every authorization surface covered by the final approved policy.
# Membership Revocation Transition Signing Contract

## Status

Implementation contract for the TenantDirectory-to-Ledger revocation hand-off. The current branch implements signed transition issuance and Ledger idempotency across assertion renewal. It does not implement receipt authentication, finalization, or end-to-end orchestration.

## Trust boundaries

- TenantDirectory is the authority for the tenant membership record and the durable revocation intent.
- TenantDirectory commits `REVOCATION_PENDING` before producing a transition assertion.
- Ledger accepts a transition only after verifying an Ed25519 assertion against its configured public-key registry.
- Ledger's fence transaction is the linearization point for Ledger-owned authorization writes.
- TenantDirectory must not mark the membership `revoked` based on a caller-supplied receipt object. A separately authenticated Ledger receipt and a durable finalization protocol are still required.

TenantDirectory and Ledger are separate Durable Objects. There is no shared ACID transaction and no claim of distributed serializability.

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

The signed token has the form `t1.<kid>.<canonical-claims>.<signature>`. Claims are restricted to the exact allowlist enforced by `orchestrator-authorization-transition.js`; the token lifetime is at most 60 seconds and verifier clock skew is at most five seconds.

## Durable intent and retry semantics

1. TenantDirectory verifies the tenant-scoped administrative assertion.
2. In one local storage transaction, it suspends the membership, advances its membership version and authorization epoch, disables applicable project policies, and persists the immutable `PENDING` intent.
3. After the local transaction commits, TenantDirectory signs the exact transition claims.
4. If signing configuration is absent or invalid, the method fails closed but does not roll back the committed pending intent. A retry with the same transition ID and scope can produce a fresh short-lived assertion after signing configuration becomes available.
5. Every reissued assertion may have a new `jti`, `iat`, `exp`, or signing `kid`. Ledger idempotency therefore hashes the immutable business claims while excluding only those four transient signature metadata fields. The transition ID, tenant, principal, membership ID, and exact before/after versions and epochs remain digest-bound.
6. Reuse of a transition ID with altered business claims remains a conflict. Reuse of a JTI for a different business transition also remains a conflict.

A timeout or signing failure is not proof that the Ledger fence was applied. The durable state remains pending until a separately authenticated reconciliation/finalization step exists.

## Key custody and rotation boundaries

The following are deployment prerequisites, not actions performed by this branch:

- An operator-controlled custody process must provision the TenantDirectory private key and the matching Ledger public-key registry entry.
- Key ID, validity interval, status, and purpose must match across the two environments.
- Key rotation must preserve verification of valid in-flight assertions during the chosen bounded overlap; retiring a key must not silently invalidate a committed Ledger receipt.
- No default, embedded, or test key may be used in a deployed environment.
- Missing, expired, wrong-purpose, malformed, or mismatched key material must fail closed.

The owner has not authorized secret provisioning or key rotation in this work.

## Explicitly not implemented

- A Worker-level orchestration route that invokes TenantDirectory, Ledger, and TenantDirectory finalization.
- A cryptographically verifiable Ledger receipt, receipt lookup bound to the exact transition digest, or TenantDirectory finalization method.
- Crash-safe `PENDING → LEDGER_COMMITTED → REVOKED` reconciliation.
- Fencing of all execution-start permits, Task Leases, and execution-start reservations/receipts. Current Ledger revocation fencing must not be described as global immediate revocation.
- Live Staging or Production verification.

## Required hostile tests before integration

- Missing or malformed private key: pending intent persists, no unsigned token is returned.
- Wrong key ID, wrong purpose, expired key, malformed PKCS#8, and invalid signature: Ledger rejects.
- Same transition ID and unchanged business claims with renewed `jti`/`iat`/`exp`: one immutable receipt is replayed.
- Same transition ID with changed tenant, principal, membership, version, or epoch: conflict.
- Same JTI with a different transition ID or business payload: conflict.
- Lost response after Ledger commit, retry after assertion expiry, process restart, and duplicate concurrent retries: no duplicate fence and no false finalization.
- Receipt forgery and stale receipt replay: TenantDirectory remains pending.
- Revocation races against every authorization surface covered by the final approved policy.
