# Platform Task Admission ↔ Tenant Registry ↔ Ledger Integration Contract

**Date:** 2026-12-10  
**Status:** Architecture reconciliation; implementation NOT ESTABLISHED  
**Parent evidence branch:** `integration/tenant-registry-v15-reconciliation-20261210`  
**Production authorization:** NONE  
**Merge / deployment authorization:** NONE

## 1. Decision and governing architecture

The owner-approved decision is **Architecture B — Independent Platform Admission Signer**, recorded in PR #584 at source HEAD `606e0676466a033df4ca62a87e282c5a979b184e`, file `docs/specs/2026-12-05-platform-task-admission-design.md` (ADR-003).

Its required trust chain is:

`Platform Scheduler Assertion → TenantDirectory Policy Decision Receipt → Independent Platform Admission Signer → OrchestratorLedger atomic Grant consumption`.

This document extends that approved authority chain to Registry claim/outbox evidence. It does not replace the selected signer architecture with a second issuer, and it does not claim that cross-DO work is ACID.

| Authority | Owns | Does not own |
|---|---|---|
| TenantRegistry Durable Object | Immutable permit-admission root and operation Scope Lock | Task creation, claim-generation execution, final Task state |
| TenantDirectory Durable Object | Membership/policy decisions; Registry operation/outbox claim and ACK evidence | Platform Scheduler identity; Task state or Ledger completion |
| Platform Scheduler | Workload provenance and bounded coordination | Tenant policy decisions or final grant signing |
| Platform Admission Signer | Verification of Scheduler + Directory proofs; short-lived, idempotent Platform Grant | Task creation, Tenant membership, Registry ACK |
| OrchestratorLedger | Atomic Task admission, immutable Task Admission Receipt, Registry linkage, Task/Completion state, authoritative terminal proof | Minting Platform Grants or reconstructing missing Registry authorization |
| Scheduler queue / transport buffer | Bounded delivery/retry of a reference to a canonical admission root | A second admission authority or a substitute for the Registry root |

The TenantRegistry admission root, TenantDirectory Registry outbox, Scheduler queue, and Ledger Task Admission Receipt are different state records. Their identities must be explicitly linked; matching `taskId` or `tenantId` alone is not proof of authorization.

## 2. Evidence base and incompatible candidate contracts

All listed PRs remain separate, open Draft candidates at the inspected snapshots. None is accepted merely because its own tests pass.

| PR | Exact inspected head | Relevant evidence | Disposition |
|---|---|---|---|
| #584 | `606e0676466a033df4ca62a87e282c5a979b184e` | Owner-approved ADR-003: Architecture B, independent Platform Admission Signer | Governing architecture decision |
| #599 | `09466508d025ac3cc3ec6558e83f19872274cc3d` | Three-proof Platform Admission chain and durable issuance registry | Candidate implementation of ADR-003 |
| #603 | `8e1776aac0cf2fc9649f43b51614e304b355bfe2` | Scheduler queue, Directory Policy Signer, Platform Admission Signer, Ledger Task creation and UNKNOWN reconciliation | Candidate Scheduler/Executor path; Registry linkage is absent |
| #610 | `69c7464b4bba5a1697ac0f4e409a3b1b9da64530` | Scheduler-to-Ledger side-effect reconciliation policy | Preserve read-after-write / UNKNOWN policy; no Registry claim linkage |
| #634 | `37b838bb2b7c6f821e02ff2c2190968568c5c0b5` | TenantDirectory v15/v16 schema and claim provenance | Schema-stage evidence; INT-01A still not accepted |
| #635 | `06263d1c887a7a5aa9fb4b8e96018e1e07cef51e` | Adds `issueTaskAdmissionGrant` to signer-assertion operation validation | Contract fragment only; no complete issuer path |
| #637 | `90ffd78dc518b3d35cae91ee39b79f3d2391be0d` | Test-only expectation for unauthenticated Task Admission issuer rejection | Test specification, not implemented issuer |
| #638 | `ea49c5939e525eb876f422150836c4c1ae870c21` | Adds Task Admission signing routes to existing `admission-signer` Worker and defines a direct TenantDirectory-issued Grant | Incompatible alternative; do not stack/cherry-pick as-is |

### 2.1 Why PR #638 is not interchangeable with ADR-003

Both designs use an `ad1.<kid>.<payload>.<signature>` token shape, but token syntax does not establish semantic compatibility.

- ADR-003 / PR #599 expects the final Grant issuer to be `platform-admission-signer`, audience `orchestrator-ledger`, and requires the Grant to bind both a Scheduler Assertion and a TenantDirectory-signed Policy Receipt. The independent Signer owns a distinct platform key domain and durable issuance registry.
- PR #638's `orchestrator-admission.js` branch expects issuer `tenant-directory`. Its new routes are added to the existing `admission-signer/worker.js` and use `ADMISSION_SIGNER_TASK_ADMISSION_KEYSET`; its README explicitly says this phase does not yet issue grants from TenantDirectory after an authoritative policy decision, wire Scheduler-to-Ledger task creation, or synchronize the keyset into the Ledger verifier.
- ADR-003 explicitly keeps the Tenant Execution Start signer Worker, keys, bindings, claims, and protocol separate from the independent Platform Admission Signer.
- PR #635's `issueTaskAdmissionGrant` assertion operation and PR #638's `signTaskAdmissionGrant` operation are not, by name alone, a single settled caller contract.

Therefore, PR #638 cannot be combined with PR #599/#603 by reusing the `ad1` prefix or key material. Any useful low-level Ed25519/JWK validation code may be evaluated and ported only after it is adapted to the independent Platform Admission Signer boundary, approved issuer/audience, and both proof verifications. No Task Admission key or signer private material is reused from the execution-start signer.

### 2.2 The current PR #634 source branch also carries the alternate Grant verifier

The incompatibility is not confined to PR #638's added Worker route.

At PR #634 branch head `37b838bb2b7c6f821e02ff2c2190968568c5c0b5`:

- `cloud-engineering-connector/orchestrator-admission.js` is blob `c2a1231cd15e71f8e3bd651806da19939ec4204f`. It builds and verifies Grant claims with `iss: "tenant-directory"` and `aud: "orchestrator-ledger"`.
- That blob is **identical** to the same file at PR #638 head `ea49c5939e525eb876f422150836c4c1ae870c21`.
- `cloud-engineering-connector/orchestrator-ledger.js` is blob `68b6474a01f5246e09c0b5a50778d362606a47ea`; its `createTask` path verifies this direct TenantDirectory Grant through `ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS`. It does not invoke the PR #599 `verifyPlatformAdmissionProofs` chain.
- `cloud-engineering-connector/identity/tenant-directory.js` is blob `6810d3f640bb4ccc316e18e687afb0cbb50caadb`. The current source uses TenantDirectory signer assertions for other signing operations, but the public `issueTaskAdmissionGrant` issuer expected by PR #637 is not implemented in this snapshot.

Accordingly, PR #634 is validated **schema/migration evidence**, not an accepted Architecture-B Task Admission implementation or final integration base by itself. Any candidate that uses its current direct issuer verifier as the final Grant violates ADR-003 until the verifier and producer contract are reconciled.

### 2.3 The Architecture-B candidate stack and the selective-port requirement

The reviewed Platform Admission candidate chain is:

- PR #599 head `09466508d025ac3cc3ec6558e83f19872274cc3d`, based on `main` at `c17d5385a62d2d1ea3be7ff7577b52be7ffafb8b`.
- PR #600 head `30f67e0d8fc0e48d398fa46fbc3b6a5e70e78b27`, based on PR #599 head `09466508d025ac3cc3ec6558e83f19872274cc3d`.
- PR #603 head `8e1776aac0cf2fc9649f43b51614e304b355bfe2`, based on PR #600 head `30f67e0d8fc0e48d398fa46fbc3b6a5e70e78b27`.

Blob comparison confirms that PR #599 and PR #603 share the same exact blobs for:
- TenantDirectory source: `1f4f4ed3b8c646c4d149d7a2aba6ec8bb9e52bf4`;
- `orchestrator-admission.js`: `81c7abb2005225697ce649cb4f43f9535d43bcce`;
- independent `platform-admission-signer/worker.js`: `f0e28a28c9f49cd73ccc4862b8534b6622e9e3a5`.

They do **not** have identical:
- `orchestrator-ledger.js` (PR #599 blob `f7836d6b38540d32d255af03111cc80a55794c74`; PR #603 blob `47b94988bd86515ea5f1caf6bf4db6739a689078`);
- `platform-admission-scheduler/worker.js` (PR #599 blob `df7391e46888de595f4e15a69028b50e4fc1133a`; PR #603 blob `a7450221bebc22707f9b1d86877bf06663f9859f`).

PR #634 is a different source lineage:
- TenantDirectory source blob `6810d3f640bb4ccc316e18e687afb0cbb50caadb`;
- `orchestrator-admission.js` blob `c2a1231cd15e71f8e3bd651806da19939ec4204f`;
- OrchestratorLedger blob `68b6474a01f5246e09c0b5a50778d362606a47ea`;
- no Platform Admission Signer or Scheduler Worker exists on that branch.

This proves that neither whole-branch cherry-pick nor blind merge is safe. The next implementation candidate must preserve the newer TenantDirectory v15/v16 and Ledger source contracts while **selectively porting** ADR-003's Scheduler / Directory receipt / independent Signer proof chain, the more advanced PR #603 Scheduler/Executor changes, and the Registry-linkage contract. Each ported hunk needs exact parent/blob evidence and tests; no replacement of the full TenantDirectory or Ledger file from an older branch is accepted.

### 2.4 Scheduler and Registry currently have separate protocols

At PR #603 source HEAD `8e1776a`, the Scheduler:
1. Claims work from `AdmissionIntentQueue.claimBatch`.
2. Produces a short-lived `orchestrator-scheduler` assertion.
3. Obtains a Directory Policy Receipt through `DIRECTORY_POLICY_SIGNER`.
4. Obtains a final Grant through `PLATFORM_ADMISSION_SIGNER`.
5. Calls global Ledger `createTask({ task, idempotencyKey, inputHash, workerAssertion, admissionGrant, ... })`.
6. Completes the Scheduler queue intent in a separate Durable Object operation.
7. Uses read-only Ledger reconciliation for uncertain outcomes.

That source path does not call `TenantDirectory.claimRegistryOperationOutbox`, does not persist the Registry claim request/generation fence into the Ledger Task Admission Receipt, and does not expose a Registry-specific terminal receipt to ACK the active Registry claim. Adding only a `TENANT_DIRECTORY` binding or calling Registry claim from Cron would introduce another non-atomic handoff, not unify the protocol.

## 3. Current terminal-resolution gap

At #634 source, `TenantRegistry.resolvePermitAdmission()` reads:
1. `OrchestratorLedger.getTerminalTaskReceipt({ taskId, tenantId, projectId })`, then
2. `TenantDirectory.getRegistryOperationReceipt({ operationId, tenantId, environment, registryOperationDigest })`. The current v15 implementation still exposes the legacy `requestDigest` property; the integration adapter must map that stored value explicitly to `registryOperationDigest` without changing its digest semantics.

It checks the Task-level Ledger receipt digest, Task terminal state and completion-review proof; then checks the Directory operation/attempt/digest, terminal state, `outboxState === "ACKNOWLEDGED"`, and event revision before writing its own resolution event and deleting the Scope Lock.

This is a fail-closed gate, but the current Task-level Ledger receipt payload contains Task/tenant/project/state/version, Admission ID/JTI, Task digest, Grant digest and completion-review evidence. It does **not** contain the complete Registry linkage tuple:

- Registry operation ID;
- Registry outbox ID;
- environment;
- Registry attempt number;
- Registry request digest;
- current claim request ID;
- fixed claim principal;
- Registry claim generation;
- claim assertion JTI / claim lease identity.

The Directory terminal receipt's `sourceLedgerReceiptDigest` binds it to a Ledger receipt digest, but without Registry linkage inside authoritative Ledger admission/terminal evidence, the system cannot prove that the Task was admitted by this exact Registry operation and exact active claim generation. Shared `taskId` is not a substitute.

**Finding:** Registry-to-Ledger linkage and Registry-specific terminal receipt are not implemented/accepted. Existing terminal checks must not be described as proving this missing link.

## 4. Canonical immutable Registry linkage

The canonical request and all subsequent receipts must carry this immutable linkage object. It is created from the authoritative TenantRegistry admission root and the exact TenantDirectory Registry outbox/claim record; it is never reconstructed from caller metadata after Task creation.

| Field | Authority / source | Invariant |
|---|---|---|
| `tenantId` | TenantRegistry + TenantDirectory | Exact tenant equality at every boundary |
| `projectId` | Immutable admission root | Exact project equality; never infer from Task ID |
| `taskId` | Immutable admission root / canonical Task payload | Exact Task equality |
| `environment` | Registry's persisted environment | Exact staging/production boundary |
| `admissionId` | Stable TenantRegistry admission identity | Idempotent across retries |
| `operationId` | TenantRegistry / TenantDirectory immutable operation | One operation; no remapping |
| `outboxId` | TenantDirectory Registry outbox | One outbox row |
| `attemptNumber` | Immutable Registry operation attempt | Exact attempt, not Task retry count |
| `registryOperationDigest` | Immutable Registry operation/attempt payload digest (`input.requestDigest` under current v15 code) | 64 lowercase-hex digest; never aliases the Platform Task Admission request digest |
| `registryAcceptanceReceiptDigest` | TenantRegistry authoritative admission receipt/change receipt | Binds accepted operation root |
| `claimRequestId` | Active TenantDirectory claim | Exact current claim request |
| `claimPrincipal` | Verified fixed service principal | Must equal `orchestrator-ledger` under current policy |
| `claimGeneration` | TenantDirectory's durably pinned admission reservation | Registry claim generation only; pinned with the exact claim request, principal, assertion JTI and lease identity through terminal ACK |
| `claimAssertionJti` | Signed claim assertion / append-only claim event | Unique, exact and non-reusable |
| `claimLeaseUntil` | TenantDirectory server-derived active claim | Exact bounded lease evidence |

A canonical linkage digest is computed from the versioned, canonical encoding of this full object. Reuse the repository's existing canonicalization primitive; no second JSON canonicalizer is introduced.

### 4.1 Digest domains are distinct and never interchangeable

The current source uses the generic field name `requestDigest` in more than one bounded context. The integrated contract MUST give these digest domains explicit, non-aliasing names:

| Canonical field | What it hashes | Owner |
|---|---|---|
| `registryOperationDigest` | TenantDirectory Registry operation/attempt payload; current v15 runtime value is `input.requestDigest` | TenantDirectory Registry |
| `taskAdmissionRequestDigest` | Full ADR-003 canonical Task Admission request (principal, tenant, project, task, action, resource digest, Task digest, input hash, idempotency digest, admission identity, and Registry linkage digest) | Platform Admission contract |
| `taskDigest` | Canonical Task payload excluding transport-only fields | Scheduler / Ledger canonical Task contract |
| `registryLinkageDigest` | Versioned canonical full Registry linkage object, including `registryOperationDigest` and active claim identity | Registry integration contract |
| `grantDigest` | Exact signed final Platform Admission Grant bytes | OrchestratorLedger |

The generic `requestDigest` in the existing TenantDirectory API maps only to `registryOperationDigest`. The generic `requestDigest` in the earlier ADR-003 prose maps to `taskAdmissionRequestDigest`. The integrated wire format must serialize the explicit field names above and version the contract; it must never copy one value into another field or silently compare digests from different domains.

The TenantDirectory Policy Receipt binds both `registryOperationDigest` and `registryLinkageDigest`, and the same canonical task-admission request is independently bound by `taskAdmissionRequestDigest`. The final Platform Admission Grant signs all digest fields and both proof digests. Ledger recomputes each digest from its owning immutable object before consuming the Grant. Registry terminal receipts and ACK receipts carry the same explicit names, so a valid Task digest cannot substitute for a Registry operation digest or vice versa.

**Generation domains remain separate:** Registry `claimGeneration` is not OrchestratorLedger Task execution or review `leaseGeneration`. The two fields cannot be aliased, copied, or compared as if they shared one counter.

## 5. Canonical end-to-end flow

### Phase A — Authoritative admission root and claim

1. TenantRegistry creates/loads one immutable admission root for the exact tenant/project/task/environment/operation and retains the Scope Lock while unresolved.
2. TenantDirectory owns the per-tenant Registry operation/outbox and its append-only claim-generation evidence. The claim event identifies the exact outbox, operation, attempt, Registry operation digest, claim request ID, principal, generation, JTI and lease.
3. Before issuing the Directory Policy Decision Receipt, TenantDirectory atomically creates a durable admission reservation that pins the exact operation/outbox/attempt and claim tuple (`claimRequestId`, principal, `claimGeneration`, assertion JTI and lease identity). The reservation is idempotent for the same admission ID and linkage digest; a different digest conflicts.
4. A stable versioned Registry linkage object is assembled from the committed admission root, outbox and pinned reservation. If any identity is missing, ambiguous or stale, stop before signing.
5. The Scheduler queue may retain bounded retry/transport state, but it is not an independent authorization root. A queue item must reference the existing admission ID/linkage digest; it cannot create a second independently admitted Task or override Registry state.

### Phase B — Approved Architecture B proofs and final Grant

6. Platform Scheduler creates an Ed25519 Scheduler Assertion for the exact canonical request, explicitly binding `taskAdmissionRequestDigest`, `registryOperationDigest`, `taskDigest`, and `registryLinkageDigest`. Issuer/audience/operation remain the ADR-003 contract (`platform-scheduler` → `platform-admission-signer`, `issueTaskAdmission`).
7. TenantDirectory independently evaluates current membership/project policy and signs an allow-only Policy Decision Receipt for the exact same request/linkage digest, explicitly binding `registryOperationDigest`, `taskAdmissionRequestDigest`, `taskDigest`, and `registryLinkageDigest` (`tenant-directory` → `platform-admission-signer`). The receipt binds membership version, policy scope epoch, rule version, decision ID and relevant task/resource digests.
8. The **independent Platform Admission Signer** verifies both proofs, key status, exact scope equality, expiry, replay and issuance idempotency. It returns a short-lived Grant with issuer `platform-admission-signer`, audience `orchestrator-ledger`, both proof digests, `registryOperationDigest`, `taskAdmissionRequestDigest`, `taskDigest`, `registryLinkageDigest`, claim identity/generation and signer keyset version.
9. The Signer issuance registry provides deterministic same-ID/same-digest retry and rejects same-ID/different-digest, reused proof JTI, expired grant replay and keyset rollback. JTI ownership is singular and fixed: Scheduler Assertion JTI and TenantDirectory Policy Decision Receipt JTI are consumed by the Platform Admission Signer in its issuance registry; final Platform Admission Grant JTI is consumed by OrchestratorLedger in the same transaction as Task admission. Neither proof JTI is consumed again by Ledger, and Grant JTI is not consumed by the Signer.

| Token | Sole replay consumer | Durable replay record | Replay invariant |
|---|---|---|---|
| ADR-003 Scheduler Assertion JTI | Platform Admission Signer | Signer issuance registry | Same admission + same digest returns the original issuance; a different admission/digest is rejected |
| TenantDirectory Policy Decision Receipt JTI | Platform Admission Signer | Signer issuance registry | Same admission + same digest returns the original issuance; a different admission/digest is rejected |
| Final Platform Admission Grant JTI | OrchestratorLedger | Ledger Task Admission Receipt / JTI row in the Task-admission SQLite transaction | Exactly one Task admission commit; replay or changed linkage is rejected |

The Signer consumes only the two ADR-003 input-proof JTIs; Ledger consumes only the final Grant JTI. If the existing `workerAssertion` is retained as a separate Ledger caller-authentication assertion, it remains a distinct token type with its own issuer and JTI and is consumed only by Ledger; it must never be aliased to the ADR-003 Scheduler Assertion.

### Phase C — Ledger atomic admission

10. Ledger verifies the final Grant against its trusted Platform Admission public-key ring, keyset status/version, all claim fields and both proof digests.
11. Inside **one Ledger-local SQLite transaction**, Ledger rechecks the exact admission/linkage identity and performs one-time Grant JTI consumption together with:
    - Task creation or exact idempotent replay;
    - immutable Task Admission Receipt;
    - immutable Registry linkage record;
    - initial Task Outbox event / Claim Candidate;
    - any Scheduler assertion state that the selected contract assigns to Ledger;
    - monotonic signer keyset state/version update.
12. The immutable linkage record and Task Admission Receipt must be created atomically with the Task. A Task without exact Registry linkage is not an admitted Registry Task. A duplicate identity with different linkage digest is a conflict, not a replay.
13. Any persistence error after any individual write must roll back Task, Task Admission Receipt, Registry linkage, Task Outbox, Claim Candidate, one-time assertion/JTI consumption and keyset state together.

### Phase D — Registry-specific terminal receipt

14. At terminal Task state, Ledger validates the existing immutable Completion Review receipt and reviewer provenance as the current `getTerminalTaskReceipt` path does.
15. Ledger exposes a distinct **Registry-specific terminal receipt** (e.g. `getRegistryTerminalReceipt`) whose request scope contains the full immutable Registry linkage tuple. It is derived only from authoritative Ledger Task + Admission Receipt + Registry linkage + completion-review evidence.
16. The Registry receipt includes:
    - receipt version and canonical receipt digest;
    - exact tenant/project/task/environment;
    - admission ID, operation ID, outbox ID, attempt number, request digest and Registry acceptance receipt digest;
    - claim request ID, principal, claim generation, assertion JTI and lease identity;
    - Task terminal state/version/updatedAt and Task Admission Receipt digest;
    - Completion Review receipt ID/digest, outcome, reviewer identity/provenance digest and task version boundary;
    - explicit terminality and exact scope.
17. A Task-level terminal receipt without Registry linkage is insufficient. UNKNOWN, NOT_FOUND, timeout, nonterminal state, invalid completion review, stale claim generation, conflicting replay or mismatched tuple never authorizes Registry ACK.

### Phase E — Exact ACK and Scope Lock release

18. Once the admission reservation exists, TenantDirectory must not reclaim or advance the claim generation for that operation/outbox/attempt while admission or Task execution is unresolved. The pin remains durable beyond the original claim lease; it is not silently renewed or replaced by a later claim. Cancellation/release is permitted only through an explicit fail-closed recovery transition proving that no Ledger admission can exist and that any issued Grant is expired or otherwise unusable. UNKNOWN keeps the reservation and Scope Lock.
19. TenantDirectory validates the Registry-specific terminal receipt against the immutable pinned claim event and admission reservation inside one transaction. It requires exact equality for operation ID, outbox ID, attempt, `registryOperationDigest`, claim request ID, principal, pinned generation, JTI and all tenant/project/environment fields; it must not compare against a mutable latest-claim row.
20. Only that transaction may transition the outbox to `ACKNOWLEDGED` and append the exact terminal ACK event/receipt. Exact replay of the same receipt is idempotent; a different receipt for the same outbox/attempt is a conflict. A receipt from any generation other than the pinned admitted generation is rejected.
21. TenantRegistry verifies both (a) the Ledger Registry-specific terminal receipt and (b) the persisted TenantDirectory ACK receipt/event, including matching receipt/linkage digests. Only then may it append the resolution event and release the Scope Lock in its own local transaction.
22. There is no cross-DO ACID transaction. Crash recovery is a durable, idempotent saga: after claim reservation, Signer issuance, Ledger commit, receipt read, Directory ACK, and before TenantRegistry unlock, retries inspect durable receipts and continue the same operation. No recovery path may mint a new admission/claim generation after reservation or release the Scope Lock on uncertain evidence.

## 6. Required data and API changes (design only)

Exact table/API names are implementation choices subject to migration audit; the logical contracts below are mandatory.

### Ledger
- Add an immutable Registry Admission Link record keyed by stable `admissionId` and uniquely bound to `operationId/outboxId/attemptNumber/claimGeneration`.
- Persist the full linkage object and linkage digest in the same transaction as Task Admission Receipt and Task creation.
- Verify that an existing Task replay has an identical linkage digest and all exact scope fields.
- Add a Registry-specific terminal receipt query. Keep existing Task-level terminal receipt API intact; do not overload its meaning silently.
- Keep Registry claim generation distinct from Task lease/review generation.

### TenantDirectory
- Ensure the active claim/outbox identity is persisted and append-only.
- Add an idempotent admission-reservation operation that pins the exact claim tuple and blocks claim-generation advance/reclaim until terminal ACK or explicit fail-closed cancellation.
- Add an ACK operation that consumes the Registry-specific terminal receipt and validates the pinned claim event/reservation in one transaction.
- Persist an ACK receipt/event bound to the exact Registry linkage digest and Ledger terminal receipt digest.
- Make exact replay idempotent and conflicting replay fail closed.

### TenantRegistry
- Retain the immutable admission root and Scope Lock while any stage is UNKNOWN or unresolved.
- Resolve only after Ledger Registry terminal receipt and Directory ACK have both been validated against the current root.
- Recheck current root, lock owner and existing resolution receipt inside the Scope Lock-release transaction.
- Do not use shared Task ID alone to infer the Registry authorization relationship.

### Scheduler / Signers
- Preserve ADR-003's separate Scheduler, Directory Policy Signer/Receipt, and independent Platform Admission Signer trust domains.
- Scheduler queue items carry a canonical admission/root reference and linkage digest; they do not become a second source of admission authority.
- Platform Signer verifies Scheduler Assertion and Directory Receipt before final Grant issuance; its durable issuance registry binds the linkage digest and exact proof JTIs.
- Do not add a competing final-grant issuer with `iss=tenant-directory` to the same Ledger Grant contract.

## 7. Hostile acceptance matrix

| ID | Adversarial case | Required result |
|---|---|---|
| REG-LINK-01 | Correct full linkage tuple | Ledger admits Task and immutable link atomically |
| REG-LINK-02 | Missing Registry linkage | Reject before Task or Outbox mutation |
| REG-LINK-03 | Wrong tenant, project, task or environment | Reject; zero partial writes |
| REG-LINK-04 | Wrong operation ID or outbox ID | Reject; no inferred link from Task ID |
| REG-LINK-05 | Wrong attempt number or request digest | Reject |
| REG-LINK-06 | Wrong acceptance/admission receipt digest | Reject |
| REG-LINK-07 | Wrong claim request ID, principal or JTI | Reject |
| REG-LINK-08 | Claim generation differs from the immutable admission-reservation pin | Reject; no ACK; a mutable later claim cannot replace the pinned generation |
| REG-LINK-09 | Registry claim generation confused with Task lease generation | Reject |
| REG-LINK-10 | Reused Grant JTI / Scheduler JTI / Directory JTI | Signer rejects Scheduler/Directory proof-JTI replay; Ledger rejects Grant-JTI replay in its atomic admission transaction |
| REG-LINK-11 | Idempotent Task replay with exact same linkage | Return original Task/receipt/link; no duplicate |
| REG-LINK-12 | Same Task/idempotency key with changed linkage | Conflict; no replay |
| REG-LINK-13 | Task exists but has no immutable Registry linkage | No Registry terminal receipt |
| REG-LINK-14 | Task is COMPLETED but Completion Review proof is incomplete/invalid | No Registry terminal receipt |
| REG-LINK-15 | Task nonterminal, UNKNOWN, NOT_FOUND or timed out | No ACK; no Scope Lock release |
| REG-LINK-16 | Ledger Registry receipt references wrong attempt/generation | TenantDirectory rejects ACK |
| REG-LINK-17 | Exact ACK replay | Idempotent; one ACK event |
| REG-LINK-18 | Conflicting ACK receipt replay | Conflict; existing ACK unchanged |
| REG-LINK-19 | Concurrent admission reservation and claim/reclaim race | One generation is pinned atomically; after pinning, reclaim is blocked until terminal ACK or an explicitly authorized fail-closed cancellation/recovery transition |
| REG-LINK-29 | Same reservation ID with same linkage digest | Idempotent; returns the same pinned claim tuple |
| REG-LINK-30 | Same reservation ID with changed linkage digest | Conflict; existing reservation and Scope Lock remain unchanged |
| REG-LINK-31 | Crash after reservation but before Signer/Grant/Ledger | Retry resumes the same reservation; UNKNOWN does not permit reclaim |
| REG-LINK-32 | Reservation cancellation while Ledger admission outcome is UNKNOWN | Reject cancellation; keep reservation and Scope Lock |
| REG-LINK-20 | Crash after Ledger Task commit, before Scheduler completion | Read-only exact-scope reconciliation; no duplicate Task |
| REG-LINK-21 | Crash after Directory ACK, before TenantRegistry unlock | Retry validates durable ACK and releases only same lock |
| REG-LINK-22 | Crash before Directory ACK | Scope remains locked; retry consumes same terminal receipt |
| REG-LINK-23 | Concurrent Scope Lock resolution | One immutable resolution event and one unlock |
| REG-LINK-24 | Scheduler queue item conflicts with canonical root/link | Queue item is quarantined; Registry/Ledger state unchanged |
| REG-LINK-25 | Grant signing or Ledger unavailable | Fail closed; Registry claim remains unresolved |
| REG-LINK-26 | Signer key rotation/revocation during issuance/replay | Explicit version/fence outcome; no stale Grant consumption |
| REG-LINK-27 | SQL failure after each Ledger write / Directory ACK write / TenantRegistry release write | Local transaction fully rolls back and retry is deterministic |
| REG-LINK-28 | Terminal receipt digest altered or completion-review provenance substituted | Reject; no ACK or Scope Lock release |

Tests must use real Durable Object seams where practical and inject failures after each persistence write. A test that mocks the Ledger receipt or merely shares a `taskId` is not sufficient evidence for cross-DO integration.

## 8. Implementation work packages and gate order

1. **Freeze source references:** keep exact PR heads in this document; refresh each before source work. No moving branch names are accepted as release evidence.
2. **RED contract tests:** add failing tests to Ledger and Directory consumer boundaries for missing/mismatched Registry linkage and invalid Registry terminal receipt.
3. **Ledger linkage (INT-01B):** introduce immutable linkage and atomic Task Admission Receipt/Task binding. Preserve ADR-003 proof chain and current Ledger keyset anti-rollback.
4. **Ledger Registry terminal receipt (INT-01C):** add separate exact-scope receipt derived from Task + Registry link + completion review.
5. **TenantDirectory exact ACK (INT-01D):** atomic receipt validation and ACK with claim-generation fencing.
6. **TenantRegistry Scope Lock gate (INT-01E):** resolve/unlock only after verified Ledger Registry receipt + Directory ACK; add crash/replay tests.
7. **Scheduler reconciliation:** adapt the existing bounded Scheduler queue to carry/reconcile canonical Registry identity; it must not create an alternate authority.
8. **Cross-DO test harness:** exercise actual TenantRegistry + TenantDirectory + Scheduler queue + Platform Signer + Ledger bindings at one immutable SHA, including crash/retry/race tests.
9. **Exact-head verification:** run full CI, secret-history scan, Sonar, and hostile review. No staging smoke/live migration without separate authorization.
10. Keep each implementation unit in its own Draft PR and base chain; do not merge/cherry-pick PR #599/#603/#635/#637/#638 wholesale.

## 9. Atomic source integration strategy

The implementation candidate is to be created from the latest verified TenantDirectory v15/v16 branch head (or its subsequent exact-head evidence-only descendant), not by merging the PR #599/#600/#603 stack wholesale.

1. Preserve PR #634's exact schema migration, claim-provenance, quarantine, and readiness behavior as an isolated source unit.
2. Keep PR #634's direct `tenant-directory` Grant verifier out of the selected final trust path. Replace only the admission-proof contract in a test-first change so Ledger expects the ADR-003 final `platform-admission-signer` Grant and both signed proof digests, while preserving the newer Ledger keyset anti-rollback and Task/Completion/Outbox behavior.
3. Port the independent `platform-admission-signer` Worker and durable issuance registry from the reviewed ADR-003 implementation as a distinct Worker/key domain. Do not copy PR #638's Task Admission routes into the existing Execution Start signer Worker.
4. Port the latest bounded Scheduler/Executor path from PR #603 as individually reviewed modules/hunks; keep the capacity predecessor #600 and reconciliation policy #610 in the dependency analysis. Do not downgrade current TenantDirectory/OrchestratorLedger source to PR #599 blobs.
5. Implement a Directory Policy Decision Receipt producer in the current TenantDirectory source. It must authorize current membership/policy and sign the exact canonical request + Registry linkage for the independent Platform Admission Signer; a TenantDirectory HMAC caller assertion alone is not the Directory Policy Receipt.
6. Implement Registry linkage, Ledger Registry terminal receipt, Directory exact ACK and TenantRegistry Scope Lock gate in separate atomic PRs in the order INT-01B through INT-01E.
7. For every port, record the original source SHA/blob, target parent SHA, changed-file overlap, behavior preserved, removed behavior (if any), and exact-head test evidence. A full-file replacement of `identity/tenant-directory.js` or `orchestrator-ledger.js` from an older branch is prohibited without line-by-line hostile reconciliation and explicit evidence.

The direct Grant model from PR #638/#634 remains a superseded/incompatible candidate until reworked to Architecture B. PR #635's signer-assertion operation and PR #637's unauthenticated-issuer test may be reused only after their precise role is mapped to the Directory receipt API and the agreed caller-authentication boundary.

## 10. Current v17 Reservation hold semantics (draft-only)

TenantDirectory schema v17 now persists an append-only Registry Admission Reservation and fences its Outbox row. This has an intentionally fail-closed consequence:

- Once a reservation is committed, the Outbox remains `LEASED`; the v17 Outbox fence rejects every subsequent row update.
- Lease expiry does not release the reservation. A later claim attempt returns `REGISTRY_OUTBOX_RECONCILIATION_REQUIRED`; it does not advance the claim generation or reclaim the row.
- There is no release, terminal-ACK, or recovery transition in v17. This is a documented draft limitation, not a completed operational lifecycle.
- The Reservation API is not yet wired into the Directory Signer or Scheduler, and no production caller or live Durable Object migration is authorized. It must remain unused in production until the next atomic work package supplies and verifies the signed terminal/ACK path.
- Only a later, separately reviewed transition backed by the Registry terminal receipt, Ledger evidence, exact Directory ACK, and Scope Lock completion gate may release or finalize this reservation. Lease timeout, retry, UNKNOWN, or operator convenience must never bypass that proof.

The v17 regression suite explicitly exercises the expired-lease outcome and verifies that the Outbox remains fenced. This is accepted fail-closed behavior for the draft primitive; it is not evidence that end-to-end Registry/Admission execution is operational.

## 11. Stop conditions

- Do not use PR #638's direct `tenant-directory` issuer contract as the final Ledger Grant while ADR-003 is in force.
- Do not extend the existing Tenant Execution Start signer as the Platform Admission Signer; preserve separate Worker, key domain, protocol and trust configuration.
- Do not add a Scheduler-side TenantDirectory claim call without the canonical root/link/reconciliation contract.
- Do not accept Task-level terminal receipt as proof of Registry operation/claim identity.
- Do not ACK or release Scope Lock on timeout, expiry, UNKNOWN, NOT_FOUND, nonterminal Task, missing completion proof, stale claim generation or any tuple mismatch.
- Do not equate any source/test/PR status with runtime deployment, production readiness or complete Master Brain integration.

**Current disposition:** Architecture B is selected. TenantDirectory schema v17 and the durable Registry Admission Reservation primitive are implemented in PR #646 as a draft-only, fail-closed boundary. The Directory Signer/Scheduler wiring, Ledger Registry-link persistence, Registry-specific terminal receipt, exact Directory ACK and Scope Lock completion gate remain **NOT IMPLEMENTED / NOT ACCEPTED**. This document is a design/contract gate, not evidence that the full path is operational.


## 12. Implementation addendum — 2026-12-12

The draft implementation chain now contains separate, reviewable boundaries:

- **Directory reservation:** PRs #646/#649 define the durable reservation and Ed25519 Directory Signer issuance/verification boundary.
- **Ledger Claim:** PRs #652/#654/#653 establish Ledger-owned Claim Intent/Receipt persistence, pre-Task sequencing, and replay after lease expiry.
- **Digest propagation:** PRs #657/#662 carry the verified `registryLinkageDigest` through Directory Policy, Platform Admission Grant, immutable Task Admission Receipt, and `task.admitted` outbox payload.
- **Ledger enforcement:** PR #664 requires the signed Grant digest to match the Ledger's own immutable Claim Receipt and audit evidence before Task creation.
- **Scheduler consumption:** PR #665 makes Scheduler read the canonical Admission ID/digest from Ledger and validate the same digest through Directory, Grant, Task Receipt, and outbox. Scheduler does not create or claim Registry operations.
- **Claim execution driver:** PR #666 adds a separate staging-only scheduled Worker that invokes the Ledger-owned batch method. The Ledger persists the keyset scan cursor; it advances only when the batch has no rejected candidates. A rejected candidate blocks cursor advancement and is retried rather than silently skipped.

The Scheduler's Ledger context read distinguishes:
- no Ledger Claim and no pending TenantRegistry root: non-Registry task;
- a pending TenantRegistry root or Claim Intent without a durable Claim Receipt: retryable pending state;
- one fully verified Claim Receipt: Registry-bound task with the canonical Admission ID and digest;
- ambiguous, corrupted, unavailable, or mismatched evidence: fail closed.

The claim driver is configured for **staging only**. The production root configuration is intentionally unchanged and currently lacks the TenantRegistry binding required by this path. No deployment or production mutation is authorized by this draft chain.

**Still NOT IMPLEMENTED / NOT ACCEPTED:** Registry-specific terminal receipt, exact Directory ACK, Scope Lock completion/release gate, Dashboard runtime identity, and evidence of end-to-end runtime operation. The PR chain remains Draft/Open/unmerged; CI success is not runtime acceptance or complete Master Brain integration.
