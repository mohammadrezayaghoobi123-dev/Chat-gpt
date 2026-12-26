# Independent Validation Authority — Ed25519 Receipt Contract v1

**Status:** implementation foundation only; end-to-end release path remains blocked  
**Parent baseline:** PR #705 exact head `1729d16f6370aab5667eef9b63cc3b7ab9beb69d`  
**Branch:** `feature/independent-validation-authority-ed25519-20261218`

## 1. Decision

Use an independent Validation Authority as the only issuer of quarantine-release Validation Receipts. Use Ed25519 asymmetric signatures. The Authority holds the private signing key; Ledger receives public verification keys only.

The Owner, Scheduler, Worker, Tenant Directory, and Directory Signer MUST NOT issue Validation Receipts. The Scheduler MUST NOT advance a task from VALIDATING to READY. The Ledger is the only component allowed to consume a receipt and commit VALIDATING to READY.

## 2. State boundary

The required sequence is:

1. Owner release: QUARANTINED → VALIDATING; invalidate the previous execution Lease and increment its generation.
2. Independent validation: collect authoritative, immutable evidence and re-check current admission, tenant/project membership, Registry state, and artifact integrity.
3. Ledger receipt acceptance: verify the signature and exact Task scope; atomically consume the receipt JTI, record the immutable receipt, append the audit event, transition VALIDATING → READY, and enqueue a validation-completed Outbox event.
4. Scheduler: independently consume the validation-completed event and schedule only a Task that Ledger still reports as READY. Scheduler performs READY → SCHEDULED through its own authorized path.
5. Execution Permit issuance remains downstream of SCHEDULED and all existing admission/lease fences.

No Task in VALIDATING becomes claimable. No Validation Receipt directly grants a Worker Lease or Execution Permit.

## 3. Receipt claims

The v1 signed payload is canonical JSON with an exact, closed claim set:

- `v`: protocol version 1
- `iss`: `master-brain-validation-authority`
- `aud`: `orchestrator-ledger`
- `purpose`: `quarantine-release-validation`
- `env`: environment
- `taskId`, `tenantId`, `projectId`
- `taskVersion`: exact Task version after Owner release
- `leaseGeneration`: current invalidated Lease generation
- `evidenceDigest`: SHA-256 digest of the canonical evidence bundle
- `registryRevision`, `membershipRevision`: exact authoritative revisions checked
- `result`: only `VALID`
- `iat`, `exp`: issue and expiry seconds; maximum lifetime 60 seconds
- `jti`: 192-bit random, one-time identifier

The token envelope is `v1.<kid>.<base64url-canonical-claims>.<base64url-signature>`. Signature length is exactly 64 bytes. Payloads are size-bounded and non-canonical JSON is rejected.

## 4. Key lifecycle and anti-rollback

- Ed25519 private material MUST exist only in the independently administered Validation Authority secret boundary.
- Ledger receives public CryptoKeys only. Private keys MUST NOT be included in Ledger bindings, Worker configuration, repository files, test fixtures committed to the repository, logs, or receipts.
- Key IDs use a constrained identifier. At most the active key and one verify-only predecessor are accepted during rotation.
- Key policy is exactly `activeKid`, positive monotonic `revision`, and `verifyOnlyUntil`.
- The receipt verifier validates the policy shape and revision. Ledger MUST persist a high-water mark for the accepted policy revision and reject any lower revision. A valid signature under a rolled-back key policy is not sufficient.
- Rotation requires an auditable increase in policy revision. A predecessor is accepted only until its explicit grace deadline. Revoked or unknown keys fail closed.
- The current crypto helper does not itself persist anti-rollback state; that is a Ledger responsibility and remains unimplemented.

## 5. Ledger atomicity contract

The future Ledger RPC must derive trusted time from the Ledger clock, not from caller input. Before mutation it verifies the signature against the current public keyset and current key policy. Inside one `transactionSync` transaction it must:

1. Re-read Task and Lease rows by exact task/tenant/project scope.
2. Require Task state VALIDATING and exact Task version.
3. Require the exact current Lease generation; no active Worker Lease may be restored by validation.
4. Re-check the immutable Admission Receipt and the authoritative Registry/Membership revisions represented by the validation evidence.
5. Enforce the persisted key-policy revision high-water mark.
6. Insert the JTI into a table with a UNIQUE/PRIMARY KEY constraint. A duplicate JTI is a hard replay rejection.
7. Insert an immutable Validation Receipt record.
8. Transition Task VALIDATING → READY with a compare-and-swap on state and version.
9. Append a hash-chained audit event and enqueue a unique validation-completed Outbox event.
10. Read back the committed Task/receipt/outbox rows and verify exact values before returning success.

Any failure must leave Task, receipt, audit, Outbox, and JTI consumption unchanged through transaction rollback. A deterministic replay of the exact accepted request may return the stored result without reapplying state changes; conflicting reuse must fail.

## 6. Required evidence and current blockers

A signature proves who signed a claim, not that the claim is true. The Validation Authority must not issue `VALID` until each source is independently authoritative and retrievable:

- Admission: current immutable Admission Receipt and exact task/admission digest.
- Membership: current Tenant Directory membership status and revision, including revocation race protection.
- Registry: current Registry lifecycle/revision and any required reservation/terminalization facts.
- Artifact integrity: a separate Artifact Verifier receipt, not a worker-supplied digest.
- Task/Lease: current Ledger snapshot including Task version and Lease generation.
- Evidence bundle: canonical, complete, immutable, bounded, and digest-reproducible.

The source audit for this baseline found no independent Validation Authority, no Artifact Verifier receipt API/store, and no Scheduler consumer for a validation-completed event. Those are explicit implementation blockers. Do not invent evidence, treat TenantDirectory membership as artifact integrity, or treat a signed digest as proof of the underlying artifact.

## 7. Required negative and concurrency tests

- Missing, malformed, unknown, revoked, or wrong-algorithm key.
- Signature tampering and non-canonical payload.
- Wrong issuer, audience, purpose, environment, task, tenant, or project.
- Stale Task version or Lease generation.
- Changed evidence digest, Registry revision, or Membership revision.
- Expired/future-issued receipt and invalid lifetime.
- Duplicate JTI, including concurrent submissions.
- Key-policy rollback and expired verify-only key.
- Owner cancellation/quarantine racing with receipt acceptance.
- Membership revocation or Registry state change between evidence collection and Ledger commit.
- Artifact Verifier unavailable, mismatched, or revoked.
- Scheduler receives event before READY commit, duplicate event, response loss, and stale Task version.
- Ledger transaction rollback at each write boundary.
- Valid receipt is accepted once, moves only VALIDATING → READY, and never creates a Lease or Execution Permit.

## 8. Implementation in this change

This branch currently adds only:

- `identity/validation-receipt.js`: Ed25519 signing/verification helper, strict scope and claim validation, bounded expiry, random JTI, key rotation window, and positive key-policy revision validation.
- `test/validation-receipt.test.js`: positive signature verification and negative scope/tamper/time/key-policy cases.

It does NOT yet add a Worker/service, secret, public-key binding, Ledger RPC, SQLite migration, Scheduler consumer, or runtime transition. It does NOT repair the end-to-end quarantine release liveness gap by itself.

## 9. Stop conditions

Do not merge or deploy this foundation as a completed release-path repair. Do not provision production keys, change Main/default, run migrations, add production bindings, or enable receipt acceptance until the authoritative Artifact Verifier contract, evidence sources, key custody/rotation procedure, Ledger anti-rollback storage, atomic receipt-consumption RPC, and Scheduler consumer are implemented and tested.

No staging or production resources are modified by this branch.
