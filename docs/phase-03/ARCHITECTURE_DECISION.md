# Phase 03 — Architecture Decision Record

**SHA provenance:** Unless a SHA is explicitly listed as current in `LIVE_BRANCH_TOPOLOGY_AND_GATE_RECONCILIATION.md`, every PR/commit SHA in this document is a historical evidence snapshot captured on or before 2026-12-17. Do not treat it as a current branch tip or use it as a base-selection input.

**Decision:** Do not implement Task Terminal Receipt issuance or Directory Terminal ACK until a genuine Task-effect evidence source and independent verifier boundary are established.  
**Disposition:** BLOCKED pending evidence-source selection and operational trust proof.

## Context

Phase 02 established that the current Ledger terminal result is a validated projection, not a separately persisted independently signed terminal receipt; the Directory producer does not issue a distinct terminal ACK; and TenantRegistry's positive path can be tested using synthetic upstream responses.

Phase 03 source inspection found that the Executor Gateway authenticates and scopes worker requests and coordinates internal Task/Lease transitions. It does not independently observe the external effect claimed by a worker. The Gateway rejects VERIFYING while artifact manifest verification is unavailable.

AT-002 proposes a Backend logical Artifact authority and independent storage/read-back adapter, but the inspected contract explicitly does not claim that those services are operational.

The MBREG1 Trust Bundle Version-Floor Witness work addresses Trust Bundle version monotonicity and anti-rollback. It is not a Task execution witness and must not be reused as one.

## Options

### Option A — Treat current Ledger / Completion Review as the evidence source

**Rejected.** Both depend on internally submitted Task/reviewer data and do not independently observe the external effect. Adding a signature would authenticate an internal assertion, not establish its truth.

### Option B — Promote the current Executor Gateway to a Witness

**Rejected.** The Gateway authenticates a worker and forwards scoped state transitions. It is in the execution trust path and cannot independently attest the truth of that same worker's claimed result.

### Option C — Implement AT-002 Backend Artifact authority and independent Storage read-back

**Conditionally viable for artifact integrity, not sufficient by itself for every external effect.** A separate storage read-back can prove that exact bytes are retrievable and match a digest. It does not automatically prove that those bytes are the result of the claimed external operation. Provenance must bind the producer, execution attempt, Task scope, and effect-specific evidence.

### Option D — Introduce a separately administered effect observer / read-only verifier

**Preferred target only where an effect-specific independent source exists.** It must observe the relevant system of record or externally verifiable side effect, have independent administrative/credential/storage controls, and produce evidence bound to exact Task/claim generation. No such operational provider is selected or proven in the current inspected baseline.

## Decision

Adopt a staged architecture:

1. Keep Ledger as the authority for internal Task and Lease state.
2. Keep Executor Gateway as an authenticated, scoped execution interface—not a Witness.
3. Keep Backend Artifact authority and Storage as proposed roles until operational implementation and read-back are proven.
4. Define effect-specific evidence adapters only after identifying the external system of record for each Task class.
5. Place an independent read-only verifier between evidence collection and Ledger terminalization.
6. Let Ledger issue a future Terminal Receipt only after validating a verifier attestation under an explicitly approved trust policy.
7. Let Directory issue a distinct ACK only after verifying the exact Ledger receipt.
8. Let TenantRegistry release the exact Scope Lock only after verifying both proofs and current claim fencing.
9. Preserve fail-closed behavior and retain UNKNOWN/DISPUTED states.

## Non-goals

- No new production signer or key.
- No reuse of Admission, Reservation, Completion Review, or MBREG1 TBFW keys as Task-effect keys.
- No provider selection or cloud resource provisioning.
- No runtime implementation in this ADR.
- No Scope Lock release changes.
- No Main/Production changes, merge, or deployment.

## Consequence

The Phase 02 Registry Terminalization implementation remains blocked. The next implementation prerequisite is an effect-source decision per Task class, including the exact external system of record and the evidence it can expose.

If no independent effect source exists for a Task class, that class cannot receive a trusted terminal receipt and its Registry-bound lock remains held.
