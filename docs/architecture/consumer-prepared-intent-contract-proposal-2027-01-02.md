# Consumer PREPARED Intent Contract — Architecture Proposal

**Status:** PROPOSAL — NOT ADOPTED  
**Date:** 2027-01-02  
**Scope:** Replay Registry D4 Consumer recovery boundary  
**Change class:** Documentation only

## 1. Purpose

Define the minimum durable Consumer intent semantics needed before connecting the Replay Registry D4 protocol to runtime code. This proposal does not select or authorize a persistence owner, introduce a schema, or change task lifecycle behavior.

The protocol must not report an operation as complete merely because a request was accepted, a Witness append was attempted, or an adapter returned a structurally valid response.

## 2. Evidence-backed current state

The following facts were inspected at the parent commit of this proposal:

- `cloud-engineering-connector/orchestrator-core.js` defines task states and legal transitions, but has no `PREPARED` task state.
- `cloud-engineering-connector/orchestrator-ledger.js` implements a SQLite-backed Durable Object with synchronous transaction boundaries, task creation and transitions, worker assertions, leases, idempotency, and audit/outbox persistence.
- The Ledger schema has no dedicated durable Consumer PREPARED intent record or corresponding prepare/recover/finalize API.
- `cloud-engineering-connector/wrangler.toml` declares an `ORCHESTRATOR_LEDGER` binding, but the inspected `cloud-engineering-connector/worker.js` request/tool path does not invoke that binding.
- The existing task transition method is lease-fenced and worker-assertion authenticated. It is not a substitute for a protocol-level Consumer intent lifecycle.

Consequently, current code does not establish a runtime Consumer PREPARED boundary for D4. This is an integration gap, not evidence that Witness, Anchor, or third-domain providers have failed.

## 3. Authority boundaries

The roles must remain distinct:

1. **Consumer** — owns the durable intent to perform a protocol operation and its recovery state.
2. **Witness** — owns the linearized durable append decision and its idempotency/CAS semantics.
3. **Anchor** — independently archives and confirms the exact Witness event envelope.
4. **Policy / Key Authority** — issues authenticated policy/keyset material and establishes the permitted authority root.
5. **Third-domain observer** — independently observes and reports the relevant authority head/root state.
6. **TRA** — stateless coordination and reconciliation facade only. It must not become another durable authority.

The Consumer record is not a Witness log, Anchor archive, key authority, or third-domain observation. A Consumer persistence implementation must not be used to simulate administrative independence among those providers.

## 4. Proposed logical intent contract

This is a provider-neutral contract for review, not a committed production API or schema.

### 4.1 Immutable identity and envelope

A prepared intent should bind at least:

- protocol and contract version;
- tenant and project scope;
- stable operation / idempotency identifier;
- operation type and canonical request digest;
- authority identifier and role;
- pinned bootstrap root key identifier and root digest;
- expected prior Witness sequence and event hash (or an explicit genesis marker);
- canonical event-envelope digest;
- relevant policy/keyset version and authenticated evidence references;
- creation time, expiry, and monotonic intent revision.

The canonical envelope must be bounded, deterministic, and reject secret-bearing fields. A retry using the same operation identifier and same digest returns the existing intent; reuse with a different digest is a conflict. Scope mismatch must not disclose another tenant's record.

### 4.2 Lifecycle

The Consumer intent lifecycle is separate from Orchestrator task states:

- **PREPARED** — the complete immutable intent is durably recorded before an external Witness append is attempted.
- **WITNESS_CONFIRMED** — exact Witness event identity, sequence, previous hash, event hash, and operation idempotency have been independently verified.
- **ANCHOR_CONFIRMED** — Anchor has confirmed the exact event envelope and immutable locator.
- **RECONCILED** — required third-domain observation agrees with the pinned authority root and expected head.
- **FINALIZED** — all required evidence is bound to the intent and a terminal result is durably recorded.
- **QUARANTINED** — evidence conflicts, a fork is detected, an authority root differs, or an outcome cannot safely be determined.

No state may advance on a timeout, missing response, malformed evidence, or an unverified provider assertion. Unknown outcomes remain recoverable and must not be translated into success.

### 4.3 Atomicity and idempotency

- Persist PREPARED with compare-and-swap on intent revision before any external append attempt.
- Keep operation idempotency durable across retries and process/isolate restarts.
- Store provider receipts by exact immutable event identity and digest, not by mutable labels alone.
- Each state advance must bind the expected prior state/revision and reject stale writers.
- Do not delete or overwrite a PREPARED record when a provider call times out.
- A retry must reconcile the provider's actual durable receipt before repeating a non-idempotent action.
- If Witness outcome is unknown, do not abort the intent merely because the client timed out; first resolve the exact operation idempotency key against Witness.
- Finalization must be impossible until all required evidence is present, authenticated, mutually consistent, and bound to the same root and event envelope.

### 4.4 Recovery

A recovery worker should enumerate durable non-terminal intents in bounded, deterministic batches. For each record:

1. Validate schema/version, scope, immutable digest, pinned root, and current revision.
2. Query Witness by the exact operation identity; distinguish confirmed, absent, conflict, and unavailable.
3. If confirmed, validate exact sequence/hash and continue evidence collection; never append a second event for the same operation.
4. Verify Anchor confirmation against the exact event envelope and immutable locator.
5. Obtain an independent third-domain observation and compare root identity and head.
6. Finalize only when every required proof is valid; otherwise retain PREPARED or quarantine with a typed reason.
7. Persist the recovery result with CAS, then emit an observable receipt.

Recovery must be safe under duplicate workers, concurrent retries, clock rollback, partial provider outages, and process/isolate restart.

## 5. Fail-closed result semantics

| Condition | Required result |
|---|---|
| Provider unavailable / timeout | UNKNOWN; preserve recoverable intent |
| Exact operation receipt confirmed | Continue verification; not yet FINALIZED |
| Same operation ID, different request digest | REJECTED / conflict |
| Witness fork, sequence gap, or previous-hash mismatch | QUARANTINED |
| Root identity mismatch | QUARANTINED |
| Anchor receipt missing or envelope mismatch | UNKNOWN or QUARANTINED, never success |
| Third-domain observation missing or stale | UNKNOWN; do not finalize |
| CAS revision mismatch | Reload and reconcile; never overwrite |
| All proofs valid and mutually bound | FINALIZED |

A signed provider response is not sufficient by itself: signature validity, issuer authorization, freshness, root continuity, event identity, and provider independence are separate checks.

## 6. Persistence-owner decision remains open

The existing `OrchestratorLedger` is a plausible Consumer persistence candidate because it already provides SQLite transactions, scoped task records, assertion validation, and idempotency primitives. However, the current Worker does not invoke its binding and the class has no Consumer PREPARED API.

This proposal does **not** designate OrchestratorLedger as the exclusive Consumer owner. Before production code changes, architecture review must explicitly decide:

- whether OrchestratorLedger is the Consumer persistence owner;
- how the D4 Consumer namespace and operation identity map to its existing tenant/project scope;
- how runtime Worker authorization and service-to-service identity are established;
- how recovery is scheduled and bounded;
- how existing Ledger schema/version compatibility is preserved;
- what evidence proves restart recovery and actual durable persistence.

No new Durable Object, database, schema migration, binding, Worker route, credential, key, or provider resource is authorized by this document.

## 7. Required conformance gates

- **L0 — CONTRACT_ONLY:** deterministic fakes exercise lifecycle, idempotency, CAS, ambiguity, conflicts, and recovery semantics. This is test evidence only.
- **L1 — PROVIDER_BEHAVIOR_OBSERVED:** each real provider is tested against its contract, including durability and restart/retry behavior.
- **L2 — OPERATIONAL_AND_ADMINISTRATIVE_EVIDENCE:** independent administration, credential custody, failure-domain separation, retention, access controls, and operational evidence are verified.

Passing L0 does not imply L1 or L2. A single Cloudflare account or multiple objects within it does not establish administrative independence.

## 8. Adversarial acceptance cases

At minimum, future implementation tests must cover:

1. crash after PREPARED persistence but before Witness request;
2. crash after Witness commit but before response;
3. lost Witness acknowledgement followed by retry;
4. duplicate concurrent prepare with identical digest;
5. same operation ID with changed digest;
6. stale CAS revision during recovery;
7. Anchor outage after Witness confirmation;
8. Anchor confirmation for a different event digest;
9. third-domain observer outage or stale head;
10. root key ID substitution with unchanged display metadata;
11. root public-key substitution and persisted-root tampering;
12. fork, sequence gap, and previous-hash mismatch;
13. process/isolate restart with pending intents;
14. concurrent recovery workers;
15. clock rollback and expiry-boundary conditions;
16. quarantine release without independently authenticated resolution.

## 9. Explicit non-goals

This document does not implement or claim:

- production anti-replay;
- a real Witness, Anchor, Policy/Key Authority, or third-domain provider;
- operational or administrative independence;
- a Consumer PREPARED runtime path;
- root rotation;
- signed absence proofs;
- a new durable authority or second high-water store;
- any deployment, merge, or production migration.

Until the provider and Consumer runtime gates are satisfied, `anti_replay_status=NOT_IMPLEMENTED` remains the correct status.

## 10. Decision requested for a later implementation change

Reviewers should approve or reject the persistence-owner choice and the lifecycle contract before any production source, schema, binding, or Worker route is changed. This documentation PR intentionally leaves that decision open.
