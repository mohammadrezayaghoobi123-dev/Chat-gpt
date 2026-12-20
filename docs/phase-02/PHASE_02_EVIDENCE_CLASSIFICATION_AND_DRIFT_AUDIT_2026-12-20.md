# Phase 02 Evidence Classification and Documentation Drift Audit — 2026-12-20

## Scope and evidence boundary

This is a documentation-only audit committed to the isolated PR #751 branch. It classifies claims in the eleven Phase 02 documents currently present on PR #708 against the exact source snapshots inspected during this audit:

- PR #708 Registry source and tests: `3118b67d325a53ed6beffa014c361ec7c3faa884`.
- PR #751 Registry source: `f06776add64fa4078ba35181a072ada1511c4660`.
- PR #706 source: `7056dd9e89dfe9ecaede3a01445f0951bd360676`.

This document does not assert that all repositories or deployed environments were exhaustively inspected. “Verified” below means verified in the named source snapshot or test fixture only.

## Classification vocabulary

- `IMPLEMENTED_SOURCE`: behavior is present in the inspected source; this does not imply live deployment.
- `TEST_ONLY`: behavior is represented by a test fixture, mock, or simulation and is not proven against the real producer.
- `DESIGN_ONLY`: a contract, state machine, or requirement is documented but no implementation was identified in the inspected source.
- `UNKNOWN`: insufficient source or operational evidence.
- `CONTRADICTED`: a document claim conflicts with the inspected source snapshot.
- `CI_VERIFIED_EXACT_SHA`: the named workflow completed successfully for the exact commit SHA only.

## Evidence classification matrix

| Capability / claim | Classification | Evidence and limitation |
|---|---|---|
| Registry retains lock when legacy Directory terminal/outbox flags are returned | IMPLEMENTED_SOURCE at #708 and #751 inspected heads | #708 returns `DIRECTORY_TERMINAL_ACK_UNIMPLEMENTED` after preceding receipt/reservation validation; #751 retains the fail-closed boundary. No release is performed by this branch path. |
| Historical reservation proof is validated as admission provenance | IMPLEMENTED_SOURCE at #706/#751 | #706 adds a Directory reservation lookup and binds tenant/project/task/environment/operation/outbox/attempt/request digest and reservation metadata. It is not terminal evidence. |
| Independent Ledger Terminal Receipt exists | DESIGN_ONLY / UNKNOWN operationally | Specification describes requirements; inspected Ledger contract describes current terminal read as a projection, not a separate signed immutable receipt. No live independent issuer was evidenced here. |
| Distinct Directory Terminal ACK issuer, durable ACK record, and verifier exist | DESIGN_ONLY | Spec explicitly says unimplemented; inspected Directory operation receipt reports `terminal:false` and `sourceLedgerReceiptDigest:null` at the cited baseline. No separate ACK API/issuer was evidenced in this audit. |
| Independent Artifact Verifier and immutable artifact object/version binding exist | DESIGN_ONLY / UNKNOWN | Contract explicitly says not implemented/unverified. No Artifact Service or independently operated verifier was evidenced in the inspected Cloud Engineering Connector source. |
| Independent external-effect witness exists | UNKNOWN / BLOCKED | No independently operated evidence source or separate failure-domain proof was supplied by the inspected sources. |
| Registry local resolution transaction is atomic | IMPLEMENTED_SOURCE (local boundary only) | Existing resolver writes resolution evidence and deletes the exact lock in one local transaction on the earlier baseline. This is not cross-service ACID and does not establish proof authenticity. |
| Cross-service terminal recovery is implemented | DESIGN_ONLY | Distributed recovery document describes target behavior; terminal receipt/ACK inbox/outbox recovery remains unimplemented. |
| Positive Registry release test proves real producer interoperability | TEST_ONLY | Positive tests inject synthetic Ledger and Directory objects, including terminal status and reservation proof. They do not execute independent real Ledger and Directory terminal issuers end-to-end. |
| Phase 02 exact-head CI evidence is current | UNKNOWN until checked for final candidate SHA | Historical CI tables explicitly apply to older SHAs and must not be transferred to later commits. |

## Documentation drift register

### D-01 — Terminal-status behavior stale or contradictory

`REGISTRY_TERMINALIZATION_CONTRACT.md`, `SCOPE_LOCK_RELEASE_INVARIANTS.md`, `PHASE_02_FINAL_AUDIT.md`, and `TERMINALIZATION_TEST_MATRIX.md` contain statements describing the consumer as accepting a generic legacy terminal status or describe a RED-first test as pending/failing.

At #708 source SHA `3118b67d325a53ed6beffa014c361ec7c3faa884`, the inspected `resolvePermitAdmission` path validates the upstream receipt and then returns `DIRECTORY_TERMINAL_ACK_UNIMPLEMENTED` for legacy terminal/outbox flags. The relevant test asserts the lock remains held and no resolution receipt is created.

**Correction:** distinguish the historical defect/test fixture from the current fail-closed implementation. Do not say the current #708 head accepts legacy terminal status unless a separate reachable path is demonstrated.

### D-02 — Positive test wording overstates proof

The positive release test on #706 uses synthetic Directory terminal status and synthetic historical reservation proof. It can test resolver logic under supplied inputs, but cannot prove a real independently issued Directory Terminal ACK.

**Correction:** label it `TEST_ONLY`; never cite it as end-to-end terminalization evidence.

### D-03 — Historical CI is incorrectly easy to misread as current

`EXACT_HEAD_CI_EVIDENCE.md` and `TERMINALIZATION_TEST_MATRIX.md` list successful checks on older SHAs while the Phase 02 final audit records failures on another candidate SHA.

**Correction:** preserve historical runs with their exact SHA and result, but require a new exact-head workflow lookup for any candidate commit. Do not transfer a prior pass to a new SHA.

### D-04 — Design target versus implementation boundary

The Artifact Verifier, Ledger Terminal Receipt, Directory Terminal ACK, and distributed recovery documents specify intended contracts. Their detailed field lists and state transitions are not proof that storage, issuers, verifiers, migrations, transport, key custody, or replay protection exist.

**Correction:** every future implementation claim must cite exact source paths, commit SHA, tests, and operational evidence separately.

## Correct current disposition

1. #751 remains the preferred safety branch among the inspected Registry heads because it retains reservation provenance checks and fails closed before any terminal release path.
2. #708's current Registry path also contains a fail-closed hold, but its ancestry diverges from #706 and it must not be automatically rebased or merged.
3. Historical reservation proof establishes admission provenance only.
4. A digest or legacy status flag is not a signature, independent evidence, or Directory Terminal ACK.
5. The terminalization protocol remains incomplete. Scope Lock release must remain blocked until the independent proof chain is implemented and verified.
6. No claim is made that Main/Production, live staging, or deployed services were modified or validated.

## Required next proof work

- Inspect the real Ledger producer and define the immutable receipt persistence boundary.
- Identify an approved independent issuer and key custody model before any signing implementation. Do not invent keys or reuse Admission/Reservation/Completion Review keys.
- Inspect the real Directory consumer and define a separate ACK inbox/record/API without changing the existing generic operation receipt semantics.
- Define immutable Artifact identity and independent verifier failure-domain separation.
- Add producer-to-consumer tests against actual service implementations, not only injected mocks.
- Add crash/replay/fencing/concurrency tests at every durable boundary.
- Run exact-head CI and a separately authorized staging smoke before making operational claims.

## Change and safety record

This commit changes documentation only. It does not modify runtime code, tests, schemas, migrations, keys, secrets, Worker bindings, deployed services, or live data. It does not merge, deploy, rebase, force-push, or alter Main/Production. Actor Writes remain disabled.
