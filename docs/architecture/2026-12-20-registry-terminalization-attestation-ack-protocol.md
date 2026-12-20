# Registry-bound Task Terminalization, Directory ACK, and Scope Release Protocol

**Status:** design contract only; not implemented. Rebased candidate; no operational authority is implied.  
**Baseline:** Chat-gpt PR #760 head `eea9f1a2854e2fd04ea3d5d9116fbc5d206148d3` (refreshed 2026-12-20)  
**Scope:** OrchestratorLedger, TenantDirectory, TenantRegistry  
**Safety:** no merge, deploy, production mutation, or main-branch change is authorized by this document.

## 0. Cross-repository authority inventory (2026-12-20)

This inventory is deliberately bounded to the inspected default-branch artifacts. It does not claim that uninspected private services or external key-management systems do not exist; absent evidence is recorded as **UNKNOWN / NOT ESTABLISHED**, not as proof of non-existence.

| Candidate repository / evidence | Observed state | Terminalization implication |
|---|---|---|
| `mohammadrezayaghoobi123-dev/master-brain-security-engine`, current `main` tree and README | The repository tree contains only `README.md`. README describes bootstrap-only status; scanner code, workflow dispatch, Sigstore signing, and target-object intake are not implemented. README points to `Master_Brain/docs/specs/2026-12-09-trusted-security-gate-a-b-design.md` as the approved design, but that exact path is absent from the inspected `Master_Brain/main` tree. | It is not currently an operational Terminal Attestor or Artifact Verifier, and the referenced governing design document is not available at the stated path. |
| `mohammadrezayaghoobi123-dev/gitleaks-controller-lab`, `docs/evidence/2026-12-08-workflow-dispatch-proof.md` | Demonstrates a narrow lab workflow-dispatch/reconciliation experiment. The evidence explicitly excludes App Check creation, publisher authenticity, and end-to-end security-gate readiness. | It is lab evidence only; it does not supply independent signing, terminal attestation, or artifact verification. |
| `mohammadrezayaghoobi123-dev/Master_Brain`, `docs/PRODUCTION_READINESS_EVIDENCE_AUDIT.md` | Historical audit dated 2026-12-01, audited revision `68d59c046c8fb5e6084fdc415ebc52de413d7581`, decision NOT APPROVED. It records production readiness as incomplete and distinguishes UNKNOWN from PASS. | Useful historical evidence discipline, but not a live Terminal Attestor or Artifact Verifier implementation. |

**Result:** On the inspected repository evidence, neither an independently operated Terminal Attestor nor an operational Artifact Verifier has been established. This is a blocking prerequisite for G0/G1. Do not synthesize either authority inside OrchestratorLedger, TenantDirectory, TenantRegistry, or the existing lab controller.

The evidence inventory must be refreshed when either service is implemented or an external authority is formally connected. A later implementation must provide immutable issuer identity, independently controlled key custody, verifiable policy/rotation/revocation evidence, signed artifact receipts, and hostile cross-repository conformance tests before the relevant gate can move from UNKNOWN to PASS.

### 0.1 Rejected Ledger-owned terminal-receipt experiment (2026-12-20)

A later branch experiment was found in the former PR #760 head `b1c25131d5c1c7ad0ef3917a07943a93cd19cd86` and its merged history. It introduced `identity/orchestrator-registry-terminal-receipt.js` with `iss = orchestrator-ledger`, a Ledger-owned private signing-key binding `ORCHESTRATOR_LEDGER_REGISTRY_TERMINAL_PRIVATE_JWK`, a Ledger issuance API, a TenantRegistry verifier, and a TenantDirectory schema-v19 terminal-ACK receipt path. This makes Ledger the signer of its own terminal conclusion; it is **not** an independent Terminal Attestor and is rejected by the trust boundary in this protocol.

The same experimental head failed Cloud Engineering Connector CI run `50606567916`: 470/513 tests passed and 43 failed. The log included migration/integrity failures such as a trigger referencing `tenant_directory_registry_admission_reservations` before the table existed and a trigger referencing a missing `NEW.request_digest` column. The failure is historical evidence for that now-reverted tree, not a result for the current baseline.

The active PR #760 branch tree was restored by rollback commit `afbeb0f05aa9331dbe5128318ace85ce8b358561` to the historical-proof-only line (`8599ecdc4cfcf903b4284cccbf10eee99298d1a4`) with one additional test-fixture correction. The rollback is non-destructive: the experimental commits remain reachable in Git history, but the active tree no longer contains the Ledger terminal signer, its implementation plan, or the Directory terminal-ACK implementation. CI for the rollback head is queued and remains **UNKNOWN** until it completes.

---

## 0.2 Related MBREG1 architecture evidence and Decision Register gap

The missing 2026-12-09 A/B security-gate design was not found in `Master_Brain/main` or the inspected security branches. The following related artifacts exist, but all remain draft/unmerged and must not be treated as approved Production authority:

- Master_Brain PR #42, head `da28ce05ee2982017edb9775b917d2cca2c7537f`: Trust Bundle authority-isolation ADR. It conditionally prefers a separately administered Trust Bundle Authority and Trust Bundle Version-Floor Witness; it explicitly selects no provider and proves no operational independence.
- PR #31, head `2b4775ef14530eabce39664913717f1672be5344`: provider-neutral MBREG1 witness transaction/recovery state machine; provider, account, topology, recovery authority, key custody and operational SLO remain non-decisions.
- PR #41, head `6241741f91c2f1e4f8c223023acab7e245295e0c`: Trust Bundle R1 schema/contract and 36 declarative vectors, marked SPECIFIED_NOT_EXECUTED.
- PR #43, head `fd0d4519e71c19f04a25be52700db9ae94a8acf5`: TBFW contract and 20 declarative vectors, also SPECIFIED_NOT_EXECUTED.
- PR #47, head `951123befdead6634189c47417965adf88344a6d`: TLA+ model. Exact-head TLC run `49545009012` passed five bounded safety configurations, three conditional-liveness properties and a root-activation reachability probe. Exact-head Runtime Build and Contract CI `49562183014` passed PostgreSQL integration, dependency audit, Compose validation, container build and smoke; Root CI `49562183060` passed the repository checks. This is bounded model/CI evidence, not proof of provider durability or real-world trust independence.
- PR #53, head `5061ff8be3cab647da24af261e0aabfb616d5f28`: a follow-on recovery-invariant correction, still Draft/unmerged.

The current `Master_Brain/main` `docs/DECISIONS.md` blob `bf1771fb23aa62eb61159ec79dad22d8aa7f064b` contains only DEC-001 (documentation monorepo) and DEC-002 (no secrets in repo). It contains no accepted MBREG1 decision approving TBA/TBFW authority separation, provider/administrative independence, witness operations, key custody, recovery authority, or production activation. Decision templates exist, but no matching accepted decision record was found in the inspected tree.

**Disposition:** these PRs are design candidates and evidence artifacts, not the missing approved A/B design or an authoritative security Decision Register. Do not infer approval from a successful TLC run or green documentation CI. A canonical decision owner, accepted ADR/decision record, and exact cross-repository source pins are still required before implementation gates can be authorized.

## 1. Problem statement

PR #760 establishes historical Registry-admission proof transport: TenantDirectory verifies the immutable reservation and Ledger exposes the verified historical proof through `getHistoricalRegistryAdmissionProof`. The Task-level `getTerminalTaskReceipt` remains v2 and does not embed Registry authorization proof. This does not complete the Registry operation.

The current code deliberately blocks Registry-bound Tasks from becoming terminal through ordinary worker transitions and ordinary completion-review submission with `REGISTRY_TERMINALIZATION_NOT_READY`. The current Ledger receipt is reconstructed from mutable Task/Admission/Review rows; it is not an immutable, independently attested terminal receipt.

TenantDirectory's Registry schema also deliberately fences a reserved Outbox from all updates. Its schema comment says that a later signed Registry terminal receipt / Directory ACK migration must define the only exit. The current `getRegistryOperationReceipt` reports the acceptance state and returns `terminal: false`; it does not persist a terminal ACK. TenantRegistry's resolution path already requires a valid Ledger terminal receipt, a terminal Directory receipt whose `sourceLedgerReceiptDigest` matches, and Outbox state `ACKNOWLEDGED` before it writes its resolution receipt and releases its own Scope Lock.

Therefore, the remaining work is a three-DO protocol, not a local status-field update.

## 2. Trust boundaries (non-negotiable)

1. **Independent Terminal Attestor:** a separately operated authority must validate the completion evidence and issue a signed, short-lived, one-use Terminal Attestation. It must not be the OrchestratorLedger code path signing its own conclusion.
2. **Distinct keys and policies:** Terminal Attestor signing keys, Registry reservation signing keys, Directory permit keys, and worker assertion keys are separate trust domains. Do not reuse `LEDGER_WORKER_ASSERTION_KEYS`, `TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVATION_*`, OAuth metadata, or caller-supplied key sets as the Terminal Attestor trust anchor.
3. **Key custody is a prerequisite:** issuer identity, asymmetric key custody, active/verify-only policy, monotonic policy revision, rotation, revocation, recovery, and audit ownership must be specified and operationally provisioned before positive-path code can be enabled. If these are absent, terminalization remains unavailable.
4. **Review is evidence, not the attestation:** a completion-review receipt and reviewer assertion are inputs to the Attestor's decision. A review vote alone must not release a Registry reservation or Scope Lock.
5. **Artifact verification is separate:** a worker-provided digest is not an Artifact Verifier receipt. The Attestor must require a verifiable artifact/evidence result from the designated verifier authority; if that authority is absent, fail closed.
6. **No caller authority:** tenant, project, operation, admission, attempt, outbox, claim generation, or key identity must never be trusted solely because a caller supplied it.

## 3. Canonical Terminal Attestation contract

The signed assertion must have a versioned canonical payload with exact-key validation and Ed25519 verification. At minimum it binds:

- issuer, audience, subject, purpose, version, key ID, JTI, issued-at, expiry;
- environment and stable tenant/project/task identifiers;
- Task terminal state and exact Task version before/after;
- Registry operation ID, operation digest, admission ID/JTI, outbox ID, attempt number;
- claim request ID, claim principal, claim generation, claim assertion JTI, claim lease boundary;
- Registry linkage digest and reservation assertion digest/JTI/key ID;
- completion-review receipt ID and digest, review outcome, reviewer identity/JTI/key ID;
- Artifact Verifier receipt ID and digest plus execution evidence digest;
- policy version and evidence-set digest.

Requirements:
- Initial protocol baseline proposal: maximum lifetime **120 seconds** (`exp - iat <= 120`) and at most **5 seconds** of clock skew for `iat` and `exp`. Ledger must consume the JTI no earlier than `iat - 5` and no later than `exp + 5`. These values are not yet an accepted security policy: G0 must approve and pin them in the independent Attestor's versioned key policy and the accepted Decision Register before implementation. Missing or conflicting policy fails closed; callers cannot override these values.
- After Ledger consumes the attestation within that window, downstream Directory/Registry phases treat it as durable evidence, not as a live bearer token: they verify its signature and immutable historical key-policy status at `iat`, and require the Ledger receipt to bind the same JTI, digest, and `consumedAt`. They must not reject a valid saga retry solely because wall-clock time has passed `exp`.
- JTI is globally unique within the attestor issuer and consumed once.
- Signature verification uses a configured trusted key set and monotonic key policy; missing, stale, revoked, ambiguous, or caller-controlled policy fails closed.
- The verifier rejects unknown/missing fields, duplicate or non-canonical JSON encodings, wrong issuer/audience/purpose, cross-environment replay, mismatched Registry linkage, stale Task version, and any evidence substitution.
- The assertion contains no bearer secrets or private key material.

## 4. Required state machine

### Phase A — Prepare and attest

1. Ledger constructs a read-only terminalization candidate from the current Task, execution Lease, admission receipt, completion-review receipt, artifact verification receipt, and PR #760 historical Registry proof.
2. The independent Attestor independently validates those evidence references and their bindings. It returns a signed one-use Terminal Attestation or a typed rejection. It does not mutate Ledger, Directory, or Registry.
3. Missing evidence, unsupported/unknown review outcome, provisional completion without explicit policy authorization, invalid artifact proof, stale Lease, or any mismatch yields no attestation.

### Phase B — Ledger terminal commit

1. A dedicated Ledger terminalization method verifies the Attestor signature against Ledger-configured trust anchors and checks every claim against the current durable rows.
2. In one Ledger SQLite transaction it rechecks the Task version, Lease owner/generation/expiry, Registry claim attempt, immutable linkage digest, completion-review receipt, artifact receipt, and unconsumed attestation JTI.
3. The same transaction consumes the attestation JTI, writes immutable Terminal Receipt v4 (including the Registry proof, attestation digest, and `consumedAt`), appends the terminalization event/outbox item, transitions the Task **only from `REVIEW_PENDING` to `COMPLETED`** (the exact transition in `orchestrator-core.js` `LEGAL_TRANSITIONS`, guarded by the attested independent-review outcome), and invalidates the execution Lease. `FAILED` and `CANCELLED` are terminal enum values but are not successful Registry completion and must never authorize this ACK/resolution path; they require a separate, explicitly designed failure/cancellation recovery protocol.
4. Any failed precondition rolls back all Ledger mutations. No partial Task-terminal / Lease-live or receipt-without-outbox state is allowed.
5. The terminal receipt is idempotent by a stable terminalization request ID and exact canonical digest. Replays return the original receipt only when all identity and digest bindings match.

### Phase C — TenantDirectory ACK

1. The Directory ACK method is tenant-namespace bound and accepts the Ledger Terminal Receipt plus its signed Terminal Attestation; it does not accept a caller assertion that the Task is complete.
2. Before opening the synchronous storage transaction, it verifies the attestation signature, Ledger receipt digest, historical Registry reservation proof, and exact claim/attempt/outbox tuple. Because cryptographic verification may be asynchronous, it must not be awaited inside `ctx.storage.transactionSync`; the transaction below must re-read the referenced immutable rows and recheck their exact digests/tuple to prevent TOCTOU.
3. In one `ctx.storage.transactionSync(() => { ... })` callback it re-reads and revalidates the immutable source rows, inserts the immutable ACK receipt and aggregate event revision 2, transitions only the reserved Outbox from `LEASED` to `ACKNOWLEDGED`, then appends one immutable Scope Lock release marker. The existing Scope Lock row is never updated or deleted. The marker trigger validates that the ACK receipt, terminal event revision 2, and `ACKNOWLEDGED` Outbox row match the exact lock/tenant/project/operation/admission/attempt/outbox tuple and `sourceLedgerReceiptDigest`; the single application transaction, not the trigger, guarantees they commit atomically.
4. The ACK receipt records `sourceLedgerReceiptDigest`, attestation JTI/digest, reservation digest, operation/attempt/outbox identity, event ID/revision, and timestamp.
5. The ACK is idempotent for the same exact receipt digest. A different receipt, attempt, attestation, or digest is a conflict and must not mutate state.
6. The current blanket `tenant_directory_registry_admission_reservations_outbox_fence` must be replaced only by a narrowly constrained guard that permits this one attested ACK transition. All other updates remain rejected.
7. The current no-update/no-delete Scope Lock triggers remain intact. The release marker is the sole logical release signal; its `BEFORE INSERT` guard validates the existing lock row, immutable ACK receipt, matching aggregate terminal event at revision 2, and reserved Outbox already transitioned to `ACKNOWLEDGED`, with exact tuple and digest equality. The guard does not prove transaction identity; the application must perform all writes inside the single `transactionSync` callback in step 3. Add no-update, no-delete, and no-replace triggers to the marker table. APIs report the lock as released only when this marker exists and validates; the original lock row remains as immutable history.

### Phase D — TenantRegistry resolution

1. TenantRegistry reads the immutable Ledger Terminal Receipt and the Directory ACK receipt.
2. It validates that the Directory ACK's `sourceLedgerReceiptDigest` equals the Ledger receipt digest, and that both bind the same tenant/project/task/operation/admission/attempt/outbox/linkage digest and attestation.
3. In one TenantRegistry SQLite transaction it rechecks the permit root and Scope Lock owner, appends the authoritative `tenant.permit.admission.resolved` event and resolution receipt, then releases only the matching TenantRegistry Scope Lock.
4. Duplicate resolution is a read-only replay of the exact prior resolution. A conflicting receipt or unlocked scope without an authoritative resolution is corruption/operator-hold, never an invitation to accept a new operation.

## 5. Cross-DO consistency model

Cloudflare Durable Objects do not provide one ACID transaction spanning Ledger, Directory, and Registry. The protocol is therefore a durable, idempotent saga with strict local transactions and monotonic evidence:

- Ledger terminal commit is the first durable boundary.
- Directory ACK is the second durable boundary.
- TenantRegistry resolution is the third durable boundary.
- Each boundary stores immutable evidence before the next boundary can advance.
- Retries may advance an incomplete saga but may not roll back or rewrite an earlier receipt.
- A crash between phases leaves the Scope Lock held and the system in a recoverable pending state.
- Reconciliation reads all three authoritative stores and either resumes the exact same digest-bound transition or places the operation in operator hold.
- Timeouts and missing DO bindings are UNKNOWN/pending, not success and not permission to release a lock.

## 6. Required migration and database invariants

### TenantDirectory
- Add append-only terminal ACK receipt storage and aggregate event revision 2.
- Replace the blanket reserved-Outbox update fence only with a narrow exception: a reserved Outbox may transition from `LEASED -> ACKNOWLEDGED` only when the exact Terminal Attestation, Ledger receipt, ACK receipt, and revision-2 aggregate event match. `UNKNOWN`, `OPERATOR_HOLD`, lease reclaim, and every other update remain rejected for a reserved Outbox. The current generic Outbox update guard permits `LEASED -> ACKNOWLEDGED/UNKNOWN/OPERATOR_HOLD` for ordinary rows, but the reservation fence currently blocks every update to a reserved row; the new guard must not weaken that protection.
- Preserve the immutable reservation and claim history.
- Add an append-only `tenant_directory_registry_scope_lock_release_markers` table. Each marker binds the exact existing composite lock key `(tenant_id, operation_type, scheduler_namespace)` plus `operation_id`, `environment`, and `accepted_at`; the current Scope Lock table has no synthetic `lock_id`, so do not invent one. It also binds ACK receipt ID/digest, terminal event ID/revision 2, Ledger receipt digest, attestation JTI/digest, and the full tenant/project/operation/admission/attempt/outbox tuple. Enforce uniqueness on the composite lock key and `operation_id`, plus immutable no-update/no-delete/no-replace triggers. A `BEFORE INSERT` guard validates the exact existing lock row, matching ACK receipt, revision-2 terminal event, `ACKNOWLEDGED` Outbox, and matching reservation/attempt; it cannot prove transaction identity by itself. Atomicity must come from one TenantDirectory `ctx.storage.transactionSync(() => { ... })` callback that writes the ACK receipt, aggregate event, Outbox transition, and release marker before commit. Crash/throw injection must prove that failure at every write boundary rolls back all four changes. Preserve the existing Scope Lock table's no-update/no-delete guards; never physically delete the lock row.
- Upgrade `getRegistryOperationReceipt` (or add a distinct terminal receipt API) to validate both acceptance revision 1 and terminal ACK revision 2, including actor, request digest, source Ledger receipt digest, reservation, outbox and lock-release evidence.
- Existing reserved rows without sufficient historical evidence remain held; never auto-ACK or auto-release them.

### OrchestratorLedger
- Add a dedicated terminalization transaction; do not reopen generic worker or reviewer transition paths.
- Add immutable attestation consumption and terminal receipt/outbox storage with unique JTI and request constraints.
- Ensure all Task, Lease, receipt, outbox and JTI mutations are one local transaction.
- Preserve v2 non-Registry receipts and v3 historical Registry receipts; version the new independently attested terminal receipt explicitly.
- Keep Registry-bound terminal transitions blocked until all trust anchors and receipt validators are operational.

### TenantRegistry
- Retain the existing independent Ledger receipt and Directory ACK checks.
- Bind the new attestation digest/JTI and Directory ACK receipt identity into the final resolution record.
- Release only the matching Registry Scope Lock after both upstream receipts validate.
- Maintain its existing release guard requiring the authoritative completion receipt.

## 7. Hostile test matrix (required before positive enablement)

1. Valid end-to-end attestation → Ledger terminal commit → Directory ACK → TenantRegistry resolution.
2. Cross-tenant, cross-project, cross-task, cross-environment, operation, attempt, outbox, admission and claim-generation substitutions.
3. Missing, expired, future-issued, malformed, non-canonical, wrong-audience, wrong-issuer and wrong-purpose attestation.
4. Unknown, revoked, verify-only-expired, rotated, stale-policy and substituted signing keys.
5. Duplicate JTI, duplicate terminalization request, duplicate ACK and duplicate Registry resolution.
6. Concurrent terminalization attempts with the same and different attestations.
7. Task version race, Lease expiry/race, Lease-generation mismatch, membership revocation and stale claim.
8. Reviewer receipt absent, unsupported, disputed, unknown, or provisional without explicit policy authorization.
9. Artifact Verifier absent, invalid, stale, substituted or unavailable.
10. Directory Outbox mutation to UNKNOWN/OPERATOR_HOLD/READY after reservation; all must fail except the one authorized ACK.
11. Directory Scope Lock release-marker insertion before ACK, with a mismatched ACK/tuple/digest, or without the matching revision-2 event and `ACKNOWLEDGED` Outbox must fail. Only one exact marker after the valid ACK transaction may succeed; the original lock row must remain unchanged and undeleted.
12. TenantRegistry Scope Lock release without both receipts, with mismatched source Ledger digest, or after a concurrent lock-owner change.
13. Crash injection after each durable phase; retries must converge to the same receipt digests without duplicate events or early release.
14. No mutation on every rejection: compare Task/version, Lease, attestation JTI, receipt, outbox, Directory events, ACK receipt and both Scope Locks.
15. Legacy reserved rows and legacy non-Registry receipts retain their prior safe behavior.

## 8. Acceptance gates

- **G0 — Authority exists:** independently operated Terminal Attestor, documented issuer, key custody, key policy and recovery.
- **G1 — Evidence exists:** independently verifiable Artifact Verifier receipts and completion-review provenance.
- **G2 — Ledger atomicity:** exact-SHA tests prove receipt/JTI/outbox/Task/Lease transaction rollback and replay safety.
- **G3 — Directory ACK:** exact-SHA tests prove reserved Outbox transition, append-only ACK, and guarded lock release.
- **G4 — Registry resolution:** exact-SHA tests prove two-receipt validation and atomic Registry lock release.
- **G5 — Cross-DO saga:** real Miniflare DO integration plus crash/concurrency/replay tests prove convergence.
- **G6 — Operational readiness:** staging post-deploy smoke, key custody/rotation/revocation drills, backup/recovery and observability evidence.

Until G0–G5 pass, Registry-bound Task terminalization remains blocked. Until G6 passes, no Production readiness claim is allowed.

## 9. Explicit non-goals

- No shared secret across services.
- No caller-controlled public keys, policy revisions, tenant identity or evidence digests.
- No direct SQL state mutation that bypasses DO methods and guards.
- No automatic release on lease expiry, timeout, missing evidence or unavailable service.
- No implicit success from a green unit-test suite.
- No merge, deploy, production migration, or main-branch mutation in this phase.

## 10. Current baseline facts

- PR #760 adds historical Registry reservation verification and binds it into Ledger receipt v3.
- Registry-bound Task terminal transitions remain explicitly blocked with `REGISTRY_TERMINALIZATION_NOT_READY`.
- TenantDirectory's reserved Outbox is fenced from updates; its schema comment reserves the only exit for a later signed terminal receipt / ACK migration.
- TenantDirectory's Registry scope-lock table currently has no-update and no-delete guards.
- TenantRegistry already refuses resolution until it sees a valid terminal Ledger receipt and a matching terminal Directory receipt with `outboxState === "ACKNOWLEDGED"`.
- These facts are the reason the next implementation must be a dedicated, separately gated protocol rather than an extension of a generic worker transition.
- Exact active-tree source pins at PR #760 rollback head `afbeb0f05aa9331dbe5128318ace85ce8b358561`:
  - `orchestrator-core.js` blob `6fff43bf231273e4cf03d2ad87baf5437ddc9c77`: `LEGAL_TRANSITIONS` permits `REVIEW_PENDING -> COMPLETED`; `assertTaskCompletion` requires a separately authenticated reviewer and validates completion evidence.
  - `orchestrator-ledger.js` blob `4395eb5209655c25e2cd7d030f604f5f0e2861e5`: Task receipt v2 and historical admission proof are separate APIs; no Ledger-owned terminal signer/table/API exists in the active tree.
  - `identity/tenant-directory.js` blob `29364f8c73792138cdf704ac8c3d79baea817dd8`: `tenant_directory_registry_operation_scope_locks` is keyed by `(tenant_id, operation_type, scheduler_namespace)` with unique `operation_id`, plus `environment` and `accepted_at`; immutable no-update/no-delete/no-replace guards remain. `tenant_directory_registry_admission_reservations_outbox_fence` currently rejects every update to a reserved Outbox. The generic update guard permits `LEASED -> ACKNOWLEDGED/UNKNOWN/OPERATOR_HOLD` only for rows not blocked by that reservation fence. There is no `lock_id` column and no terminal ACK receipt or release-marker migration in the active tree.
  - `tenant-registry.js` blob `875b80f47e93bb9d9d764386a8bbd3d3e4df8064`: permit resolution consumes historical admission proof and requires a matching terminal Directory receipt with ACKNOWLEDGED Outbox before it can release its Registry scope; the terminal receipt/ACK producers are not established by this PR.



## 11. Rebased implementation baseline (2026-12-20)

This revision is based directly on the current PR #760 head
`eea9f1a2854e2fd04ea3d5d9116fbc5d206148d3`, not the former rollback SHA.
The prior PR #763 branch is retained as historical evidence and is not the
implementation base.

Exact source pins on this baseline:

| Source | Blob SHA | Verified contract |
|---|---|---|
| `cloud-engineering-connector/orchestrator-core.js` | `6fff43bf231273e4cf03d2ad87baf5437ddc9c77` | `REVIEW_PENDING -> COMPLETED` is the successful completion transition; completion validation is separate. |
| `cloud-engineering-connector/orchestrator-ledger.js` | `4395eb5209655c25e2cd7d030f604f5f0e2861e5` | Task receipt v2 and historical Registry proof v3 are separate APIs; no terminal-attestation consumer or immutable terminal receipt v4 exists in this source. |
| `cloud-engineering-connector/identity/tenant-directory.js` | `29364f8c73792138cdf704ac8c3d79baea817dd8` | Reserved Outbox update fence and immutable Scope Lock protections remain; no terminal ACK receipt or release-marker migration exists. |
| `cloud-engineering-connector/tenant-registry.js` | `0e5a3989f5107c4612f3d5bc968ef36f38cde9ac` | Resolution still depends on terminal Ledger evidence and matching Directory ACK evidence; producer path is absent. |

### 11.1 Reconciliation outcome

- This document is now carried on a branch created from the current PR #760 head. The 29-commit behind/ahead divergence of the former PR #763 implementation base is therefore removed from this candidate's ancestry.
- The previous PR #763 remains open and draft; it is not silently retargeted, force-pushed, or merged.
- No protocol field, security policy, or trust authority is approved merely by this rebase.
- The 120-second / 5-second proposal in §3 remains a proposal and must not be hard-coded as an accepted policy before G0 approval.

### 11.2 Atomic implementation order and gates

Implementation is split so each local transaction can be reviewed and tested independently, while every positive path remains fail-closed until its upstream trust dependency is real.

1. **G0 authority admission (external prerequisite):** obtain an accepted owner decision and independently administered Terminal Attestor issuer, signing-key custody, public-key distribution, monotonic policy/revocation source, rotation/recovery evidence and audit ownership. The Ledger must not mint or control this authority. Without this evidence, no positive terminalization test may pass.
2. **G1 artifact evidence (external prerequisite):** establish a separately administered Artifact Verifier, immutable receipt format, issuer/key policy, artifact digest semantics, evidence retention and replay/revocation behavior. A worker digest or Ledger-generated receipt is not a substitute.
3. **G2 Ledger atomic consumer:** only after G0/G1 contracts are pinned, add exact-key Ed25519 verification, durable one-use attestation JTI, immutable terminal receipt v4, terminal event/outbox, guarded `REVIEW_PENDING -> COMPLETED`, and lease invalidation in one SQLite transaction. Reject every mismatch without mutation. Preserve v2/v3 APIs.
4. **G3 Directory ACK transaction:** add immutable ACK receipt + revision-2 event + narrowly guarded `LEASED -> ACKNOWLEDGED` + append-only lock-release marker in one Directory transaction. Keep original lock row immutable.
5. **G4 Registry resolution:** bind both source receipt digests and the same attestation/reservation tuple into the resolution record; release only the matching Registry scope.
6. **G5 saga and recovery:** crash injection at each boundary, exact-digest idempotent retry, concurrency races, and operator-hold behavior across all three DOs.
7. **G6 operational qualification:** staging smoke, key rotation/revocation drills, backup/restore/PITR, monitoring and incident recovery. Production remains blocked until independently evidenced.

### 11.3 Non-negotiable implementation stop conditions

- No accepted G0 decision or independent key custody: stop before enabling Ledger attestation acceptance.
- No operational G1 Artifact Verifier: stop before any terminal attestation is issued or accepted.
- Caller-supplied key sets, policy revisions, issuer, tenant scope or evidence digests: reject.
- Missing/ambiguous policy, key rollback, revoked key, unknown review result, provisional review without an approved policy, missing evidence, stale claim/lease or receipt substitution: reject with no durable mutation.
- No single transaction across Durable Objects is claimed. Only local atomicity plus durable idempotent saga is permitted.
- No merge, deploy, Production migration, or Main-branch mutation is authorized by this protocol.


## 11.4 Current PR #760 source reconciliation (2026-12-20)

This candidate is rebased directly on the current PR #760 HEAD
`0982f518aa3ecf807f4a47d12e19479462da2825`. The previous PR #764
candidate remains untouched as historical evidence; it is not the base for
this revision.

Git ancestry comparison:
- The current PR #760 HEAD includes six commits beyond the previously inspected protocol baseline. The exact merge-base SHA is available in GitHub compare metadata.
- The previous protocol branch was one commit ahead and six commits behind
  the current PR #760 HEAD. This new branch removes that divergence by
  starting from the exact current HEAD, not by merging or cherry-picking the
  stale branch.

Exact source pins fetched from the current HEAD:
| Source | Current blob SHA | Reconciliation |
|---|---|---|
| `cloud-engineering-connector/orchestrator-core.js` | `6fff43bf231273e4cf03d2ad87baf5437ddc9c77` | Unchanged from prior inspected pin. |
| `cloud-engineering-connector/orchestrator-ledger.js` | `4395eb5209655c25e2cd7d030f604f5f0e2861e5` | Unchanged from prior inspected pin. |
| `cloud-engineering-connector/identity/tenant-directory.js` | `29364f8c73792138cdf704ac8c3d79baea817dd8` | Unchanged from prior inspected pin. |
| `cloud-engineering-connector/tenant-registry.js` | `05475e373beb048d92fb42663b09a85532d79e46` | Changed since prior pin; resolution path must be re-reviewed against this exact blob before implementation. |

The six intervening commits modify:
- `cloudflare-test/orchestrator-ledger-admission.test.js` (158 additions,
  209 deletions): historical proof fixture now derives the expected proof
  fields from the fixture and explicitly maps the reservation digest.
- `cloudflare-test/tenant-registry.test.js` (26 additions): additional
  coverage was added.
- `tenant-registry.js` (6 additions, 3 deletions): runtime code changed;
  this protocol does not infer its semantic effect from line counts. A
  focused source diff review is required before G4 implementation.

Exact-HEAD validation on PR #760:
- Cloud Engineering Connector CI run `50624839343`: SUCCESS.
- Full History Secret Scan run `50624839364`: SUCCESS.
These validate the current PR #760 head only; they do not implement or qualify
G0-G6 and do not authorize merge/deploy.

The source pin table in §11 is historical evidence for the earlier baseline;
§11.4 supersedes it for current implementation planning. No implementation
gate is promoted by this reconciliation. G0 and G1 remain external,
unestablished prerequisites; Registry terminalization remains fail-closed.


## 11.5 Follow-on PR #760 source reconciliation (2026-12-20)

PR #760 advanced again from `0982f518aa3ecf807f4a47d12e19479462da2825`
to `d5d06a924f46854933a40e1db2f7742dcdec0e6b` (two commits, zero behind).
This document is now copied onto a branch created from that exact newer HEAD.

Current source pins:
| Source | Current blob SHA |
|---|---|
| `cloud-engineering-connector/orchestrator-core.js` | `6fff43bf231273e4cf03d2ad87baf5437ddc9c77` |
| `cloud-engineering-connector/orchestrator-ledger.js` | `19b65ac2ed0d44369a33f9c5a67920854d248892` |
| `cloud-engineering-connector/identity/tenant-directory.js` | `29364f8c73792138cdf704ac8c3d79baea817dd8` |
| `cloud-engineering-connector/tenant-registry.js` | `05475e373beb048d92fb42663b09a85532d79e46` |

The Ledger source blob changed after the prior reconciliation. The intervening
changes add an owner-command audit-chain guard for Registry-bound Tasks and
retain the fail-closed result `REGISTRY_TERMINALIZATION_NOT_READY` for a
cancellation command lacking terminal attestation. The exact test also
asserts that the Task remains `SCHEDULED` at version 1 and no execution Lease
is created. This is a useful negative-path safety property, not a positive
terminalization implementation.

The source pin table in §11.4 is historical; this §11.5 table supersedes it
for the current PR #760 HEAD. The PR #760 exact-HEAD CI and secret-scan status
must be fetched again before this protocol revision is treated as validated.
G0/G1 remain unestablished; no G2-G5 implementation is authorized by this
documentation update.


## 11.6 Direct repository-tree evidence for the independent security plane (2026-12-20)

A fresh read of `master-brain-security-engine/main` was performed after the
PR #766 protocol reconciliation:

- Recursive Git tree SHA: `1a4efaf72683c1b3309030e663d79cf22d50a1e8`.
- The complete tree response reported `truncated: false`.
- The tree contains exactly one path: `README.md`.
- README blob SHA: `09e0a249a780ed7d53c47b128063734b048523ff`.
- The README states **Repository bootstrap only** and explicitly says scanner
  code, workflow dispatch, Sigstore signing, and target-object intake are not
  implemented.

This is positive evidence about the exact inspected default-branch tree; it
does not prove that no external service or unlinked authority exists. No such
external authority was supplied or independently pinned in this audit.

**Engineering disposition:** the repository currently cannot serve as an
operational independent Terminal Attestor, Artifact Verifier, or signed
evidence issuer. Do not treat its name, README security-boundary statements,
or repository isolation as runtime proof. Do not add a private signing key or
pretend a local Ledger signature is independent. G0/G1 remain
**UNKNOWN / NOT ESTABLISHED** until an actual separately administered
authority, immutable issuer identity, key custody and recovery, policy and
revocation path, verifier runtime, and independently checkable signed
receipts are evidenced.

This audit changes documentation only. It adds no runtime code, workflow,
secret, key, storage resource, binding, migration, or deployment setting.


## 11.7 Latest PR #760 source reconciliation (2026-12-20, exact HEAD)

PR #760 advanced from `d5d06a924f46854933a40e1db2f7742dcdec0e6b`
to `e285cb80e12b9b56a367ca45fde930cf557e1a03`. GitHub compare reports
3 commits ahead, 0 behind. The intervening source diff changes exactly two
files: `orchestrator-ledger.js` (+3 lines) and
`orchestrator-ledger-audit-chain-scope.test.js` (+80/-3 lines).

Exact source pins fetched from the new HEAD:

| Source | Blob SHA |
|---|---|
| `cloud-engineering-connector/orchestrator-core.js` | `6fff43bf231273e4cf03d2ad87baf5437ddc9c77` |
| `cloud-engineering-connector/orchestrator-ledger.js` | `1d61700b6796246e0c86afc6ca1f12285da148c1` |
| `cloud-engineering-connector/identity/tenant-directory.js` | `29364f8c73792138cdf704ac8c3d79baea817dd8` |
| `cloud-engineering-connector/tenant-registry.js` | `05475e373beb048d92fb42663b09a85532d79e46` |
| `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-audit-chain-scope.test.js` | `cd533b3b5e2698e48b57bbd031216cd9a13ec5bf` |

### 11.7.1 Runtime delta and disposition

The Ledger delta adds two explicit API wrappers:
- `getTerminalTaskReceipt(input)` delegates to the Task-level v2 path without Registry proof.
- `getHistoricalRegistryAdmissionProof(input)` delegates to the separate historical Registry proof path, which conditionally returns receipt v3 with the verified historical reservation evidence.

The same delta adds owner-command fences:
- Registry-bound `release` returns `REGISTRY_REVALIDATION_REQUIRED`.
- Registry-bound `cancel` returns `REGISTRY_TERMINALIZATION_NOT_READY`.

The exact-head test fixture asserts the rejected Registry-bound cancel leaves the Task at `SCHEDULED`, version 1, and creates no execution Lease; the release path remains blocked pending Registry revalidation. The added audit-chain test asserts that one tenant/project's audit head is not linked into another tenant/project chain.

These are API separation and negative-path isolation controls. They do **not** create an independent Terminal Attestor, Artifact Verifier, terminal receipt, Directory ACK, or positive Registry terminalization path. G0/G1 remain UNKNOWN / NOT ESTABLISHED; G2-G5 remain blocked.

### 11.7.2 Exact-HEAD validation

For PR #760 HEAD `e285cb80e12b9b56a367ca45fde930cf557e1a03`:
- Cloud Engineering Connector CI run `50626203464`: SUCCESS.
- Full History Secret Scan run `50626203402`: SUCCESS.

These exact-HEAD results supersede the earlier PR #760 run references in this document for the current source baseline. They do not qualify independent trust authorities or live staging/production behavior.

This protocol candidate is now copied onto a separate branch created directly from
`e285cb80e12b9b56a367ca45fde930cf557e1a03`; older PR #766 remains open as
historical documentation and is not force-pushed or silently rebased. No merge,
deploy, secret provisioning, migration, Main change, or Production mutation is
authorized.


## 11.8 Read-only Cloudflare account and binding inventory (2026-12-20)

The connected Cloudflare identity was checked read-only. The account-list
endpoint returned exactly one accessible account (standard account type).
This is the count visible to this connection, not a claim about accounts the
user may hold outside this identity.

Observed resource inventory in that account:
- Workers: `chat-gpt111`, `chat-gpt111-staging`, `master-brain-cloud-agent` (3 total).
- Durable Object namespaces: 3 total — `WriteControl`,
  `AgentBudget`, and `AgentSession`.
- Workers KV namespaces: 2 total — production/staging OAuth namespaces.
- D1 databases: 0.
- R2 bucket listing returned Cloudflare error 10042, instructing that R2 must
  be enabled through the Dashboard. R2 is therefore not currently available
  through this account/API connection.

Read-only Worker settings/binding inspection:
- `chat-gpt111`: secret-text bindings and a rate limiter only; no observed
  Ledger, Artifact Authority, Artifact Verifier, or Terminal Attestor binding.
- `chat-gpt111-staging`: the same class of secret-text/rate-limit bindings
  plus the `WriteControl` Durable Object namespace; no observed Ledger,
  Artifact Authority, Artifact Verifier, or Terminal Attestor binding.
- `master-brain-cloud-agent`: `AI`, `AgentBudget`, `AgentSession`,
  rate-limiter and authentication-token bindings; no observed R2, D1,
  Artifact Authority, Artifact Verifier, or Terminal Attestor binding.

Secret values were not requested or read. Only binding names and types were
inspected. No account, Worker, namespace, bucket, database, secret, binding,
or deployment was created or modified.

**Engineering disposition:** the inspected Cloudflare account currently
contains useful Worker/DO/KV infrastructure but does not provide an evidenced
artifact byte store or independent attestation/verifier service. The missing
R2/D1 capabilities cannot be silently assumed. A future storage design must
select and qualify an immutable storage capability; a future G0 authority
must have separate administration and key custody. Merely enabling R2 or
creating another Durable Object in this same account would not, by itself,
prove administrative independence or anti-rollback recovery.

This inventory is a point-in-time account/API observation. It does not rule
out external storage or separately administered services that were not
connected to this Cloudflare identity.
