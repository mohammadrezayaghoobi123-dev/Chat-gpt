# TenantDirectory Terminal Receipt and ACK Contract

**Status:** Design contract; implementation is intentionally not included in this change.  
**Parent:** TenantRegistry Task Scope Seal PR #667 at `9eea256b6e34d862e666b1cb407f61a1047c82e6`.  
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
- `ledgerAuthorizationJti` (globally unique within the Directory authorization-consumption domain), `ledgerAuthorizationDigest`
- `acknowledgedAt`, `ackCanonicalDigest`, `ackVersion`

Required database properties:

- Unique key on `admissionId`, unique key on `ackId`, and unique key on `ledgerAuthorizationJti` so one Ledger authorization cannot be consumed by two ACK records.
- Store and verify `ledgerAuthorizationDigest` with the JTI; an exact replay must resolve to the same persisted authorization/ACK, while a different digest under the same JTI is a conflict.
- Append-only UPDATE/DELETE rejection and duplicate-insert rejection.
- A transaction guard requiring the referenced reservation and original claim event to exist and match exactly.
- A transaction guard permitting only the specified source Outbox state(s) and the single `LEASED -> ACKNOWLEDGED` transition.
- A schema migration must replace the current v17 `tenant_directory_registry_admission_reservations_outbox_fence`, which unconditionally rejects every Outbox UPDATE whenever a reservation exists. The replacement must remain fail-closed and allow the ACK transition only when the matching immutable ACK row and lifecycle event have already been inserted in the same transaction and all scope/provenance digests match. Merely dropping the v17 fence or broadening the general Outbox transition trigger is prohibited.
- A transaction guard preventing a second, different ACK for the same admission.
- No trigger or application path may mutate the original reservation or original claim event.

Do not add nullable or synthetic values to make legacy rows appear acknowledged. Legacy records without sufficient immutable provenance remain non-acknowledgeable and require an explicit reconciliation path.

## 5. Authoritative Ledger terminal receipt binding

The current caller topology is different from the earlier draft assumption: **TenantRegistry is the direct Ledger caller; TenantDirectory is not.** In `tenant-registry.js`, `resolvePermitAdmission` obtains the global Ledger Durable Object and calls `getTerminalTaskReceipt`. After validating that receipt, TenantRegistry queries the tenant-sharded TenantDirectory for `getRegistryOperationReceipt` and requires the Directory operation/outbox to be terminal and `ACKNOWLEDGED`, with `sourceLedgerReceiptDigest` matching the Ledger receipt. TenantRegistry is the reconciliation coordinator; it must not become the authority that independently authorizes ACK.

The intended flow is therefore: TenantRegistry coordinates evidence collection and retries; the Ledger validates the trusted reconciliation evidence and issues the sole ACK authorization; TenantDirectory consumes that Ledger-authorized, one-time proof to perform its own local atomic ACK transaction. A caller-provided receipt object, Scheduler assertion, or TenantRegistry decision alone is insufficient.

Before ACK, verify at minimum:

- Authenticity of the current v2 response is presently based on the internal Ledger Durable Object binding and exact scope checks; the v2 receipt contains a canonical digest but no embedded digital signature. Do not describe that digest as a signature. The new ACK authorization must have an explicitly defined verifiable Ledger-to-Directory trust mechanism and key/capability lifecycle.
- Exact equality of `admissionId`, `tenantId`, `projectId`, `taskId`, and `operationId` where present in the authoritative receipt.
- The terminal state is from the explicit Ledger terminal-state allowlist; nonterminal, unknown, missing, or contradictory states fail closed.
- The receipt digest is computed over canonical authoritative receipt bytes/fields, not caller serialization.
- The terminal receipt binds to the same original request digest and admission context; do not infer binding from task ID alone.
- The Directory ACK records the verified Ledger receipt digest and terminal state.

Source inspection at parent PR #667 establishes the following concrete boundary facts:

- Wrangler binds `ORCHESTRATOR_LEDGER` as a Durable Object namespace. TenantRegistry's receipt-reconciliation path addresses the Ledger using the global instance name `platform-task-admission-global-v1` (constant in `tenant-registry.js`), not `tenantId`. The membership-revocation path in TenantDirectory uses `idFromName(tenantId)` for a different Ledger operation; that is not the Registry terminal-receipt route. ACK must use the established global instance route unless a separately reviewed migration changes the addressing contract.
- The global Durable Object name is not a tenant-isolation boundary. The current terminal-receipt query scopes by `tenant_id`, `project_id`, and `task_id`. The actual direct caller is TenantRegistry, whose Worker has the `ORCHESTRATOR_LEDGER` Durable Object binding. The current `getTerminalTaskReceipt` call supplies no signed caller assertion; the observed trust boundary is possession of that internal Worker binding plus exact SQL scope checks. A binding is a capability, not cryptographic proof of a specific calling Durable Object. The threat model must explicitly decide whether this same-Worker capability is sufficient for the read-only receipt API; the ACK authorization path must follow the previously selected Trusted Reconciliation Authority model and cannot trust TenantRegistry to self-authorize. Do not add a check that equates the global DO name with `tenantId`.
- The current `getTerminalTaskReceipt({ taskId, tenantId, projectId })` returns a canonical receipt with `receiptVersion: 2`. The persisted admission row mapper exposes `registryLinkageDigest` when present, but the v2 terminal-receipt payload intentionally does not include it. The existing TenantRegistry consumer explicitly requires version 2 and recomputes the digest over that exact v2 payload shape.
- Do not mutate the v2 payload or its digest semantics. PR #680 now defines `getRegistryTerminalTaskReceiptV3` as a read-only `receiptVersion: 3` terminal receipt that includes the exact persisted `registryLinkageDigest` for Registry-linked admissions. That receipt is evidence only; it is not permission to change Directory lifecycle state. Keep v2 output byte-for-byte compatible for existing consumers and historical receipts. The v3 verifier must select its canonical payload shape by `receiptVersion`, reject unsupported versions, and recompute the digest over the exact versioned payload. The ACK-authorizing object must use a separate version namespace (`authorizationVersion: 1`), with its own canonical payload, Ledger-issued one-time JTI, and authorization digest; do not overload `receiptVersion` or silently accept v2/v3 receipt data as an ACK authorization.

The version namespaces are intentionally distinct:

| Contract | Version field | Purpose | Grants ACK authority |
|---|---|---|---|
| Existing Ledger terminal receipt | `receiptVersion: 2` | Backward-compatible terminal evidence | No |
| Registry-linked Ledger terminal receipt | `receiptVersion: 3` | Read-only terminal evidence including `registryLinkageDigest` | No |
| Ledger ACK authorization | `authorizationVersion: 1` | One-time, scope-bound Ledger authorization with unique JTI and canonical digest | Yes, after independent verification and consumption |

- The technical Ledger terminal-state predicate is `COMPLETED`, `FAILED`, and `CANCELLED`; this is not the ACK allowlist. The existing TenantRegistry reconciliation consumer provides the policy evidence: it accepts a terminal receipt for finalization only when `state === "COMPLETED"`; `FAILED` and `CANCELLED` enter operator hold with `TERMINAL_TASK_REQUIRES_ADJUDICATION`. Therefore the ACK-authorizing allowlist for this Registry finalization flow is exactly `COMPLETED`. `FAILED` and `CANCELLED` must not produce ACK and require a separately specified adjudication/rejection protocol.

The actual read-only caller is TenantRegistry, not TenantDirectory. Tenant/project/task SQL scoping and an internal namespace binding are necessary controls but do not by themselves establish cryptographic caller identity. For the state-changing ACK path, the Ledger must issue a distinct, versioned ACK authorization after its own verification; TenantDirectory must compare the authorization's `registryLinkageDigest` with its persisted reservation and independently verify the exact canonical authorization payload, issuer, audience, operation, subject, validity window, and one-time identifier. TenantRegistry may transport the authorization but cannot mint or approve it.

## 6. Atomic state transition

The only intended lifecycle transition in this stage is:

`LEASED -> ACKNOWLEDGED`

Within one Durable Object storage transaction:

1. Re-read the current Outbox, immutable reservation, original claim event, acceptance evidence, and any existing ACK row.
2. Verify the original reservation against its original immutable claim event, not against a later claim generation.
3. Verify the current Outbox scope and state.
4. Verify the Ledger-issued ACK authorization and its canonical digest. The underlying terminal receipt is evidence; it is not, by itself, permission to change Directory lifecycle state. The authorization must bind the terminal receipt digest, exact Registry linkage, original reservation and claim provenance, allowed terminal state, and a one-time authorization identifier.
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

- **Ledger caller and ACK authorization boundary.** Source establishes TenantRegistry as the current direct caller of `getTerminalTaskReceipt`; the read-only call uses the internal `ORCHESTRATOR_LEDGER` binding and carries no signed caller assertion. Record the exact capability threat model for that read API. For state-changing ACK, preserve the selected Trusted Reconciliation Authority model: an independent Authority supplies short-lived evidence, TenantRegistry coordinates, and Ledger alone verifies and authorizes the decision. Directory must consume Ledger-issued one-time authorization; neither TenantRegistry nor Scheduler may self-authorize. Define whether Directory verifies a Ledger-signed authorization with a pinned public-key trust policy or consumes a narrowly scoped one-time authorization through a trusted internal Ledger RPC; the existing v2 digest is not such proof. Do not equate the global DO name with a tenant ID.
- Versioned Ledger receipt compatibility: preserve the existing `receiptVersion: 2` canonical payload and digest for TenantRegistry's current consumer. The Registry-linked read-only terminal receipt is `receiptVersion: 3` and contains `registryLinkageDigest`; it does not authorize ACK. Define the one-time Ledger ACK authorization as a separate `authorizationVersion: 1` envelope, bound to the exact v3 terminal receipt digest, Registry linkage, original reservation/claim provenance, allowed terminal state, unique authorization JTI, and canonical authorization digest.
- No open allowlist decision remains for the existing Registry finalization flow: source evidence supports `COMPLETED` only; `FAILED` and `CANCELLED` are held for adjudication. Any future expansion requires a separate policy change and tests.
- **ACK event-chain semantics:** source confirms v17 revision 1 is the immutable acceptance event and the current getter hard-requires revision 1. TenantRegistry requires revision 2 for terminal ACK. v18 must append a revision-2 ACK event and update the Directory getter to verify the complete chain and ACK evidence row. Actor attribution and exact event payload fields remain to be finalized; do not treat the coordinator as the authorizing Ledger.
- Whether ACK is permitted from an expired-but-still-`LEASED` row, or only after a separately evidenced reconciliation state. No implicit policy is assumed here.
- How legacy reservations with incomplete claim provenance are handled without inventing evidence.
- Exact migration predecessor versions and compatibility requirements for deployed Durable Objects.


## 12. Canonical admission topology and trusted reconciliation authority

This section records prior approved architecture decisions and reconciles them with the exact source inspected on the current implementation branch. It supersedes the older conclusion in `docs/security/2026-12-10-tenant-registry-worker-identity-contract.md` that the Platform Admission Intent Queue and TenantDirectory Registry Outbox had no integration bridge. It does not claim end-to-end acceptance.

### 12.1 Previously selected admission authority — Platform Task Admission option B

The selected architecture is the Platform-global Scheduler plus an independent Platform Admission Signer. TenantDirectory remains the membership/policy authority and issues its own proof; the independent Platform Admission Signer verifies the Scheduler and Directory proofs and issues the Platform Admission Grant; OrchestratorLedger is the sole Task Admission consumer and atomically records the Task and its admission evidence. TenantDirectory must not issue Platform-global Grants. There is no distributed ACID transaction across Workers or Durable Objects; cross-boundary correctness must be provided by durable protocol state, idempotency, fencing, explicit recovery, and fail-closed UNKNOWN handling.

### 12.2 Current Registry-to-Platform-Admission bridge — source facts

The current branch contains a concrete bridge, not two entirely disconnected flows:

1. `platform-admission-scheduler/worker.js` claims work from `AdmissionIntentQueue.claimBatch(...)`.
2. Before admission, Scheduler calls the global Ledger instance `platform-task-admission-global-v1` and invokes `resolveTaskRegistryAdmissionContext({tenantId, projectId, taskId})`.
3. Ledger first inspects its durable Registry claim intent/receipt. When a claim is pending, `resolveTaskRegistryAdmissionContext` invokes `claimPendingRegistryAdmissions`.
4. Ledger discovers the matching TenantRegistry permit admission, reads and validates the TenantDirectory operation receipt, and persists a Registry claim intent. It then creates a scoped `orchestrator-ledger` worker assertion for `claimRegistryOperationOutbox`, obtains the Directory claim context, and persists the immutable linkage receipt and corresponding Ledger audit evidence.
5. Scheduler validates the returned exact Registry context. For a Registry-bound Task it asks the Directory Policy Signer to reserve the Registry admission and issue the membership/policy receipt; the Platform Admission Signer then issues the Grant; Scheduler finally calls Ledger `createTask` with the signed proofs and Grant.
6. The Ledger's Task-scope seal makes the unbound path explicit and prevents a later Registry root from being silently attached.

**Architecture interpretation:** the Platform Admission Intent Queue remains the Task-intake queue selected by option B. The TenantRegistry Outbox is the Registry-originated operation source and claim-provenance system. Ledger is the bridge and sole Task Admission consumer. The Registry Outbox is not a second independent Task Admission authority, and the two queues are not interchangeable.

**Remaining proof gap:** these steps cross separate Durable Object and Worker transactions. The bridge and immutable linkage are visible in source, but that alone does not prove exactly-once end-to-end handoff, crash-safe recovery at every boundary, or full-system integration. Those claims require deterministic cross-component tests and hostile failure injection on the exact integrated branch.

### 12.3 Actual terminal-reconciliation and ACK topology

The current source path in `tenant-registry.js` is:

1. TenantRegistry obtains the global Ledger DO using `platform-task-admission-global-v1` and calls `getTerminalTaskReceipt({taskId, tenantId, projectId})`.
2. TenantRegistry verifies the exact `receiptVersion: 2` canonical payload and digest, including completion-review evidence when state is `COMPLETED`.
3. TenantRegistry then calls the tenant-sharded TenantDirectory `getRegistryOperationReceipt` and requires `operationState === "COMPLETED"`, `outboxState === "ACKNOWLEDGED"`, a sufficiently advanced event revision, and `sourceLedgerReceiptDigest === ledgerReceipt.receiptDigest`.
4. The current Directory receipt implementation reports `sourceLedgerReceiptDigest: null`; no ACK evidence writer/ACK method was found in the inspected Directory source. The v17 Outbox fence also rejects every update to a reserved Outbox row. Thus the existing TenantRegistry reconciliation consumer expects an ACK that the current Directory path cannot yet produce.

A second, independent event-chain defect is now source-confirmed:

- Schema v17 creates `tenant_directory_registry_operation_events` with append-only aggregate revisions and a sequence guard. The only event insertion found in the inspected implementation is the initial acceptance event at revision 1: `registry.operation.accepted`, `to_state = ACCEPTED`.
- `getRegistryOperationReceipt` reads the latest event but its integrity predicate hard-requires `aggregate_revision === 1`, `event_type === "registry.operation.accepted"`, and `to_state === "ACCEPTED"`. It does not validate a multi-event history.
- The TenantRegistry terminal consumer, however, requires `operationState === "COMPLETED"` and `eventRevision >= 2`. Therefore simply inserting a revision-2 ACK event would cause the current Directory receipt getter to reject the latest event as invalid; there is no compatible rev-2 event writer or reader today.
- The generic Outbox update guard allows a narrow `LEASED -> ACKNOWLEDGED` state transition with unchanged claim counters/provenance, but the separate v17 reservation fence rejects every UPDATE whenever an immutable admission reservation exists. The fence must be replaced by a narrower evidence-gated guard in a forward migration; the generic transition guard must not be broadly weakened.
- The current TenantDirectory schema is v17 and `ensureSchema` rejects versions above 17. The next migration for this protocol must be a verified v18 forward migration from v17, with transactional trigger replacement, ACK evidence storage, and event-chain validation.
- The current tests expose the same gap at the seam: `tenant-directory-registry-operation.test.js` asserts the real Directory receipt is `ACCEPTED`, `READY`, revision 1, and has a null source Ledger digest. In contrast, `tenant-registry-permit-admission.test.js` installs a mocked Directory receipt with `COMPLETED`, `ACKNOWLEDGED`, revision 2, and a matching Ledger digest to test successful Scope Lock release. That is a useful consumer contract test, but it does not prove the real TenantDirectory Durable Object can produce or verify that receipt. Current green tests therefore do not constitute end-to-end ACK integration evidence.

**Required v18 read/write contract:** preserve revision 1 as the immutable acceptance event; append exactly one revision-2 ACK event for an accepted terminal ACK, with a canonical event identity and Ledger authorization/receipt digests bound to the immutable reservation. Update `getRegistryOperationReceipt` to validate the complete revision-1 + revision-2 chain and the ACK evidence row, then return `operationState = COMPLETED`, `outboxState = ACKNOWLEDGED`, `eventRevision = 2`, and the exact `sourceLedgerReceiptDigest`. Exact actor attribution and any additional event fields must be specified before implementation; a coordinator actor must not be represented as the authorizing Ledger.

This is a real integration gap. Do not hide it by treating a terminal Task receipt as an ACK, by writing the Directory row directly from TenantRegistry, by inserting a revision-2 event without updating the reader, or by weakening the v17 fence.

### 12.4 Trusted Reconciliation Authority — previously accepted A+B+C

The approved authority split remains binding:

- **Independent Authority:** issues short-lived, cryptographically signed evidence. Evidence is scoped to the exact Task and prior generation, with issuer, audience, subject, operation, validity window, and unique evidence/JTI identity.
- **Coordinator:** gathers evidence, drives retries and idempotency, records UNKNOWN when evidence is missing or contradictory, and transports requests. TenantRegistry may perform this coordination for Registry reconciliation, but it cannot authorize its own state change.
- **OrchestratorLedger:** independently verifies issuer/signature, audience, subject, operation, exact Task and prior-generation scope, and Ledger-trusted time; it atomically consumes the one-time JTI and records the authorization/fencing decision. Only Ledger may authorize reconciliation, lease reassignment, or terminal ACK/state change.

For Registry ACK, the evidence and Ledger authorization must additionally bind the exact `admissionId`, `tenantId`, `projectId`, `taskId`, `environment`, `operationId`, `outboxId`, attempt, Registry request digest, acceptance receipt digest, original claim request ID/principal/generation/assertion JTI/lease deadline, reservation assertion JTI/key ID/digest, and authoritative terminal receipt digest/state. **Registry Outbox claim generation and Ledger Task lease generation are separate fencing domains and must never be conflated.**

The existing `orchestrator-reconciliation-evidence.js` contract is specifically scoped to `reconcileExpiredLease` and its prior-owner/prior-generation claims. It is evidence that the project has an Ed25519 reconciliation-evidence **verifier** pattern, not an operational independent Authority and not authorization to reuse that token unchanged for Registry ACK. The existing architecture specification records that the independent TRA signer/private-key custody and Coordinator are not implemented; the private key is test-generated only. The Platform Admission Signer is a separate authority for Task Admission Grants and must not be repurposed as the TRA. A Registry ACK operation needs its own exact claim schema, independently governed issuer trust, exact audience, subject and operation claims, persistence, replay-consumption semantics, and tests.

### 12.5 Cross-Durable-Object atomicity and recovery

No transaction spans Ledger, TenantRegistry, and TenantDirectory. Therefore:

1. Ledger must durably record the ACK authorization under its one-time JTI and the exact canonical authorization-payload digest, linkage digest, and terminal-receipt digest in the same local transaction that consumes the independent Authority evidence JTI and commits the authorization decision.
2. TenantDirectory must verify that Ledger-issued authorization and perform ACK evidence insertion, lifecycle-event insertion, and `LEASED -> ACKNOWLEDGED` in one local Durable Object transaction. The v17 fence may be replaced only by a narrow guard requiring the exact immutable authorization/ACK evidence and lifecycle event.
3. **Ledger authorization replay rule:** presenting the same authorization request/evidence after its JTI has been consumed must return the originally persisted authorization byte-for-byte, with the same JTI and digest, without consuming the JTI again or making a new decision. A different canonical payload presented under that consumed JTI is a conflict and fails closed. Concurrent identical retries converge on the same stored authorization. The Ledger must never silently mint a replacement authorization under the consumed JTI.
4. If the coordinator loses the response after the Directory transaction commits, replay must return the same ACK identity and digest. If the Ledger authorization exists but Directory ACK does not, the coordinator may re-present that exact authorization; Ledger applies the replay rule above. It must not mint a replacement reservation or alter original claim provenance.
5. An expired authorization is not made valid by replay. If its validity window has elapsed before Directory commits ACK, preserve UNKNOWN/operator hold; any fresh authorization requires fresh qualifying Authority evidence and a separately specified Ledger re-authorization rule, never an extension of the old token or reuse of its consumed JTI.
6. If the outcome is uncertain, preserve the Scope Lock and report UNKNOWN/operator reconciliation. Never infer success from timeout, lease expiry, a Task terminal state, or a Scheduler response.
7. TenantRegistry may resolve its Scope Lock only after it independently re-reads and verifies both the Ledger authorization/terminal receipt and the Directory ACK receipt with matching canonical digests and exact scope.

This is protocol-level atomicity with idempotent recovery, not distributed ACID. Each state transition must be durable, auditable, replay-safe, and fail-closed.

### 12.6 Required implementation gates

Before ACK runtime changes:

- Add source-pinned tests proving the current TenantRegistry → Ledger → TenantDirectory call topology and all scope bindings.
- Define the independent Authority's Registry-ACK evidence issuer and trust policy; do not reuse the current lease-reconciliation token without a separately reviewed contract.
- Add Ledger RED tests for missing/forged/expired/wrong-audience/wrong-operation/wrong-task/wrong-generation/replayed evidence; then implement the smallest Ledger authorization slice and verify atomic JTI consumption.
- Add Directory RED tests for invalid Ledger authorization, duplicate/conflicting ACK, concurrent ACK, transaction rollback, legacy incomplete provenance, lease expiry, authorization-JTI uniqueness and digest mismatch, the v17-to-v18 migration, exact revision-1/revision-2 event-chain validation, and rejection of malformed/gapped/duplicate revisions; then implement the local ACK transaction.
- Add Ledger authorization replay tests: same consumed JTI plus byte-identical request returns the exact persisted authorization/digest; same JTI plus changed payload conflicts; concurrent identical retries return one authorization; expiry does not revive the token or silently mint a replacement.
- Add coordinator recovery tests for lost responses at every boundary, authorization issued but ACK not committed, ACK committed but response lost, duplicate scheduling, and UNKNOWN handling.
- Preserve v2 terminal receipt bytes/digest for current consumers. Use the read-only `receiptVersion: 3` Registry terminal receipt for linkage evidence. Introduce a separate `authorizationVersion: 1` Ledger-issued ACK authorization envelope; the authorization must bind the exact v3 receipt digest and must never be treated as the receipt itself.
- Run cross-component CI and hostile review on the exact combined head. Single-package CI, branch-local approvals, and documentation checks do not prove full Master Brain integration.


**Acceptance rule:** If any of these decisions cannot be answered from current source and tests, implementation must stop at that boundary and report the evidence gap. Do not fill gaps with assumptions.
