# Ledger Validation Request Idempotency — Schema v33

**Status:** additive storage contract implemented on a Draft feature branch; runtime consumption is not implemented.  
**Parent:** PR #730, Ledger validation receipt schema v32.  
**Implementation PR:** #746.  
**Schema marker:** `orchestrator_schema_migrations.version = 33`.

## Purpose

Schema v32 persists signed Validation Receipt metadata and one-time JTI consumption identity, but it does not bind a transport retry key to the original committed response. A client that loses the response to a successful consume therefore cannot safely distinguish a committed operation from an operation that never committed.

Schema v33 adds the durable storage primitive for that retry contract. It does **not** add a consume endpoint, verify a signed receipt, or change Task state.

## Durable record

Table: `orchestrator_validation_request_idempotency`.

The uniqueness scope is:

`(principal_id, environment, operation, idempotency_key_sha256)`

Persisted values include:
- authenticated principal identifier, deployment environment, and fixed operation name;
- SHA-256 digest of the client idempotency key (never the raw key);
- unique Validation Receipt JTI and SHA-256 digest of the signed receipt (never the bearer token);
- exact Task, Tenant, and Project identifiers;
- resulting Task version;
- canonical result snapshot JSON and its SHA-256 digest;
- immutable Audit and Outbox event identifiers;
- creation timestamp.

Database constraints enforce bounded non-empty identifiers, the staging/production environment set, the exact operation name, lowercase 64-character SHA-256 digests, the `mbv-` receipt-JTI shape, a positive resulting Task version, valid non-empty JSON, and uniqueness of receipt JTI, Audit ID, and Outbox ID.

An index supports scoped Task lookup. Three triggers reject UPDATE, DELETE, and INSERT attempts that would replace an existing idempotency scope or reuse a receipt JTI.

## Readiness and corruption behavior

Ledger readiness reports schema version 33 and `validationRequestIdempotencyIntegrity`. It verifies the table definition, all three immutability/replacement triggers, and the expected index. If migration version 33 is recorded while the table or its integrity controls are missing or damaged, initialization fails closed with `LEDGER_SCHEMA_CORRUPT`; it must not silently repair a committed trust boundary.

The migration is additive and transactional. It does not rewrite v32 receipt or consumption rows, Task state, Lease state, Audit, Outbox, Registry, or Membership records.

## Required application semantics — not yet implemented

The future Ledger-owned `consumeValidationReceipt` operation must:
1. Authenticate the Validator principal and derive environment from deployment-controlled Ledger configuration, not request input.
2. Verify the signed receipt and resolve every required claim from authoritative stores.
3. Re-read and fence Task, Lease, Artifact, Registry, and Membership evidence inside the same transaction that commits the state transition.
4. For a committed identical retry (same principal, environment, operation, key digest, receipt digest, and exact scope), return the original stored result without another JTI consumption, Task transition, Audit event, or Outbox event.
5. Reject key reuse with a different receipt or scope; reject JTI reuse under another key/principal/environment as replay.
6. Commit the receipt consumption, Task `VALIDATING → READY` compare-and-swap, Audit append, Outbox enqueue, and immutable idempotency result in one atomic transaction.
7. Prove concurrent identical requests converge on one result, including lost-response and read-after-conflict cases.

No caller-provided Task version, Lease generation, environment, evidence digest, Registry revision, Membership revision, Audit hash, or Outbox payload may be treated as authoritative.

## Explicit blockers

The evidence-gate design in `2026-12-18-validation-receipt-consumption-evidence-gate.md` remains controlling. In particular, the current evidence does not establish:
- a deployed independent Validator authority and its key custody/public-key distribution;
- a deployment-controlled Ledger environment binding;
- an authoritative Artifact Verifier receipt store/API;
- a Registry-owned monotonic revision and verifiable terminalization proof;
- an authoritative Membership snapshot/revocation assertion;
- an idempotent Scheduler consumer for Ledger-committed `task.validated` events.

Do not fabricate missing revisions, infer Registry revision from attempt numbers, or accept caller-supplied artifact digests. Until those inputs and the complete cross-service transaction are implemented and independently tested, the quarantine-release liveness gap remains **OPEN**.

## Verification boundary

PR #746 exact head `5f27c0bc87bcade0f681cd2803e37b1d0c010c98`:
- Cloud Engineering Connector CI run [`50453859480`](https://github.com/mohammadrezayaghoobi123-dev/Chat-gpt/actions/runs/50453859480): **SUCCESS**. Test job passed, including dependency advisory audit, test suite, JavaScript syntax, and Wrangler configuration checks.
- Full History Secret Scan run [`50453859434`](https://github.com/mohammadrezayaghoobi123-dev/Chat-gpt/actions/runs/50453859434): **SUCCESS**. Gitleaks PR diff and fetched refs scan plus merge-resolution/history checks passed.
- Staging post-deploy smoke: **SKIPPED**. No live deployment or runtime behavior is claimed.

Historical checks on earlier heads are not evidence for the current head. These current checks establish source-level test and secret-scan status only. They do not establish live Validator, Artifact, Registry, Membership, Scheduler, staging, or Production behavior.

## Safety

PR #746 remains Draft/Open/Unmerged and is stacked on PR #730. No default/Main branch or Production resource has been changed. No live migration, merge, or deployment has been performed.
