# Distributed Recovery Design — Phase 02

**Status:** Existing local outbox/claim mechanisms VERIFIED in part; terminal receipt/ACK recovery UNIMPLEMENTED.

## 1. Observed architecture

- TenantDirectory stores Registry operation roots, attempts, outbox rows, claim events, acceptance events, audit events, and immutable admission reservation records.
- Directory outbox claims use claim request identity, principal, assertion JTI, generation, and lease deadline.
- Reserved admission state prevents unsafe outbox mutation/reclaim in the covered path; expiry requires reconciliation rather than silently changing the reservation.
- Ledger Task Admission writes Task, Admission Receipt, Claim Candidate, and Outbox in a local transaction.
- TenantRegistry resolution writes its resolution event and change receipt and deletes the exact Scope Lock in one local transaction.
- No shared ACID transaction spans Ledger, Directory, and TenantRegistry.

## 2. Required future recovery mechanics

1. Ledger terminalization transaction: Task terminal state + immutable signed receipt + terminal event + durable Directory outbox + claim/fence invalidation.
2. Directory transaction: durable inbox dedup + signature verification result + terminal event + immutable ACK + Registry/reconciliation outbox.
3. Registry transaction: exact proof re-verification, root/lock re-read, resolution event/receipt, exact lock deletion.
4. Reconciliation: compare durable event/receipt identities and digests, classify missing/duplicate/conflicting delivery, and retry only idempotent operations.

## 3. Failure matrix

| Failure point | Required result |
|---|---|
| Before Ledger transaction commit | No receipt/event/outbox visible; lock remains |
| After Ledger commit, before delivery | Durable outbox retries same receipt |
| Directory receives duplicate | Same ACK identity/result for byte-identical input |
| Directory rejects signature/scope | No ACK; durable rejection/hold evidence |
| After Directory commit, before response | Retry returns same ACK |
| Registry fails before commit | No resolution or lock deletion |
| Registry commits, response lost | Re-query returns same resolution receipt; no second release |
| Worker claim expires/reclaimed | Old generation cannot issue receipt or ACK |
| Process restart with incomplete proof | Remain pending/recovery-required; never auto-complete |

## 4. Limits

This design does not assert current terminal inbox/ACK tables, a terminal Ledger outbox, independent external evidence collection, or end-to-end restart recovery. Those are implementation requirements and require exact-SHA tests once implemented.
