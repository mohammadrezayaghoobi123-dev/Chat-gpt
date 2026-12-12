# TenantDirectory Terminal Receipt and ACK Contract

**Status:** Design contract; implementation is intentionally not included in this change.  
**Parent:** TenantRegistry Task Scope Seal PR #667 at `f44909221039784575b42130cba0a093b899753a`.  
**Safety:** No merge, deploy, staging smoke, production mutation, reservation re-issuance, or key rotation is authorized by this document.

## 1. Objective

Define a verifiable, replay-safe transition from a Registry Outbox claim to a Directory acknowledgement of an authoritative Ledger terminal-task receipt. The transition must preserve the original Ed25519 admission reservation and its original claim provenance. Lease expiry is not authority to mint a replacement reservation or to release an immutable Task Scope Seal.

## 2. Existing invariants that must remain true

1. The admission reservation is immutable and remains the original reservation for its `admissionId`.
2. The reservation is bound to the original `tenantId`, `projectId`, `taskId`, `environment`, `operationId`, `outboxId`, attempt, request digest, acceptance receipt digest, claim request ID, claim principal, claim generation, claim assertion JTI, lease deadline, reservation assertion JTI, and reservation key ID.
3. Claim events and registry operation evidence remain append-only.
4. The current Outbox row is mutable lifecycle state. It is not a substitute for the immutable original claim event.
5. The Ledger is authoritative for terminal task state and its terminal receipt. Scheduler-supplied terminal claims are untrusted input and cannot independently authorize ACK.
6. A lease deadline expiring does not invalidate cryptographic evidence that was validly issued at reservation time; it also does not authorize a new reservation.
7. Tenant/project/task/environment/operation scope must be checked on every boundary. Cross-tenant or cross-project substitution fails closed.
8. Task Scope Seals are never automatically removed or downgraded by ACK, lease expiry, retry, or claim reclaim.

## 3. Critical defect to resolve before implementation

At the parent revision, `getRegistryAdmissionReservation()` validates the immutable reservation against mutable current Outbox fields and requires `delivery_state === 'LEASED'`. It also requires the operation receipt's current outbox state to be `LEASED`.

This couples the reservation's historical validity to the current lifecycle state. It makes a valid ACK transition incompatible with later reservation reads, and it risks invalidating the original reservation after a claim lifecycle change even when the original claim event is still present and verifiable.

Implementation must split validation into two independently named checks:

- **Historical reservation verification:** validate the persisted reservation, signature, immutable operation/acceptance evidence, and the exact immutable claim event for the reservation's original generation and JTI.
- **Current lifecycle verification:** validate the current Outbox state and any allowed transition independently. This check must not rewrite or redefine the original reservation.

Do not simply relax `LEASED` to include every state. Each state must be justified by a verified transition record.

## 4. Proposed append-only ACK evidence

Introduce a dedicated ACK evidence table (exact SQL name to be finalized against the current schema conventions), with one immutable row per `admissionId`. Minimum canonical fields:

- `ackId`
- `admissionId`
- `tenantId`, `projectId`, `taskId`, `environment`
- `operationId`, `outboxId`, `attemptNumber`
- `requestDigest`, `registryAcceptanceReceiptDigest`
- `claimRequestId`, `claimPrincipal`, `claimGeneration`, `claimAssertionJti`, `claimLeaseUntil`
- `reservationAssertionJti`, `reservationKeyId`, `reservationDigest`
- `ledgerTerminalReceiptDigest`, `ledgerTerminalState`
- `acknowledgedAt`, `ackCanonicalDigest`, `ackVersion`

Required database properties:

- Unique key on `admissionId` and unique key on `ackId`.
- Append-only UPDATE/DELETE rejection and duplicate-insert rejection.
- A transaction guard requiring the referenced reservation and original claim event to exist and match exactly.
- A transaction guard permitting only the specified source Outbox state(s) and the single `LEASED -> ACKNOWLEDGED` transition.
- A schema migration must replace the current v17 `tenant_directory_registry_admission_reservations_outbox_fence`, which unconditionally rejects every Outbox UPDATE whenever a reservation exists. The replacement must remain fail-closed and allow the ACK transition only when the matching immutable ACK row and lifecycle event have already been inserted in the same transaction and all scope/provenance digests match. Merely dropping the v17 fence or broadening the general Outbox transition trigger is prohibited.
- A transaction guard preventing a second, different ACK for the same admission.
- No trigger or application path may mutate the original reservation or original claim event.

Do not add nullable or synthetic values to make legacy rows appear acknowledged. Legacy records without sufficient immutable provenance remain non-acknowledgeable and require an explicit reconciliation path.

## 5. Authoritative Ledger terminal receipt binding

TenantDirectory must obtain terminal evidence through an authenticated Ledger-to-Directory boundary. The Ledger receipt must be fetched/verified from the Ledger authoritative API (the existing `getTerminalTaskReceipt` path is the starting point); a caller-provided receipt object or Scheduler assertion alone is insufficient.

Before ACK, verify at minimum:

- Receipt signature/authentication and canonical digest using the existing Ledger trust contract.
- Exact equality of `admissionId`, `tenantId`, `projectId`, `taskId`, and `operationId` where present in the authoritative receipt.
- The terminal state is from the explicit Ledger terminal-state allowlist; nonterminal, unknown, missing, or contradictory states fail closed.
- The receipt digest is computed over canonical authoritative receipt bytes/fields, not caller serialization.
- The terminal receipt binds to the same original request digest and admission context; do not infer binding from task ID alone.
- The Directory ACK records the verified Ledger receipt digest and terminal state.

Source inspection at parent PR #667 establishes the following concrete boundary facts:

- Wrangler binds `ORCHESTRATOR_LEDGER` as a Durable Object namespace. TenantRegistry's receipt-reconciliation path addresses the Ledger using the global instance name `platform-task-admission-global-v1` (constant in `tenant-registry.js`), not `tenantId`. The membership-revocation path in TenantDirectory uses `idFromName(tenantId)` for a different Ledger operation; that is not the Registry terminal-receipt route. ACK must use the established global instance route unless a separately reviewed migration changes the addressing contract.
- The global Durable Object name is not a tenant-isolation boundary. The current terminal-receipt query scopes by `tenant_id`, `project_id`, and `task_id`. The namespace binding is an internal Worker capability, not a cryptographic caller identity. Current source does not establish a distinct Directory caller-authentication assertion for this method; whether ACK needs one, and how it is issued and verified without trusting Scheduler input, remains unresolved. Do not add a check that equates the global DO name with `tenantId`.
- The current `getTerminalTaskReceipt({ taskId, tenantId, projectId })` returns a canonical receipt with `receiptVersion: 2`. The persisted admission row mapper exposes `registryLinkageDigest` when present, but the v2 terminal-receipt payload intentionally does not include it. The existing TenantRegistry consumer explicitly requires version 2 and recomputes the digest over that exact v2 payload shape.
- Do not mutate the v2 payload or its digest semantics. Introduce a separately versioned v3 terminal-receipt contract for ACK (or another explicitly versioned API) that includes the exact persisted `registryLinkageDigest` for Registry-linked admissions. Keep v2 output byte-for-byte compatible for existing consumers and historical receipts. The v3 verifier must select its canonical payload shape by `receiptVersion`, reject unsupported versions, and recompute the digest over the exact versioned payload; it must not silently accept a v2 receipt as if it contained a Registry linkage digest.
- The technical Ledger terminal-state predicate is `COMPLETED`, `FAILED`, and `CANCELLED`; this is not the ACK allowlist. The existing TenantRegistry reconciliation consumer provides the policy evidence: it accepts a terminal receipt for finalization only when `state === "COMPLETED"`; `FAILED` and `CANCELLED` enter operator hold with `TERMINAL_TASK_REQUIRES_ADJUDICATION`. Therefore the ACK-authorizing allowlist for this Registry finalization flow is exactly `COMPLETED`. `FAILED` and `CANCELLED` must not produce ACK and require a separately specified adjudication/rejection protocol.

Before treating the Ledger method as authenticated, specify the actual caller trust boundary. Tenant/project/task SQL scoping is necessary but does not by itself prove that the caller is TenantDirectory. The Directory must compare the v3 Ledger receipt's `registryLinkageDigest` to the persisted reservation's digest and independently verify the receipt digest over the exact v3 payload.

## 6. Atomic state transition

The only intended lifecycle transition in this stage is:

`LEASED -> ACKNOWLEDGED`

Within one Durable Object storage transaction:

1. Re-read the current Outbox, immutable reservation, original claim event, acceptance evidence, and any existing ACK row.
2. Verify the original reservation against its original immutable claim event, not against a later claim generation.
3. Verify the current Outbox scope and state.
4. Verify the authenticated authoritative Ledger terminal receipt and its canonical digest.
5. If no ACK exists, insert exactly one append-only ACK row and the matching append-only lifecycle event, then transition the Outbox to `ACKNOWLEDGED`, all in the same transaction. The event and ACK row must exist before the Outbox update so the update guard can verify both; any failure rolls back all three writes.
6. Re-read all affected rows and assert that the ACK, event, and Outbox state are mutually consistent before commit.
7. If an identical ACK already exists, return an idempotent replay result without changing any row.
8. If an ACK exists with different canonical evidence, fail closed with a stable conflict code; never overwrite it.

A concurrent ACK race must serialize through the same Durable Object transaction domain. Exactly one canonical ACK may win.

## 7. Lease expiry and claim recovery

Lease expiry is not itself an ACK, rejection, cancellation, or reservation replacement event.

- Whether ACK is permitted after the original lease deadline is **UNRESOLVED** (see Section 11). Until source evidence resolves that decision and the contract is amended, ACK from an expired-but-still-`LEASED` row is not authorized.
- The current `getRegistryAdmissionReservationContext` path enforces a live lease, and the historical reservation verifier also compares mutable current Outbox lease fields. The ACK implementation must not reuse either helper as an implicit expiry bypass. If post-expiry ACK is later authorized, it requires a separately specified, auditable transition and must independently verify the original immutable claim event and reservation.
- If the current Outbox is in a reconciliation/hold state after expiry, ACK must not silently bypass that state. A separately specified, auditable reconciliation transition is required.
- Claim reclaim must not mutate or replace the original admission reservation. The original claim event remains verifiable by its original generation and JTI.
- A later claim generation cannot be substituted into the original reservation's binding.
- Never issue a new Ed25519 reservation merely because the lease expired or the original claimant is unavailable.

## 8. Required regression and adversarial tests

The implementation PR must include deterministic tests for:

1. Valid terminal receipt produces one ACK and one `LEASED -> ACKNOWLEDGED` transition atomically.
2. Byte-identical ACK replay is idempotent and returns the original ACK identity/digest.
3. Same admission with different receipt digest or terminal state is rejected.
4. Two concurrent ACK attempts produce exactly one immutable ACK.
5. ACK transaction failure/crash simulation leaves neither partial ACK nor partial Outbox transition.
6. Crash after commit followed by replay returns the committed ACK.
7. Wrong tenant, project, task, environment, operation, admission, request digest, or outbox ID is rejected.
8. Forged, unsigned, noncanonical, stale, nonterminal, or contradictory Ledger receipt is rejected.
9. Scheduler-provided terminal claims without authoritative Ledger verification are rejected.
10. Original claim generation/JTI is verified from the immutable original claim event even if a later lifecycle event exists.
11. Lease expiry alone cannot mint a new reservation or create ACK evidence.
12. Reclaim/claim-generation mismatch cannot replace the original reservation's claim identity.
13. Existing ACK cannot be rewritten, deleted, or replaced.
14. Legacy rows missing original claim provenance cannot be silently upgraded to ACK.
15. Tenant Scope Seal remains immutable and intact after ACK and after failed ACK attempts.
16. Migration from every supported predecessor schema is transactional, restart-safe, and verifies trigger/index definitions and row invariants.

Tests must capture a red result for the targeted regression before the implementation change and a green result after it. The test run must execute in CI on the exact resulting head.

## 9. Observability and stable error semantics

Preserve the existing reason strings emitted by the historical reservation/acceptance checks; do not silently rename them as part of ACK work:

- `DIRECTORY_REGISTRY_ADMISSION_RESERVATION_INVALID`
- `DIRECTORY_REGISTRY_ADMISSION_ASSERTION_INVALID`
- `DIRECTORY_REGISTRY_ADMISSION_ACCEPTANCE_INVALID`

The ACK contract may add the following new machine-readable codes:

- `DIRECTORY_TERMINAL_RECEIPT_UNAVAILABLE`
- `DIRECTORY_TERMINAL_RECEIPT_INVALID`
- `DIRECTORY_TERMINAL_RECEIPT_SCOPE_MISMATCH`
- `DIRECTORY_ORIGINAL_CLAIM_PROVENANCE_INVALID`
- `DIRECTORY_ACK_CONFLICT`
- `DIRECTORY_ACK_STATE_TRANSITION_INVALID`
- `DIRECTORY_ACK_STORAGE_INTEGRITY_FAILURE`

Semantic mapping for implementers:

| Existing reason string | Contract meaning |
| --- | --- |
| `DIRECTORY_REGISTRY_ADMISSION_RESERVATION_INVALID` | Persisted reservation, immutable scope, original claim binding, or historical reservation verification failed. |
| `DIRECTORY_REGISTRY_ADMISSION_ASSERTION_INVALID` | Reservation assertion signature, key status, or assertion binding failed. |
| `DIRECTORY_REGISTRY_ADMISSION_ACCEPTANCE_INVALID` | Registry acceptance receipt or its binding to the operation/attempt failed. |

New ACK-specific codes are additive and must not replace an existing reason string for an existing failure condition. If implementation discovers additional existing reason strings on the exact base, extend this mapping from source evidence before changing behavior.

Logs must not expose private keys, raw assertions, or sensitive receipt payloads. Emit only stable identifiers, state transitions, and canonical digests needed for audit correlation.

## 10. Implementation sequence and release gates

1. Inspect the exact TenantDirectory schema version, migration chain, outbox transition guards, reservation verifier, Ledger receipt API, Wrangler bindings, and existing tests at the implementation base.
2. Add failing tests for historical reservation validation and ACK transition/replay before implementation.
3. Implement historical reservation verification as a narrowly scoped change; run its targeted tests.
4. Add the append-only ACK schema migration and atomic state transition; run migration, replay, concurrency, and crash-recovery tests.
5. Add authenticated Ledger receipt binding and negative tests for untrusted Scheduler input.
6. Run the full connector CI, secret scan, SonarQube Quality Gate, and hostile review on the exact head.
7. Verify cross-component contract compatibility across Backend, Ledger, TenantDirectory, MCP Hub, Scheduler, and Dashboard. A green single-package CI is not system-level integration evidence.
8. Keep all PRs Draft and unmerged until all evidence and unresolved findings are reviewed. No deploy or staging/production smoke is part of this design-only stage.

## 11. Explicit unresolved decisions

These must be resolved from source evidence before code is written:

- Exact Ledger caller-authentication mechanism. The current Registry reconciliation path uses the global Durable Object name `platform-task-admission-global-v1`; the existing namespace binding is an internal capability but does not by itself identify TenantDirectory as caller. Define and test a Directory-authenticated internal call or explicitly document the trusted Worker capability boundary and its threat model. Do not equate the global DO name with a tenant ID.
- Versioned Ledger receipt compatibility: preserve the existing `receiptVersion: 2` canonical payload and digest for TenantRegistry's current consumer; define a separate `receiptVersion: 3` ACK payload containing `registryLinkageDigest`, with strict version-based canonical verification and explicit behavior for non-Registry admissions.
- No open allowlist decision remains for the existing Registry finalization flow: source evidence supports `COMPLETED` only; `FAILED` and `CANCELLED` are held for adjudication. Any future expansion requires a separate policy change and tests.
- Existing outbox event schema and the correct event aggregate revision semantics for ACK.
- Whether ACK is permitted from an expired-but-still-`LEASED` row, or only after a separately evidenced reconciliation state. No implicit policy is assumed here.
- How legacy reservations with incomplete claim provenance are handled without inventing evidence.
- Exact migration predecessor versions and compatibility requirements for deployed Durable Objects.

**Acceptance rule:** If any of these decisions cannot be answered from current source and tests, implementation must stop at that boundary and report the evidence gap. Do not fill gaps with assumptions.
