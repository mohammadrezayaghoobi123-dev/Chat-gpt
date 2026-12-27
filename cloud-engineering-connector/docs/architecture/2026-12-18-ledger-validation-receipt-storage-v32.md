# Ledger Validation Receipt Storage — Schema v32

**Repository:** `mohammadrezayaghoobi123-dev/Chat-gpt`  
**Branch:** `feature/ledger-validation-receipt-v32-20261218`  
**Parent contract:** `feature/independent-validation-authority-ed25519-20261218`  
**Migration:** `orchestrator_schema_migrations.version = 32`

## Purpose

Add durable Ledger-side storage primitives for the independent Validation Authority protocol. Schema v32 is deliberately storage-only. It does not expose a receipt-consumption endpoint, issue receipts, create a Worker Lease, or advance a Task state.

## Durable objects

### 1. `orchestrator_validation_key_policy_high_water`

Singleton row containing:
- positive monotonic `policy_revision`;
- canonical 64-character lowercase SHA-256 `policy_fingerprint`;
- active key ID;
- at most one verify-only predecessor key ID and its overlap expiry (the verifier protocol currently permits at most two keys total);
- observation timestamp.

Database triggers prevent non-increasing policy revisions, non-increasing observation time, deletion, and replacement. A policy fingerprint must be changed only with a strictly higher revision. The verify-only key ID and expiry must either both be absent/zero or both be present/positive, so the Ledger cannot persist an expiry detached from the predecessor key it authorizes.

### 2. `orchestrator_validation_receipts`

Append-only receipt identity and scope:
- unique `jti` (the `mbv-` 192-bit random identifier format);
- SHA-256 of the signed token (the bearer token itself is not stored);
- signer key ID and key-policy revision;
- environment, Task, Tenant, Project;
- Task version and Lease generation;
- evidence digest, Registry revision and Membership revision;
- issue, expiry and record timestamps.

Checks enforce the 60-second maximum receipt lifetime and bounded digest/key/identifier fields. Update, delete and replacement are rejected.

### 3. `orchestrator_validation_receipt_consumptions`

Append-only, one-time consumption identity keyed by JTI. Unique Outbox and Audit event IDs bind the future consumption transaction to its durable evidence. An insert guard requires a matching stored receipt, exact Task/Tenant/Project scope, the next Task version, and consumption within the receipt's issue/expiry interval. Duplicate JTI consumption, update, delete and replacement are rejected.

## Readiness and corruption handling

Ledger readiness checks all three tables and the named trigger definitions, including required CHECK fragments. A missing table or trigger after the v32 migration marker, weakened trigger, or weakened table constraint fails closed; the initializer checks the committed schema before attempting any `IF NOT EXISTS` repair and does not silently reconstruct damaged trust controls as `LEDGER_SCHEMA_CORRUPT` / `ping().ok = false`; initialization does not silently reconstruct a damaged trust boundary.

The migration is additive. It does not rewrite existing Task, Admission, Lease, Registry, Membership, Audit or Outbox rows.

## Verification

Focused Cloudflare Durable Object tests cover:
- schema version and table creation;
- key-policy monotonicity and non-replacement;
- immutable receipt and consumption identities;
- scope and expiry mismatch rejection at the consumption-record constraint;
- SQLite `INSERT OR REPLACE` resistance;
- weakened trigger and CHECK-constraint detection;
- missing-table corruption detection.

The v32-focused test file currently has 8 passing tests. The broader Ledger regression group previously passed 71 tests across five suites; that run preceded the final two v32 hardening tests. Full package verification is being run separately.

## Explicit non-completion / security boundary

Schema v32 does **not** prove that the underlying evidence is true. It does not yet:
- provision or operate the independently administered Validation Authority Worker;
- bind/rotate the Authority's public key ring from an authoritative config source;
- persist a verified policy observation through a production code path;
- cryptographically verify and record a signed receipt through a Ledger API;
- atomically consume a receipt while transitioning `VALIDATING → READY` and appending Audit/Outbox;
- validate live Artifact, Registry and Membership evidence;
- implement the Scheduler's `task.validated` consumer or `READY → SCHEDULED` transition.

Do not issue `VALID` based on caller-provided digests or this storage schema alone. Do not mark the quarantine-release liveness gap fixed. The next implementation step must bind a real independent Validator and authoritative evidence sources before adding the receipt-consumption state transition.

## Safety

- Draft branch only, stacked on the independent Ed25519 receipt contract.
- No Main/default or Production changes.
- No secrets, environment bindings, remote migrations, staging resources, merge or deployment.
