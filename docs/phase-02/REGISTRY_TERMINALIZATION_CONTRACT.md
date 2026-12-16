# Registry Terminalization Contract — Phase 02

**Status:** PARTIALLY_VERIFIED; target terminalization contract is NOT IMPLEMENTED.  
**Inspected source baseline:** Chat-gpt PR #706 head `d2475e6d2bc2573cf324f2d2c43f273bd490ea07`.

## 1. Current producer/consumer facts

| Boundary | Current source | Observed behavior | Evidence status |
|---|---|---|---|
| Ledger terminal read | `cloud-engineering-connector/orchestrator-ledger.js::getTerminalTaskReceipt` | Reconstructs a v2 receipt payload from mutable Task row, Admission Receipt, and Completion Review records; returns a digest, but no independently persisted signed Ledger Terminal Receipt row/event | VERIFIED |
| Directory admission reservation | `identity/tenant-directory.js::getRegistryAdmissionReservation` | Reads append-only reservation data and verifies its Ed25519 reservation assertion; binds admission/task/tenant/project/operation/claim generation/linkage digest | VERIFIED for admission reservation only |
| Directory operation status | `identity/tenant-directory.js::getRegistryOperationReceipt` | Hardcodes `terminal: false` and `sourceLedgerReceiptDigest: null`; validates acceptance/root/outbox/event/audit and current lock | VERIFIED |
| Adapter | `identity/tenant-directory-adapter.js::getHistoricalReservationProof` | Exposes historical admission proof read; it is not a terminal ACK | VERIFIED |
| Registry consumer | `tenant-registry.js::resolvePermitAdmission` | Calls Ledger `getTerminalTaskReceipt`, then Directory `getRegistryOperationReceipt`; does not call historical proof adapter or a distinct Terminal ACK API | VERIFIED |
| Lock release | `tenant-registry.js::resolvePermitAdmission` | Writes resolution event + change receipt, then deletes exact lock in one local `transactionSync` | VERIFIED local atomicity |

## 2. Mandatory invariant

`SCOPE_LOCK_RELEASED` implies all of:

1. Independently verifiable signed Ledger Terminal Receipt.
2. Distinct Directory Terminal ACK that verifies the exact Ledger receipt digest.
3. TenantRegistry resolution receipt/event bound to tenant, project, operation, task, admission, claim generation, fencing token, and event revision.
4. Atomic local Registry transaction that persists resolution evidence and deletes only the exact active lock.
5. No unresolved conflicting terminal attestations.

A Task state, Admission Receipt, Outbox delivery state, Directory operation status, or historical reservation proof is insufficient by itself.

## 3. Current disposition

The current production path is fail-closed against the real Directory implementation because it reports `terminal: false`. However, TenantRegistry's consumer contract accepts a legacy Directory status object with `terminal: true`, `ACKNOWLEDGED`, revision >= 2, and a matching unsigned digest. Existing positive tests inject such an object. This does not prove a signed Directory ACK.

Phase 02 adds a RED-first regression test to expose this consumer/producer proof gap. It is intentionally not represented as a passing implementation.

## 4. Target contract

The intended sequence is:

`Independent Evidence` → `Signed Ledger Terminal Receipt` → `Signed/Authenticated Directory Terminal ACK` → `TenantRegistry Resolution` → `Atomic Scope Lock Release`.

The exact wire schema, issuer identities, signing-key ownership, key rotation/revocation rules, and verifier deployment boundary remain unassigned until the existing security architecture establishes an approved independent issuer. No new cryptographic scheme is selected here.

## 5. Forbidden shortcuts

- Do not infer a terminal ACK from HTTP success, outbox state, generic operation status, or historical reservation proof.
- Do not reconstruct a signed terminal receipt from mutable Task state.
- Do not treat a digest as a signature or as independent evidence.
- Do not release a lock for FAILED/CANCELLED without policy-approved, independently verified no-effect or compensation evidence.
- Do not claim cross-service ACID or exactly-once execution. Use durable local transactions, idempotent delivery, and reconciliation.

## 6. Compatibility

Current public methods remain unchanged in this phase. A future versioned terminal receipt/ACK contract requires explicit producer and consumer migration, dual-read/write window if safe, exact-SHA conformance, and rollback design. No silent v1/v2 semantic change is authorized.
