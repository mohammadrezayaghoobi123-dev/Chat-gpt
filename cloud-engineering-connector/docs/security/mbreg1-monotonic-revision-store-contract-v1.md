# MBREG1 Monotonic Revision Store Contract v1

Status: provider-neutral interface contract; the B verifier now requires an injected store. No persistent B production store is supplied by this PR.

## Atomic operation

A store exposes one operation:

`acceptRevision({ revision, payloadDigest }) -> { outcome }`

- `revision`: positive safe integer from the already authenticated MBREG1 envelope.
- `payloadDigest`: lowercase SHA-256 hex digest of the exact canonical signed payload bytes.
- The backend MUST provide one linearizable atomic compare-and-advance operation. A read followed by a separate write is non-conforming.
- The backend MUST durably commit before returning `ACCEPTED` or `IDEMPOTENT`.
- Storage unavailability, timeout, transaction conflict not safely resolved, or durability uncertainty MUST fail closed; callers MUST NOT continue to key resolution or authorization.

## Required outcomes

| Current state | Candidate | Outcome | State change |
|---|---|---|---|
| absent | any valid revision/digest | `ACCEPTED` | initialize |
| revision N | revision greater than N | `ACCEPTED` | advance |
| revision N | revision lower than N | `ROLLBACK_REJECTED` | none |
| revision N + digest D | same N + same D | `IDEMPOTENT` | none |
| revision N + digest D | same N + different digest | `EQUIVOCATION_REJECTED` | none |

Rejected outcomes are security decisions, not transient success. The caller must not treat them as accepted snapshots.

## Security and implementation requirements

1. Compare revision and digest and commit the new floor in a single atomic transaction/primitive.
2. Concurrent calls must be linearizable; no lower revision may overwrite a higher revision.
3. State must survive process restart and documented failover without silently resetting to absent.
4. Any loss, corruption, stale replica, or uncertainty about the floor must fail closed.
5. The storage authority and threat model must be explicit. A database on the same host/filesystem is not independent anti-rollback protection against an attacker able to restore that host or database.
6. In-memory implementations are conformance-test doubles only.
7. Do not infer production safety from interface conformance. Production acceptance requires independent protection, durability, failover, backup/restore, and adversarial rollback evidence.

## Current B-side verifier binding\n\n`createAuthenticatedRegistryVerifier` now requires an injected object implementing `acceptRevision`. After MBREG1 canonical parsing, freshness checks, and root Ed25519 verification, the verifier computes SHA-256 over the exact canonical payload bytes and submits `{ revision, payloadDigest }` to the store. Only `ACCEPTED` and `IDEMPOTENT` proceed to snapshot branding and key resolution. Rollback, equivocation, malformed store results, and store exceptions fail closed.\n\nThe tests use an in-memory store solely as a conformance double. No Cloudflare Durable Object, database, external monotonic authority, persistence, or failover implementation is included.\n\n## Integration boundary

The MBREG1 signature and freshness checks run before this operation. Only `ACCEPTED` and `IDEMPOTENT` may proceed to authenticated key resolution. `ROLLBACK_REJECTED`, `EQUIVOCATION_REJECTED`, invalid outcomes, and storage errors stop processing. This contract does not authorize MBTG1 claims, bind Ledger rows, verify GitHub OIDC, consume one-time claims, or authorize workflows.
