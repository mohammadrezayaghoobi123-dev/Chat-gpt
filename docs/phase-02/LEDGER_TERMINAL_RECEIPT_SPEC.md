# Ledger Terminal Receipt Specification — Phase 02

**Status:** UNIMPLEMENTED / BLOCKED on independent evidence issuer and trust-boundary design.  
**Inspected baseline:** `orchestrator-ledger.js` at `d2475e6d2bc2573cf324f2d2c43f273bd490ea07`.

## 1. Current behavior

`getTerminalTaskReceipt({taskId, tenantId, projectId})` reads `orchestrator_tasks`, `orchestrator_task_admission_receipts`, and for COMPLETED tasks the Completion Review request/receipt and reviewer provenance. It validates consistency and computes a canonical payload digest. The method does not persist a separate immutable terminal-receipt row or append-only terminal event, and it does not attach a dedicated Ledger terminal signature.

**Conclusion:** current result is a validated projection of stored records, not an independently identifiable signed Ledger Terminal Receipt.

## 2. Required receipt fields

A future receipt schema must bind at least:

- receipt schema/version and unique receipt ID;
- Ledger issuer/service identity;
- operation ID and Registry linkage digest;
- task ID, tenant ID, project ID;
- admission ID and immutable Admission Receipt digest;
- claim ID/request ID, claim generation, fencing token, lease generation;
- terminal state and effect disposition;
- evidence-set digest and evidence-policy snapshot ID/version/digest;
- source event ID and aggregate revision;
- issued-at timestamp and monotonic/durable sequence;
- signing key ID, key-policy version, signature algorithm identifier;
- canonical payload digest and signature.

The fields above are a requirements list, not an approved wire schema. Exact names/types and version are pending protocol review.

## 3. Issuance preconditions

1. Current claim/fencing generation is re-read inside the same Ledger transaction that terminalizes the Task.
2. Required independent evidence is available and policy-valid.
3. Missing evidence maps to UNKNOWN; valid contradiction maps to DISPUTED.
4. Reviewer/completion-review evidence is not silently promoted to an independent external-effect witness.
5. Terminal state, immutable receipt, append-only event, Directory outbox intent, and lease/fence invalidation commit atomically in Ledger's local database.
6. Duplicate issuance with identical canonical inputs returns the same receipt identity; conflicting terminal outcomes are rejected and escalated.

## 4. Cryptographic and key policy

No new signer or key is invented in this specification. Existing admission-grant, Directory reservation, and completion-review identities have narrower purposes. The current source inventory did not establish a deployed read-only independent effect verifier or a dedicated terminal-receipt issuer.

Before implementation, identify the approved signer, key custody, key versioning, revocation source, rotation overlap, verifier runtime, operator separation, and audit evidence. If no approved signer exists, remain BLOCKED.

## 5. Verification requirements

Verifier must reject wrong issuer/purpose, unknown/revoked key, malformed canonical serialization, invalid signature, cross-tenant/project/task/operation replay, stale claim generation, mismatched linkage digest, conflicting terminal receipts, and unsupported schema versions.

## 6. Persistence and immutability

Use an append-only receipt table and event with database-enforced update/delete/replace protection consistent with existing Ledger patterns. A digest over mutable Task state is not a substitute. Retention and key-revocation policy must preserve verifiability without treating revoked keys as currently trusted for new issuance.

## 7. Rollback

Do not delete or rewrite issued receipts. Roll back by disabling new protocol issuance through a versioned feature gate, retaining read/verification support for already issued receipts according to the approved key policy, and leaving Registry locks held where proof cannot be verified.
