# Registry Terminalization State Machine — Phase 02

**Status:** Proposed target model; not implemented as a complete cross-service state machine.

## 1. Target states

| State | Meaning | Durable authority |
|---|---|---|
| PREPARED | Registry admission root exists | TenantRegistry |
| CLAIMED | Current claim/fencing generation established | Ledger + Directory claim event |
| TERMINAL_EVIDENCE_PENDING | Task may be terminal, evidence unresolved | Ledger |
| TERMINAL_RECEIPT_ISSUED | Valid signed Ledger receipt persisted | Ledger |
| DIRECTORY_ACK_PENDING | Ledger receipt durably queued/delivered | Ledger outbox |
| DIRECTORY_ACKNOWLEDGED | Directory verified and durably ACKed exact receipt | Directory inbox + ACK |
| REGISTRY_RESOLVED | Registry resolution event/receipt committed | TenantRegistry |
| SCOPE_LOCK_RELEASED | Exact lock deleted in same Registry transaction | TenantRegistry |
| REJECTED | Invalid, conflicting, stale, or unauthorized proof | Owning service |
| RECOVERY_REQUIRED | Delivery/persistence outcome uncertain | Reconciliation owner |

## 2. Transition constraints

- PREPARED → CLAIMED requires a valid claim and monotonic generation.
- CLAIMED → TERMINAL_EVIDENCE_PENDING requires current claim ownership.
- TERMINAL_EVIDENCE_PENDING → TERMINAL_RECEIPT_ISSUED requires policy-valid independent evidence and atomic Ledger persistence.
- TERMINAL_RECEIPT_ISSUED → DIRECTORY_ACK_PENDING requires a durable outbox record in the same Ledger transaction.
- DIRECTORY_ACK_PENDING → DIRECTORY_ACKNOWLEDGED requires Directory validation, inbox deduplication, and immutable ACK commit.
- DIRECTORY_ACKNOWLEDGED → REGISTRY_RESOLVED requires both independently verified proofs and exact root/claim/revision binding.
- REGISTRY_RESOLVED → SCOPE_LOCK_RELEASED is one local Registry transaction, never a separate best-effort delete.
- Any invalid/conflicting proof → REJECTED or RECOVERY_REQUIRED; never advance by timeout.

## 3. Forbidden transitions

- Lease expiry → terminal success.
- Task COMPLETED → Registry resolution without signed terminal receipt and Directory ACK.
- Outbox SENT/ACKNOWLEDGED status → Directory ACK without immutable ACK record.
- Historical reservation proof → terminal proof.
- UNKNOWN or DISPUTED → successful resolution.
- Stale worker generation → receipt issuance or lock release.

## 4. Crash recovery

After every durable boundary, replay must be idempotent. A crash before local commit leaves the prior state; a crash after commit allows lookup/replay of the exact receipt/event. Cross-service delivery is at-least-once, with durable inbox/outbox dedup and reconciliation. Never claim distributed ACID or exactly-once effects.
