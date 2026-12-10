# TenantRegistry Worker Identity and Outbox Lease Ownership Contract

**Status:** Implemented service-ownership contract; terminal protocol remains gated  
**Date:** 2026-12-10  
**Applies to:** PR #618, TenantDirectory Registry operation outbox  
**Implementation source reviewed:** `3a5e81fedfb5eab73ac731a292fbf05a336d97d0`

## 1. Engineering decision

**Model B is selected for the current TenantDirectory Registry Outbox implementation only:** one logical service claimant, identified by the fixed service principal `orchestrator-ledger`, with one active fenced claim per outbox row.

This is not per-process, per-instance, or per-Worker identity. The value `orchestrator-ledger` is persisted as `claim_principal`, never as `worker_id`. Multiple processes operating under this service principal are not distinguishable by this contract. The design therefore makes no claim that it can attribute a claim to a unique process or runtime Worker.

Model A (authenticated per-worker ownership) is deferred. It becomes necessary if independent workers must have distinct ownership, revocation, audit attribution, or concurrency rights. It must not be approximated by copying an untrusted `workerId` into a service-signed assertion.

The decision is evidence-based: the current branch has a Ledger service assertion and existing Ledger worker-bound task/lease checks, but no independently authoritative Worker registry, per-worker signer key provenance, or Directory-side worker delegation proof. Model B is the narrowest implementable contract supported by the observed trust boundary.

## 2. Trust boundary and signed claim scope

The TenantDirectory accepts only a Ledger service assertion with:

- `sub = orchestrator-ledger`
- `role = agent`
- `op = claimRegistryOperationOutbox`
- tenant, project, task, environment, operation ID, outbox ID, attempt number, request digest, claim request ID, and bounded lease duration bound into the signed claim set.

The claim assertion verifier requires the complete exact claim-key set. TenantDirectory derives project/task scope from its immutable accepted operation and attempt records, then verifies that the assertion matches those records. It does not trust a caller-supplied worker identity.

The service assertion proves authority of the Ledger service credential under the configured HMAC key ring. It does not prove which process or Worker instance invoked the service. That limitation is explicit and intentional for Model B.

## 3. Durable state and migration

Schema v14 adds:

- `claim_request_id` — exact idempotency identity for the claim request.
- `claim_principal` — fixed service principal `orchestrator-ledger`; not a Worker ID.
- `tenant_directory_registry_operation_claim_events` — append-only evidence for each new claim generation.

The migration is forward-only and restart-safe. If a v14 migration is replayed after its version marker is absent, existing claim columns are detected rather than added twice. Existing `LEASED` rows with no authenticated claim provenance are moved to `OPERATOR_HOLD`, their lease is cleared, and `CLAIM_OWNER_UNVERIFIED` is recorded. Such rows are never silently adopted by the new service claimant. The scope lock remains held.

## 4. Claim and lease invariants

- Claims are tenant-namespace, environment, operation, outbox, attempt, request-digest, claim-request, and service-principal bound.
- The accepted root and attempt are immutable and re-read before commit.
- First claim is allowed only from `READY` when `next_attempt_at` is due.
- A different claim request cannot take over an unexpired `LEASED` row.
- Exact replay of the same active claim request returns its existing generation and lease expiry without incrementing counters or appending another event.
- Expired reclaim requires a different claim request ID, a trusted time check, and one atomic generation increment.
- The compare-and-set includes the prior generation and attempt count. Exactly one changed row is required, followed by a persisted-state re-read.
- The claim row mutation and append-only claim event are committed in the same `transactionSync` transaction.
- `UNKNOWN`, `OPERATOR_HOLD`, and `ACKNOWLEDGED` are not claimable. Ambiguous delivery must not be treated as proof that downstream work did not happen.
- Lease expiry does not authorize ACK, terminal receipt creation, retry of a new logical operation, or scope-lock release.

The current implementation intentionally has no claim renewal, downstream dispatch, terminal receipt, ACK, or scope-lock release API. A future terminal protocol must bind evidence to the exact operation, attempt, request digest, service principal, and current claim generation. Stale generations must fail closed.

## 5. RED→GREEN tests and evidence

The Cloudflare Durable Object suite covers:

| Test | Required behavior |
|---|---|
| Initial claim of READY row | One LEASED row, generation 1, attempt count 1, one immutable claim event |
| Exact active replay | Same generation/expiry; no duplicate event or counter increment |
| Competing claim while active | Rejected without changing owner, generation, or attempt count |
| Expired reclaim | New claim request, generation +1, attempt count +1 |
| Tenant/digest/operation/outbox/claim-request/signature substitution | Rejected with no partial claim writes |
| Claim audit event | Append-only evidence committed with the claim |

The worker-assertion unit tests also verify environment and attempt-number binding and reject substituted or missing scope.

At implementation source SHA `3a5e81fedfb5eab73ac731a292fbf05a336d97d0`, Cloud Engineering Connector CI passed 45 test files / 423 tests, JavaScript syntax checks, and Wrangler configuration checks. Gitleaks Allowlist Integrity passed. The Full History Secret Scan passed on implementation source SHA `3a5e81f`. The exact documentation-only branch HEAD `5938b669c4851acee9c1ee4214d77818a7f1d6e8` was subsequently verified to have Cloud Engineering Connector CI, Gitleaks Allowlist Integrity, and Full History Secret Scan all completed successfully. The implementation test evidence remains 45/45 test files and 423/423 tests on source SHA `3a5e81f`; the latest HEAD changes documentation only. Gitleaks allowlist necessity review remains `UNKNOWN / NOT RUN`.

## 6. Deferred Model A requirements

If the architecture later requires independent Worker ownership, a separate design and migration must establish:

- authoritative Worker enrollment and stable principal identifiers;
- worker-specific signing-key provenance or a trusted delegated assertion chain;
- tenant/project/task authorization and assignment checks at the Ledger trust boundary;
- revocation, disablement, rotation, and identity-reuse semantics;
- Directory-side verified actor identity derived only from signed claims;
- per-worker ownership and stale-worker rejection tests.

A service assertion must never be reinterpreted as a per-worker assertion.

## 7. Release gates and non-goals

This implementation does not authorize:

- ACK or terminal receipt persistence;
- Registry scope-lock release;
- automatic retry from `UNKNOWN` or `OPERATOR_HOLD`;
- Scheduler/Executor integration or a claim that the end-to-end admission path is unified;
- staging execution, merge, or production deployment.

PR #618 remains Draft until cross-component contracts are reconciled with PR #603 and the Registry permit, outbox, terminal receipt, and Scheduler/Executor paths form one verified end-to-end protocol.


## 8. Ledger terminal-receipt integration gap (hostile review, 2026-12-10)

The current Ledger API is not a Registry terminal-receipt authority.

Observed on the TenantRegistry implementation branch:

- `OrchestratorLedger.getTerminalTaskReceipt({ taskId, tenantId, projectId })` accepts only Task scope. Its durable Task admission receipt is keyed by admission/task/tenant/project and does not persist the Registry `operationId`, Registry `outboxId`, Registry `attemptNumber`, Registry `requestDigest`, `claimRequestId`, `claimPrincipal`, or Registry `claimGeneration`.
- Its task lease/review `leaseGeneration` is a different fencing domain and must not be reinterpreted as the Registry Outbox claim generation.
- `TenantDirectory.getRegistryOperationReceipt({ operationId, tenantId, environment, requestDigest })` currently returns `terminal: false` and `sourceLedgerReceiptDigest: null`. This is the correct fail-closed behavior while the cross-system binding is absent.
- The Registry root does bind a `taskId`, but a shared task ID alone is insufficient to prove that a Ledger terminal state belongs to the exact Registry outbox attempt and active claim generation.

**Required next contract (not yet implemented):**

1. At the single canonical admission boundary, persist an immutable Registry-to-Ledger linkage containing tenant, project, task, environment, operation ID, outbox ID, attempt number, request digest, and the Registry acceptance/admission receipt digest. The mapping must be created atomically with the authoritative Ledger admission record; it must not be inferred later from caller input.
2. When a Registry outbox claim is made, the claim fence must be made visible to the Ledger through an authenticated, exact-scope request. The Ledger must durably bind claim request ID, fixed claim principal, and claim generation to that same linkage. Reclaim must supersede the prior generation without allowing an older generation to produce a terminal receipt.
3. A Registry-specific terminal receipt must be generated from the Ledger's authoritative terminal Task state and immutable completion-review evidence, and bind every linkage and claim field above. The receipt must have a canonical digest and an immutable unique identity.
4. TenantDirectory must verify the receipt against its current operation, outbox, attempt, and active claim row inside one transaction before transitioning to ACKNOWLEDGED. Duplicate exact receipt replay may be idempotent; any mismatch, stale generation, UNKNOWN, timeout, NOT_FOUND, nonterminal state, or incomplete completion proof must leave the row non-ACKNOWLEDGED and the Scope Lock held.
5. The receipt must distinguish Task execution/review lease generations from Registry claim generations by field name and validation domain. No implicit field aliasing is permitted.

**Required RED→GREEN hostile test matrix before implementation is accepted:**

- exact operation/outbox/attempt/digest/claim request/principal/generation match;
- wrong operation ID, outbox ID, tenant, project, environment, attempt, or request digest;
- stale claim generation after successful reclaim;
- reused claim request ID and duplicate receipt identity;
- Task terminal state without valid immutable admission linkage;
- COMPLETED Task with missing, inconsistent, or non-independent completion-review proof;
- nonterminal Task, UNKNOWN, timeout, and NOT_FOUND;
- exact receipt replay versus conflicting receipt replay;
- concurrent ACK attempts and concurrent reclaim/receipt races.

**Gate:** do not add ACK, terminal persistence, or Scope Lock release until the canonical admission mapping and claim-fence handoff are implemented and the complete matrix passes. The existing Task-level terminal receipt is not sufficient evidence.
