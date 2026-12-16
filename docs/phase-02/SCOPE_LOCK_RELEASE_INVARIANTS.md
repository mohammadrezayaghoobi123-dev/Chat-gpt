# Scope Lock Release Invariants — Phase 02

**Status:** Local atomicity VERIFIED; proof-quorum enforcement PARTIALLY_VERIFIED / INCOMPLETE.

## 1. Existing local guarantee

At Chat-gpt SHA `d2475e6d2bc2573cf324f2d2c43f273bd490ea07`, `TenantRegistry.resolvePermitAdmission`:
1. reads and validates the admission root and current lock;
2. reads Ledger terminal projection;
3. reads Directory operation receipt;
4. validates state, scope, attempt, event revision, and matching Ledger digest;
5. in one `transactionSync`, re-reads root/lock, writes resolution event and immutable change receipt, deletes only the exact matching lock, and checks no matching lock remains.

This proves local transaction ordering and rollback boundary in the code, not cross-service atomicity.

## 2. Database guard limitation

The Scope Lock release trigger requires a matching Registry resolution event and change receipt. The trigger does not independently verify Ledger or Directory cryptographic signatures. Those proofs must be enforced by the trusted resolver before the transaction.

## 3. Proof gap

The Ledger receipt is currently a reconstructed v2 digest projection, not a signed immutable terminal receipt. The Directory operation receipt hardcodes terminal false and null source digest. The positive Registry test uses injected fake Ledger and Directory objects, including a fabricated `terminal: true` status. This is not a real producer/consumer conformance test.

## 4. Mandatory release predicate

`RELEASE = VALID_SIGNED_LEDGER_TERMINAL_RECEIPT ∧ VALID_DIRECTORY_TERMINAL_ACK ∧ EXACT_SCOPE_AND_FENCING_BINDING ∧ NO_CONFLICT ∧ ATOMIC_REGISTRY_COMMIT`.

If any term is missing, false, stale, ambiguous, or unverifiable, return unresolved/hold and retain the lock.

## 5. Regression test

A RED-first test was added on the Phase 02 branch to prove that a legacy terminal status without a distinct ACK must not release the lock. It is expected to expose the current resolver gap; its CI result must be read from the exact Phase 02 head. It is not a passing test at authoring time.
