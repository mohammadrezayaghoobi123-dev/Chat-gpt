# Registry Terminalization — Code-Level Audit

Date: 2026-12-14

Repository: `mohammadrezayaghoobi123-dev/Chat-gpt`

Audit baseline: parent integration branch `feature/scheduler-directory-signer-linkage-20261213`, commit `69021f3644aa2b1a2b8d60ab0bbc871c90904046`.

This is a read-only audit. No runtime code, schema, migration, Worker binding, secret, Main, or Production resource was changed.

## Executive result

The active Scope Lock deletion rule approved by the project owner is already present in the current Registry completion path: the resolution event and immutable change receipt are inserted, then the exact active lock is deleted, all inside one `transactionSync` callback. A thrown error rolls the local transaction back. The implementation is therefore not missing the basic local atomic delete ordering.

The actual blockers are upstream proof and lifecycle gaps:

1. Ledger terminal evidence is reconstructed from mutable Task state, Admission Receipt, and (for COMPLETED) Completion Review evidence; there is no separately persisted, signed, immutable Terminal Receipt.
2. TenantDirectory's Registry operation receipt explicitly returns `terminal: false` and `sourceLedgerReceiptDigest: null`. The current Registry resolver requires `terminal === true`, `outboxState === ACKNOWLEDGED`, and `eventRevision >= 2`. The current Directory receipt method cannot satisfy those predicates.
3. Registry resolution accepts only `COMPLETED`; every other terminal state is returned as `TERMINAL_TASK_REQUIRES_ADJUDICATION`. No verified no-effect failure/cancellation taxonomy is implemented in this path.
4. `transitionTask` releases the execution lease when a Task becomes terminal, but the shown path does not require a general independent Terminal Attestation before that terminal transition.
5. TenantDirectory `authorizeProjectAction` currently snapshots membership and policy-scope epoch and returns the matched rule's effect, decision ID, policy version, rule version, and resource digest. It does not return an Evidence Policy ID/version/digest, risk tier, evidence-source requirements, or quorum thresholds.

## Exact code evidence

### A. Registry resolution and Scope Lock

File: `cloud-engineering-connector/tenant-registry.js`

- `TenantRegistry.resolvePermitAdmission` derives the operation scope, verifies the immutable admission root and active lock, then fetches Ledger and Directory evidence.
- The method rejects every Task state other than `COMPLETED` with `TERMINAL_TASK_REQUIRES_ADJUDICATION`.
- Directory evidence must be valid and match tenant, environment, operation, request digest, and attempt number. The resolver then requires `terminal === true`, `operationState === "COMPLETED"`, `outboxState === "ACKNOWLEDGED"`, and event revision at least 2.
- In the local `transactionSync`, the method re-reads and fences the root and lock, inserts the immutable `tenant.permit.admission.resolved` event at aggregate revision 2, inserts the change receipt, deletes only the matching `tenant_registry_operation_scope_locks` row, and verifies that no active lock remains.
- `loadPermitAdmissionResolution` reconstructs and validates the persisted receipt/event pair. A resolved operation that still owns a lock is treated as corruption; a missing lock without a valid receipt is also treated as corruption.

Conclusion: keep this transaction boundary and exact-row delete semantics. Do not add a separate pre-delete step, do not mutate the lock into a RESOLVED row, and do not delete the Root/Event/Receipt. Extend the resolution proof predicates and event taxonomy before broadening eligible outcomes.

### B. TenantDirectory Registry operation receipt

File: `cloud-engineering-connector/identity/tenant-directory.js`

- `getRegistryOperationReceipt` validates the operation root, attempt, outbox, acceptance event, audit event, and active scope lock.
- Its returned object currently hardcodes `terminal: false` and `sourceLedgerReceiptDigest: null`.
- It returns the latest operation event and outbox delivery state, but no terminal ACK receipt, ACK signature, Ledger receipt digest, or Directory terminal-event provenance.
- The method validates an active lock as part of its acceptance receipt integrity check; terminalization needs a separate read-only terminal-receipt lookup or an explicit terminal branch that does not weaken acceptance validation.

Conclusion: do not weaken `getRegistryOperationReceipt` to claim terminality. Add a distinct, immutable Directory terminal ACK receipt/event contract and a separate verifier for it. The ACK must bind the exact Ledger Terminal Receipt digest and all operation/attempt/admission/claim/reservation generations.

### C. Ledger terminal receipt and terminal transition

File: `cloud-engineering-connector/orchestrator-ledger.js`

- `getTerminalTaskReceipt` loads the Task and immutable Task Admission Receipt and validates their scope and consistency.
- For `COMPLETED`, it additionally validates the Completion Review request/receipt, report digest, reviewer provenance, and acceptance evidence.
- The method constructs the terminal receipt response from those records; the inspected implementation does not persist a distinct Ledger Terminal Receipt row/event with a dedicated Ledger terminal signature.
- `transitionTask` is lease-fenced and verifies worker identity, Task version/state, assignment, and lease generation. When the next state is terminal, it releases the execution lease in the same local transaction. The inspected terminal branch has no general verifier-attestation precondition covering every terminal outcome.

Conclusion: add a Ledger-owned terminalization transaction, immutable receipt, append-only event, and (when Registry-bound) Directory outbox. The worker transition must not be allowed to bypass that terminalization gate for Registry-bound Tasks. Preserve ordinary Task lifecycle semantics only where an explicit policy says Registry linkage is not required.

### D. Authoritative TenantDirectory policy decision

File: `cloud-engineering-connector/identity/tenant-directory.js`

- `authorizeProjectAction` evaluates membership status/version, policy-scope epoch, exact-resource-before-wildcard rule selection, effect, decision ID, policy version, rule version, and resource digest.
- It does not currently expose an immutable Evidence Policy snapshot or risk tier/quorum configuration.

Conclusion: extend the authoritative policy decision (not Scheduler input) with an immutable evidence-policy reference and digest. Bind the exact snapshot into the signed Registry admission authorization and immutable Ledger Admission Receipt. Scheduler must not select or lower the tier.

### E. Existing reconciliation and reviewer identities

Files:
- `cloud-engineering-connector/orchestrator-reconciliation-evidence.js`
- `cloud-engineering-connector/orchestrator-reviewer-identity.js`

- Reconciliation evidence is explicitly scoped to operation `reconcileExpiredLease`; it is not a general execution-effect attestation.
- Reviewer assertions are scoped to purpose `completion-review`; their existence does not prove a separate verifier deployment, independent evidence lineage, or quorum.

Conclusion: do not reuse either identity as a general Terminal Attestation without a separately proven trust boundary, purpose separation, and source lineage.

## Required implementation order

1. **Evidence inventory (read-only):** identify actual source systems, issuer identities, trust domains, collection paths, upstream lineage, timestamps, and immutable references. Sources that share an executor/log lineage count as one domain. If evidence is absent, outcome remains `UNKNOWN`.
2. **Policy snapshot:** add authoritative Evidence Policy ID/version/digest, risk tier, source-kind requirements, independent trust-domain quorum, freshness, skew, and conflict rules to TenantDirectory policy evaluation; bind the snapshot into admission signatures and the immutable Ledger Admission Receipt.
3. **Verifier boundary:** prove a separately deployed/read-only verifier authority and dedicated Ed25519 issuer/key purpose. If no existing Worker satisfies this boundary, stop for an explicit architecture trade-off; do not silently add a stateful service.
4. **Ledger terminalization:** persist and sign a Terminal Attestation verification result and Ledger Terminal Receipt atomically with Task terminal state, append-only event, Directory outbox, and exact lease-fence invalidation.
5. **Directory ACK:** verify the Ledger signature and attestation; atomically persist inbox/dedup, terminal event, immutable ACK, and Registry outbox.
6. **Registry resolution:** verify both signed receipts and exact root/lock/generation linkage; atomically persist Resolution Event and Receipt and delete only the matching active Scope Lock.
7. **Ledger final confirmation:** persist immutable confirmation of the signed Registry Resolution Receipt.

## Mandatory adversarial tests

- Registry transaction fails after event insert but before receipt insert: transaction rolls back; active lock remains.
- Registry transaction fails after receipt insert but before lock delete: transaction rolls back; no partial resolution is visible.
- Successful resolution deletes exactly one matching lock; Root/Event/Receipt remain immutable.
- Replay after successful resolution returns the same receipt and does not recreate or delete a different lock.
- Missing lock without a valid resolution receipt is an integrity hold.
- Duplicate or conflicting Directory ACK delivery is idempotent only for byte-identical scope and receipt digests.
- Ledger receipt signature invalid, revoked, expired, wrong issuer/purpose, or wrong key: reject/hold; no Directory ACK.
- Attempt, admission ID, task ID, project ID, claim generation, lease generation, reservation, linkage digest, or policy digest substitution: reject/hold.
- Missing evidence => UNKNOWN; any valid contradictory evidence => DISPUTED; quorum must not erase contradiction.
- FAILED/CANCELLED with independently supported NO_EFFECT may resolve only when policy allows; PARTIAL, UNKNOWN, or DISPUTED remains held unless an independently verified compensation/closure proof exists.
- Lease expiry alone never establishes quiescence or no effect.
- Crash/retry at each of the four local transaction boundaries produces no duplicate event/receipt and no premature Scope Lock release.

## Parent gate

PR #683 at parent head `69021f3644aa2b1a2b8d60ab0bbc871c90904046` has successful Cloud Engineering Connector CI and Full History Secret Scan runs, but its SonarQube Quality Gate reports 6.1% duplication on new code against a 3% maximum. Exact duplicated-block locations were not available in the accessible review payload. Do not make speculative refactors; obtain the precise Sonar component/file/line report before changing code.

## Release boundary

This audit does not authorize merge or deployment. No Main/Production changes, staging smoke, or secret reads were performed.
