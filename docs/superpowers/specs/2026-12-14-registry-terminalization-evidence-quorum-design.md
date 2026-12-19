# Registry Terminalization — Independent Verification & Evidence Quorum

**Date:** 2026-12-14  
**Status:** B+C architecture and active Scope Lock terminalization semantics approved by the user on 2026-12-14. Runtime implementation remains gated by the evidence-source, policy-authority, key-isolation, and migration audits in Section 13.  
**Repository scope:** `Chat-gpt`, follow-up branch stacked on PR #683.  
**Parent baseline:** `69021f3644aa2b1a2b8d60ab0bbc871c90904046`.

## 1. Purpose

Complete the Registry-bound Task lifecycle without allowing an Executor, Scheduler, Ledger status field, timeout, or expired lease to self-prove a terminal outcome.

The design combines:

- **B — Independent Evidence Verification:** every terminal outcome is evaluated by an authority that cannot mutate Task, Directory, or Registry state.
- **C — Evidence Quorum:** risk-sensitive operations require corroboration from distinct, provenance-verified trust domains. Quorum thresholds are bound to an immutable admission-time policy snapshot.

The protocol provides local atomicity, immutable receipts, at-least-once delivery, idempotent replay, and explicit reconciliation. It does not claim distributed ACID or absolute exactly-once delivery.

## 2. Repository findings that constrain the design

The current branch already contains useful but incomplete primitives:

1. `OrchestratorLedger.getTerminalTaskReceipt` reconstructs a version-2 receipt from the current Task row, Admission Receipt, and (for `COMPLETED`) Completion Review evidence. It computes a digest, but the inspected implementation does not persist a dedicated immutable Task Terminal Receipt or issue a Ledger terminal-receipt signature.
2. `OrchestratorLedger.transitionTask` performs lease-fenced Task transitions and releases the execution lease in the same local transaction when the new state is terminal. It does not yet require an independent Terminal Attestation as a precondition for every terminal state.
3. `TenantDirectory.getRegistryOperationReceipt` currently returns `terminal: false` and `sourceLedgerReceiptDigest: null`. The inspected TenantDirectory class exposes claim, reservation, and discovery methods, but no Registry terminal-ACK method.
4. `TenantRegistry.resolvePermitAdmission` already reads Ledger and Directory evidence, checks the Registry scope lock, and locally commits a resolution event/receipt before releasing the active lock row. However, it only accepts `COMPLETED`, expects Directory `terminal=true`, `outboxState=ACKNOWLEDGED`, and an event revision of at least 2, which the current Directory terminal API does not produce.
5. `loadPermitAdmissionResolution` currently validates a fixed `RESERVED → COMPLETED` resolution event and `ledger_task_completed` reason. It has no verified no-effect failure/cancellation resolution taxonomy.
6. TenantRegistry's active scope-lock row is protected by an immutable-row/guarded-delete trigger. **Do not rewrite it as a mutable status row.** Distinguish two classes explicitly: (a) evidence rows—the admission root, append-only events, and Resolution Receipts—which are never updated or deleted; and (b) the active Scope Lock row, which is coordination state, not evidence. The active coordination row may be deleted only through the existing guarded-release path, in the same local transaction that commits a valid immutable Resolution Receipt/Event. A missing active lock before such a receipt/event exists is an integrity failure; its absence after a valid committed resolution is expected. This preserves the existing lock model without leaving a resolved lock permanently blocking future operations.
7. The repository's existing completion reviewer and reconciliation-evidence mechanisms are useful precedents, but neither is automatically equivalent to the proposed Terminal Evidence Verifier or a multi-domain quorum.
8. No implemented Artifact Service or External Witness was established by this inspection. The protocol must not assume either exists. If required evidence cannot be retrieved and independently verified, the outcome is `UNKNOWN`.

These findings are based on the inspected PR #683 head. They are not claims about Main or Production runtime state.

## 3. Ownership and trust boundaries

| Authority | Owns | Must not own |
|---|---|---|
| Evidence Verifier | Evidence validation and signed Terminal Attestation | Task state, Directory ACK state, Registry lock state |
| Evidence Sources | Their own signed observations/artifact provenance | Final Task or Registry outcome |
| OrchestratorLedger | Task state, immutable Task Terminal Receipt, terminal event/outbox, Registry-resolution confirmation | Independent proof of its own Task outcome |
| TenantDirectory | Registry claim/reservation history, immutable terminal inbox/ACK, Registry delivery outbox | Task state or Registry resolution |
| TenantRegistry | Acceptance root, active Scope Lock, immutable Resolution Receipt/Event | Executor evidence generation or Task state |
| Admission Policy Authority | Risk classification and immutable Evidence Policy snapshot | Runtime outcome adjudication |

### 3.1 Evidence Verifier isolation

The verifier must be a distinct execution/security boundary from the Executor, Scheduler, and Ledger state writer. It must:

- use a dedicated issuer identity and environment-specific signing keyset;
- have read-only access to evidence sources and no write access to Task, Directory, or Registry state;
- reject evidence whose provenance is only the Executor's own assertion or the Ledger's own status;
- emit a signed, bounded Terminal Attestation or a typed non-success result;
- never convert missing, stale, unavailable, or contradictory evidence into success.

Do not create a new stateful microservice or database by default. The preferred implementation is a stateless verifier module/route hosted by an already-existing Worker that is independently deployed from the Ledger state writer (the existing Platform Admission Signer Worker is the first candidate to assess). It must use a dedicated verifier issuer identity and key purpose, separate from that Worker's admission-grant signing keys, and must not gain Task/Directory/Registry mutation authority. This reuses an existing service boundary while keeping the verifier logically and cryptographically distinct. If no existing Worker can satisfy the isolation and read-only requirements, stop and present the service-boundary trade-off before adding a new deployment. Reusing the current Completion Reviewer alone is insufficient unless its runtime/process isolation from the Task state writer is demonstrated; a separate key alone is not enough.

### 3.2 Source independence

A source is independent only when its issuer, collection path, trust domain, and upstream data lineage are independently established. Two agents reading the same log, two signatures over the same Executor claim, or two tools backed by the same upstream are one trust domain, not two.

The Evidence Policy snapshot must identify accepted source kinds, trust-domain rules, freshness bounds, and the required quorum. A valid contradiction between sources produces `DISPUTED`; a missing required source produces `UNKNOWN`. Majority vote must not silently erase a valid contradiction.

### 3.3 Existing reviewer and policy boundaries

- `orchestrator-reviewer-identity.js` already verifies Ed25519 reviewer assertions under the dedicated `completion-review` purpose, issuer `master-brain-reviewer`, audience `orchestrator-ledger`, and reviewer-specific key registry. This is a useful independent-review primitive, but its current claims are bound to commit/evidence/policy version and completion-review operations. It is not yet a general-purpose Terminal Attestation issuer, and code inspection alone does not establish a separate process/deployment boundary.
- The Directory Signer currently obtains its authorization decision from TenantDirectory's `authorizationStore.authorizeProjectAction` and signs `policyScopeEpoch`, `policyRuleVersion`, `policyRuleResourceDigest`, and `policyDecisionId`. This is the existing policy-decision boundary and is the preferred integration point for an admission-time Evidence Policy snapshot, rather than introducing an unconnected policy service.
- The current authorization decision does not expose a risk tier, Evidence Policy ID/version/digest, source-kind requirements, or quorum thresholds. Those fields must be added by the authoritative TenantDirectory policy evaluation and bound by the Directory Signer receipt, Platform Admission Grant, and immutable Ledger Admission Receipt. Scheduler input must never choose or downgrade them.
- The current completion reviewer and reconciliation-evidence signer must not be counted as independent quorum sources until their deployment boundary, key ownership, source lineage, and actual evidence collection path are separately verified.

## 4. Admission-time Evidence Policy

Risk classification is determined by the authoritative admission-policy decision, not by caller, Scheduler, Executor, or Ledger input.

The admission proof chain must bind an immutable policy snapshot containing at least:

- `evidencePolicyId`
- `evidencePolicyVersion`
- `evidencePolicyDigest`
- `riskTier` (`R0`, `R1`, or `R2`)
- `requiredSourceKinds`
- `minimumDistinctTrustDomains`
- `minimumSupportingSources`
- `maximumEvidenceAgeMs`
- `maximumClockSkewMs`
- `conflictMode` (the default and recommended value is `ANY_VALID_CONTRADICTION_HOLDS`)
- `effectDispositionPolicy`

The snapshot digest and version must be bound into the signed admission proof and immutable Ledger Admission Receipt. Terminalization uses that exact snapshot; it cannot downgrade risk or silently load a newer policy after work has started.

Recommended conservative policy defaults, subject to the actual source inventory and policy approval:

| Tier | Verification | Minimum independent trust domains |
|---|---|---:|
| `R0` | Independent Verifier | 1 |
| `R1` | Verifier + corroboration | 2 |
| `R2` | Mandatory multi-source Quorum | 3 |

The exact support threshold, source-kind combination, and risk mapping remain policy data, not hardcoded branches in Scheduler or Ledger. An R2 operation cannot fall back to R0/R1 when a source is unavailable.

## 5. Evidence data contracts

### 5.1 Evidence Bundle manifest

The Evidence Bundle is a bounded manifest of immutable references and digests, not a bucket for raw secrets or unbounded logs.

Each source entry must identify:

- `sourceId`, `sourceKind`, `issuerId`, `keyId`, `trustDomainId`;
- `observedAt`, `expiresAt` or policy freshness basis;
- `payloadDigest` and a bounded immutable `evidenceRef` where retrievable;
- `signature` or verifiable source receipt;
- `lineageDigest` and declared upstream dependencies.

The manifest binds the exact Task/Admission/Attempt/Lease/Registry operation scope and the admission-time Evidence Policy digest. Raw credentials, private keys, bearer tokens, and sensitive raw artifacts must not be copied into receipts or audit rows.

### 5.2 Terminal Attestation

The Evidence Verifier issues an Ed25519-signed attestation with strict exact-key validation and canonical serialization. Required claims:

- protocol version and unique `attestationId` / `jti`;
- tenant, project, task, task-admission and operation identities;
- `attemptNumber`, execution `leaseGeneration`, Registry `claimGeneration`, and reservation identity where applicable;
- `registryLinkageDigest` when Registry-bound;
- `evidenceBundleDigest`, `evidencePolicyId`, `evidencePolicyVersion`, `evidencePolicyDigest`;
- `riskTier`, `decision` (`SUPPORTED`, `REJECTED`, `DISPUTED`, `UNKNOWN`);
- `taskOutcome` and `effectDisposition`;
- distinct trust-domain count and a digest of the verified source decisions;
- issuer, key ID, issued-at, expiry, and signature.

The Verifier's decision vocabulary is not the Task state vocabulary. `SUPPORTED` means the claimed outcome is supported by policy-compliant evidence; it does not itself mutate a Task.

### 5.3 Task Terminal Receipt

After verifying the Terminal Attestation, Ledger atomically records:

- terminal Task state and version;
- immutable Task Terminal Receipt;
- append-only terminal event;
- Directory terminal-delivery outbox row for Registry-bound Tasks;
- invalidation/release of the execution lease under the exact existing lease-generation fence.

The Ledger receipt binds the attestation digest, admission receipt digest, Task identity, Attempt, lease generation, Registry claim generation, linkage digest, terminal state, effect disposition, and policy digest. It is signed by a dedicated Ledger terminal-receipt key, not by worker-assertion or admission-grant keys.

The Task Terminal Receipt is immutable and unique per logical Task terminalization. A retry returns the original receipt bytes/identity; a changed scope, attestation, outcome, or generation is a conflict and enters reconciliation.

### 5.4 Directory Terminal ACK

TenantDirectory accepts a Ledger Terminal Receipt through a dedicated internal method. In one local SQLite transaction it must:

1. verify the Ledger receipt signature and the attached Evidence Verifier attestation;
2. match the immutable acceptance root, operation/outbox/attempt, task admission, linkage digest, reservation assertion, claim generation, and environment;
3. deduplicate by stable terminal receipt identity and digest;
4. append a terminal event and immutable Directory ACK;
5. create a Registry-delivery outbox record.

The Directory ACK is separately signed by a Directory terminal-ACK key and binds the Ledger receipt digest, attestation digest, operation scope, task admission, attempt, claim generation, lease generation, linkage digest, terminal outcome, effect disposition, and Directory event identity.

A duplicate exact receipt returns the original ACK. A changed receipt under the same identity is a hard conflict. No Directory ACK is emitted for `UNKNOWN`, `DISPUTED`, or an invalid signature.

### 5.5 Registry Resolution Receipt

TenantRegistry must verify both:

- the signed Ledger Task Terminal Receipt and its Evidence Verifier Attestation; and
- the signed Directory Terminal ACK that references the exact Ledger receipt digest.

It then rechecks the immutable Registry acceptance root and current Scope Lock owner inside its local transaction. The transaction appends the Resolution Event and immutable Resolution Receipt, records both source receipt digests and the policy digest, and only then deletes the active Scope Lock row under the existing release guard.

The Resolution Receipt is signed by a dedicated TenantRegistry key. It is idempotent by deterministic operation identity and exact source-receipt digests. A concurrent or replayed request returns the same receipt; different digests for an already resolved operation are corruption/conflict, never a replacement.

### 5.6 Ledger Registry-resolution confirmation

Ledger verifies the signed Registry Resolution Receipt and persists an immutable confirmation linked to the Task Terminal Receipt and Registry claim intent. The Task may be terminal before this confirmation, but its Registry status remains `PENDING` until the confirmation commits.

## 6. Outcome and side-effect semantics

Keep Task state separate from operation effect disposition.

| Task outcome | Effect disposition | Evidence result | Registry behavior |
|---|---|---|---|
| `COMPLETED` | `COMMITTED` | `SUPPORTED` | Eligible for resolution, subject to all receipt and policy checks |
| `COMPLETED` | `NO_EFFECT` | `SUPPORTED` | Contradictory outcome/effect pair; reject terminalization and retain Scope Lock |
| `COMPLETED` | `PARTIAL` | `SUPPORTED` | Incomplete effect; reject terminalization and retain Scope Lock |
| `FAILED` | `COMMITTED` | `SUPPORTED` | Contradictory outcome/effect pair; reject terminalization and retain Scope Lock |
| `FAILED` | `NO_EFFECT` | `SUPPORTED` | Eligible for terminal no-effect resolution, subject to all receipt and policy checks |
| `FAILED` | `PARTIAL` | `SUPPORTED` | Reconciliation hold; no resolution or lock release |
| `CANCELLED` | `COMMITTED` | `SUPPORTED` | Contradictory outcome/effect pair; reject terminalization and retain Scope Lock |
| `CANCELLED` | `NO_EFFECT` | `SUPPORTED` | Eligible for terminal no-effect resolution, subject to all receipt and policy checks |
| `CANCELLED` | `PARTIAL` | `SUPPORTED` | Reconciliation hold; no resolution or lock release |
| Any | Any | `UNKNOWN` or `DISPUTED` | Reconciliation hold; no resolution or lock release |
| Any | Any | `REJECTED` | Reject terminalization; do not release Scope Lock |
| Any unlisted or malformed pair | Any | Any | Default-deny: reject; do not release Scope Lock |

The permitted `SUPPORTED` pairs are exactly `COMPLETED+COMMITTED`, `FAILED+NO_EFFECT`, and `CANCELLED+NO_EFFECT`. No implicit coercion or fallback mapping is allowed. A partial effect remains held; it cannot be treated as `NO_EFFECT` merely because a retry, compensation request, or cleanup command was issued. A future compensation protocol must introduce its own explicit, independently verified disposition and versioned contract before any partial-effect resolution can be allowed.

A retry-exhaustion counter, timeout, command acknowledgement, process exit code, or missing artifact is not sufficient proof of `NO_EFFECT`.

A Task can be terminal while the Registry operation is still `PENDING` or `RECONCILIATION_HOLD`. Do not report Registry completion until Ledger verifies the Resolution Receipt.

## 7. Lease and fencing rules

Keep these identities distinct:

- `attemptNumber`: logical execution attempt;
- `leaseGeneration`: Ledger execution-lease fence;
- `claimGeneration`: TenantDirectory Registry-outbox claim fence.

Lease expiry alone never releases a Registry Scope Lock or proves that execution stopped.

A terminal proof must refer to the exact persisted generations. Evidence from an older generation cannot close a newer claim. If a lease expired, late terminal evidence is accepted only when the independent runtime evidence proves that the effects were fenced/quiesced under the same generation and no successor generation or conflicting effect exists. Otherwise the result is `UNKNOWN` and remains in reconciliation.

## 8. Atomic boundaries and delivery

### A. Ledger local transaction

Verify the signed attestation before entering the transaction. Inside one `transactionSync` transaction: re-read Task, Admission Receipt, execution Lease and Registry claim intent; enforce version and generation fences; persist terminal Task state, immutable receipt, event and Directory outbox; invalidate the execution lease; read back all rows. Any mismatch rolls back all writes.

### B. TenantDirectory local transaction

Verify source receipts before mutation, then re-read the acceptance root, reservation, claim event and outbox under one local transaction. Insert terminal inbox/dedup record, ACK receipt, append-only event and Registry outbox atomically. No network call occurs inside `transactionSync`.

### C. TenantRegistry local transaction

Fetch/verify Ledger and Directory receipts outside the local transaction. Inside `transactionSync`, re-read acceptance root and Scope Lock, reject concurrent change, append Resolution Event/Receipt, and delete only the matching active lock row. Existing guarded-release trigger remains mandatory.

### D. Ledger confirmation transaction

Verify the Registry Resolution Receipt, then atomically persist the immutable confirmation and its event. Replays return the original confirmation; digest substitution is rejected.

Delivery is at-least-once. Each receiver uses an inbox/unique key and stable receipt identity. A timeout is an unknown delivery result, not a negative acknowledgement. Retries retrieve or replay the same immutable receipt; they do not mint new generations or replace evidence.

## 9. Failure semantics

- Ledger commits receipt but loses response: Directory retries with the same receipt; Ledger returns the same receipt.
- Directory commits ACK but loses response: Registry delivery retries; Directory returns the same ACK.
- Registry commits resolution but loses response: retry returns the same Resolution Receipt; the Scope Lock must already be absent only when the validated receipt/event exists.
- Ledger loses Registry confirmation response: query/replay the same Registry Resolution Receipt and persist the same confirmation.
- Any identity/digest/generation mismatch: `DISPUTED` or hard integrity error; no lock release.
- Missing source or unavailable verifier: `UNKNOWN`; keep the operation fenced.
- Key revoked or invalid signature: reject; do not fall back to an older key unless its status is explicitly `verify_only` and policy permits historical verification.
- Verifier or source disagreement: `DISPUTED`; no majority override of a valid contradiction.
- Scope Lock missing without a valid Resolution Receipt/Event: Registry integrity failure; never recreate or silently repair the lock based only on a timeout or inferred state.
- After a valid Resolution Receipt/Event commits, absence of the active Scope Lock is expected because the guarded release is part of the same local transaction. The immutable admission root, events, and receipt remain the audit record.
- A stale or duplicate active Scope Lock row after a valid resolution is an integrity failure; do not silently delete it outside the guarded resolution transaction.

## 10. State model

Separate the following state dimensions:

- **Task lifecycle:** existing Task states, with every terminal transition gated by a valid Terminal Attestation and immutable Ledger Terminal Receipt.
- **Evidence decision:** `SUPPORTED | REJECTED | DISPUTED | UNKNOWN`.
- **Registry operation lifecycle:** `RESERVED | TERMINAL_PENDING | RESOLVED | RECONCILIATION_HOLD`.
- **Ledger Registry linkage:** `NOT_REQUIRED | CLAIM_PREPARED | CLAIMED | ADMITTED | TERMINAL_RECEIPT_ISSUED | DIRECTORY_ACK_CONFIRMED | REGISTRY_RESOLVED | RECONCILIATION_HOLD`.

Do not overload the existing `orchestrator_execution_start_attempts` table. Add new tables only where they represent a distinct immutable receipt, inbox/outbox, or state machine.

## 11. Required regression and adversarial tests

1. Terminal Task transition without Attestation is rejected for every terminal Task state.
2. Valid R0 attestation succeeds; R1/R2 without required distinct trust domains returns `UNKNOWN`.
3. Two sources sharing one trust-domain/lineage digest count as one source.
4. A valid contradictory source yields `DISPUTED`, even if other sources support the claimed outcome.
5. Executor self-assertion and Ledger Task status alone cannot satisfy evidence policy.
6. Wrong tenant/project/task/admission/operation/linkage digest is rejected.
7. Attempt, claim-generation, lease-generation, or reservation substitution is rejected.
8. Expired lease with proof of prior quiescence is accepted only under the exact policy; absent proof remains `UNKNOWN`.
9. Crash after Ledger commit before response replays the same Terminal Receipt.
10. Crash after Directory ACK commit before response replays the same ACK and creates no duplicate Registry effect.
11. Registry refuses resolution without both valid signed receipts.
12. Registry resolution commit is atomic with event/receipt and guarded active-lock deletion.
13. Failure/cancellation with verified `NO_EFFECT` can resolve; partial effect remains held without a policy-approved compensation/closure attestation.
14. Resolution replay returns the exact same receipt; changed receipt digests conflict.
15. Ledger cannot mark Registry linkage `RESOLVED` without verifying Registry's signed Resolution Receipt.
16. Key rotation, verify-only grace, revoked keys, expiry, clock skew, malformed exact-key schemas, and cross-environment replay are tested.
17. No test or implementation assumes an Artifact Service or External Witness exists; missing required source is `UNKNOWN`.
18. Exhaustively test all nine pairs in the `Task outcome × Effect disposition` matrix. Only `COMPLETED+COMMITTED`, `FAILED+NO_EFFECT`, and `CANCELLED+NO_EFFECT` may be eligible when evidence is `SUPPORTED`; all other pairs must reject or hold without Scope Lock release.
19. Test the Scope Lock distinction: evidence rows cannot be updated/deleted; active lock deletion succeeds only through the guarded release in the same transaction as the valid Resolution Receipt/Event; injected failure rolls back both resolution evidence and lock deletion; lock absence without resolution evidence is an integrity failure.

## 12. Non-goals and safety boundaries

- No Main or Production changes.
- No merge, deployment, or staging smoke as part of this design slice.
- No secret reads or raw credential persistence.
- No cross-service ACID or exactly-once network claim.
- No mandatory human approval for the normal automated path. `RECONCILIATION_HOLD` is a system-managed safe state that can be cleared automatically when sufficient new evidence becomes available; manual adjudication is an optional exception path.
- No update or deletion of immutable evidence rows (admission root, append-only events, terminal/ACK/resolution receipts). The active Scope Lock is coordination state, not evidence; it may be deleted only by its existing guarded-release mechanism in the same local transaction as the valid Resolution Receipt/Event.
- No implementation claim for Artifact Service or External Witness until a real implementation and contract are verified.

## 13. Acceptance gates before runtime implementation

- Confirm the authoritative admission-policy issuer and prove that its risk/policy snapshot can be bound into the signed admission chain.
- Inventory actual independent evidence sources and prove their trust-domain independence; do not configure quorum counts against imaginary sources.
- Pin exact Ed25519 key ownership, environment bindings, rotation/verify-only/revocation rules, and canonical serialization for all four receipt issuers.
- Specify the exact schema migrations, indexes, append-only triggers, inbox/outbox uniqueness keys, and idempotency identities.
- Add a dedicated Terminalization plan with red-green tests for each local transaction and cross-service crash boundary.
- Parent PR #683 exact-head Cloud Engineering Connector CI and Full History Secret Scan now pass on `69021f3644aa2b1a2b8d60ab0bbc871c90904046`; its SonarQube duplication gate remains failed at 6.1% against a 3% limit and must be fixed or explicitly accepted before treating that parent as fully review-ready.
- Keep all changes on this follow-up branch and draft PR; do not merge or deploy.


## 14. Decision record — active Scope Lock release

**Decision:** Approved by the user on 2026-12-14.

After a valid Registry Resolution is durably committed, TenantRegistry deletes only the exact active coordination row in `tenant_registry_operation_scope_locks`. The immutable admission root, append-only lifecycle events, and immutable Resolution Receipt remain retained as the permanent audit trail.

The release operation has the following non-negotiable transaction contract:

1. Re-read and verify the immutable admission root and exact active Scope Lock owner inside the Registry's local transaction.
2. Verify the signed Ledger Terminal Receipt, the attached independent Terminal Attestation, and the signed TenantDirectory Terminal ACK against the same task/admission/operation/attempt/claim-generation/lease-generation/linkage/policy scope.
3. Append the Resolution Event and immutable Resolution Receipt in that same local transaction.
4. Delete only the exact Scope Lock row owned by the resolved operation, using the guarded release path.
5. Verify that the exact active row is absent before commit. Any failed insert, trigger, delete, or postcondition check aborts the transaction; the active lock remains.
6. On exact replay, return the original immutable Resolution Receipt. A missing lock without a valid matching Resolution Receipt is an integrity failure, never an implicit success.
7. A timeout, expired lease, missing evidence, invalid signature, conflicting evidence, or partial/unknown effect disposition cannot release the lock.

The current implementation's release trigger and resolution validator are narrower: they hard-code `COMPLETED` and the legacy `ledger_task_completed` event contract. They must not be weakened with a broad delete permission. A future migration must replace that narrow predicate with a verified terminal-receipt contract that explicitly enumerates policy-approved terminal/effect dispositions. Until then, only the existing COMPLETED path is supported and all other outcomes remain held.

This decision does not authorize deletion or mutation of admission roots, events, or receipts, and does not authorize Main/Production changes, merge, or deployment.


## 15. Repository evidence-source and policy-authority audit (2026-12-14)

The implementation inventory was checked against the current PR #683 base branch, including the actual verifier modules, TenantDirectory policy method, Registry resolution path, and focused tests.

### 15.1 Existing evidence mechanisms — exact limits

- `orchestrator-reviewer-identity.js` verifies Ed25519 assertions with issuer `master-brain-reviewer`, audience `orchestrator-ledger`, and key purpose `completion-review`. Its claims bind reviewer identity, executor identity, commit SHA, evidence digest, review request, Task/lease generation, policy version, review outcome, and report digest. This is a completion-review contract, not a generic Task Terminal Attestation. The inspected code does not prove that reviewer collection and execution evidence originate from independent trust domains.
- `orchestrator-reconciliation-evidence.js` verifies an issuer allowlist and Ed25519 keys, but fixes audience `orchestrator-ledger` and operation `reconcileExpiredLease`. Its claims bind previous owner and prior generation. It is not proof of task success/failure or an external effect.
- Executor/worker assertions authenticate the worker's authorized request. They cannot independently corroborate that worker's own execution result.
- Ledger Task and Outbox rows are authoritative lifecycle records, but are not independent witnesses of an external effect.
- TenantDirectory and TenantRegistry records establish admission, claim, reservation, and control-plane transitions. They are useful corroborating control-plane evidence, not independent observations of external execution effects.
- No Artifact Service or External Witness implementation/contract was found in the inspected repository tree. Their existence, independent deployment, source lineage, and keys remain unverified.

**Conclusion:** no currently inspected source is yet countable as an independent terminal-outcome trust domain under B+C. The current runtime must not claim Evidence Quorum support. Where the policy-required independent evidence cannot be obtained, the terminal evidence decision is `UNKNOWN` and the Registry Scope Lock remains held.

### 15.2 Actual TenantDirectory policy contract

The inspected `TenantDirectory.authorizeProjectAction` currently returns membership identity/version, policy scope epoch, effect, decision ID, policy version, policy-rule version, and policy-rule resource digest. It does not return or persist the proposed Evidence Policy ID/version/digest, risk tier, required source kinds, trust-domain quorum, evidence freshness limits, contradiction mode, or effect-disposition rules.

Accordingly, the Evidence Policy fields in this design remain a proposed contract. They must be introduced through an authoritative, audited TenantDirectory policy path and cryptographically bound through Directory Signer, Platform Admission Grant, Ledger Admission Receipt, and `task.admitted`. Scheduler/Executor supplied values are untrusted and cannot select or lower policy.

### 15.3 Registry release predicate

The inspected `tenant_registry_operation_scope_locks_release_guard` currently requires the revision-2 `tenant.permit.admission.resolved` event, `to_state='COMPLETED'`, the legacy `ledger_task_completed` receipt identifier, and a matching admission request digest. The existing `resolvePermitAdmission` path validates and inserts its resolution evidence before deleting the active lock, and replay checks the retained receipt.

Do not loosen this trigger to a generic terminal-state allowlist. Replace the legacy predicate only in the same migration/implementation slice that verifies signed Ledger Terminal Receipt, signed Directory ACK, exact immutable root and exact lock owner, plus the policy-approved outcome/effect disposition. Event/receipt insertion and exact lock deletion must remain in one Registry transaction; any failure aborts and retains the lock.

### 15.4 Exact-head verification update

- The last fully observed PR #693 verification snapshot was head `0915cf36e80b38ebcf3c8a94c1617fb034d53282`.
- Full History Secret Scan run `49256246189` succeeded on that exact SHA only.
- SonarQube Quality Gate passed on that exact PR #693 snapshot: 0 new issues, 0 accepted issues, 0 new dependency risks, 0 security hotspots, and 0.0% new-code duplication. This is documentation-only quality evidence, not runtime correctness.
- These results do **not** apply to later commits. Read current PR metadata and exact-SHA workflow runs before claiming a current-head result; every documentation update creates a new head requiring a new scan.
- Parent PR #683 exact head `69021f3644aa2b1a2b8d60ab0bbc871c90904046`: Cloud Engineering Connector CI run `49241525948` and Full History Secret Scan run `49241526165` both succeeded on that exact SHA.
- Parent PR #683 SonarQube Quality Gate remains failed at 6.1% new-code duplication versus the 3% limit. The accessible bot report does not include duplicated-block locations; no speculative refactor is authorized.
- PR #693 remains Draft/Open/Unmerged and documentation-only. No runtime change, merge, deployment, staging smoke, Main/Production mutation, or secret read occurred.
