# Directory Terminal ACK Specification — Phase 02

**Status:** UNIMPLEMENTED.  
**Inspected baseline:** TenantDirectory at `d2475e6d2bc2573cf324f2d2c43f273bd490ea07`.

## 1. Current behavior

- `getRegistryOperationReceipt` verifies acceptance/root/outbox/event/audit consistency and the active scope lock.
- Its output explicitly sets `terminal: false` and `sourceLedgerReceiptDigest: null`.
- `getRegistryAdmissionReservation` verifies an immutable admission reservation assertion, including tenant/project/task/operation, claim generation, and linkage digest.
- The adapter method `getHistoricalReservationProof` exposes that admission proof to callers.
- Neither method creates or verifies a Directory terminal acknowledgement of a Ledger terminal receipt.

Historical reservation proof establishes admission linkage only. It is not terminal evidence and is not an ACK.

## 2. Required ACK binding

A future ACK must bind:

- unique ACK ID and schema version;
- Directory issuer identity and approved signing/authentication metadata;
- Ledger receipt ID and canonical digest;
- operation, task, tenant, project, admission IDs;
- claim ID/request ID, claim generation/fencing token, reservation ID and linkage digest;
- exact source event ID and event revision;
- idempotency key and delivery/inbox identity;
- ACK timestamp and durable sequence;
- verifier key ID/policy version/signature where the trust architecture requires it.

## 3. Acceptance rules

Directory must validate the Ledger Terminal Receipt before ACK issuance. It must persist an inbox/dedup record, terminal event, and immutable ACK in one local transaction. Duplicate byte-identical receipt delivery is idempotent. Conflicting digest, scope substitution, stale fencing generation, unknown key, revoked key, invalid signature, or out-of-order revision is rejected and retained for reconciliation.

## 4. Forbidden evidence

An ACK must not be inferred from HTTP 2xx, outbox attempt, generic operation state, `ACKNOWLEDGED` delivery flag alone, historical reservation proof, or a terminal-looking event with no receipt binding.

## 5. Current compatibility

Do not alter `getRegistryOperationReceipt` to claim terminality. Add a distinct versioned terminal-ACK read/verification contract only after the Ledger receipt schema and issuer are approved. No terminal ACK table, migration, issuer, or consumer implementation is asserted to exist in this baseline.
