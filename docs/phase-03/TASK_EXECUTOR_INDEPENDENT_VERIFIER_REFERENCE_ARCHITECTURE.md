# Phase 03 — Dedicated Task Executor and Independent Verifier Reference Architecture

## Canonical lineage pointer

The sole canonical current branch lineage is recorded in `LIVE_BRANCH_TOPOLOGY_AND_GATE_RECONCILIATION.md`: PR #706 → #708 → #711 → #712 → #715. This PR's exact parent is PR #712 HEAD `18e9ba9bbe85d06939c9a1c811738ed2545e5c25`. PR #709 HEAD `bc41f06...` is only the historical source baseline from which the architecture document was first developed. Unless a SHA is explicitly listed as current in the canonical topology table, all other PR/commit SHA values in this document are historical evidence snapshots captured on or before 2026-12-17; they are not current branch tips or base-selection instructions.

**Status:** DESIGN CANDIDATE — NOT IMPLEMENTED — NOT OPERATIONALLY QUALIFIED  
**Consolidated parent baseline:** PR #712 HEAD `18e9ba9bbe85d06939c9a1c811738ed2545e5c25`  
**Historical source baseline:** PR #709 HEAD `bc41f06e6fef4a919e705b734ed89c3004b6a887` (superseded documentation source; not the consolidated parent)  
**Scope:** Phase 03 architecture and verification contracts only.  
**Safety:** No Main/default or Production changes; no merge, deployment, migration, secret, credential, Worker binding, Terminal Receipt, Directory ACK, Registry resolution, or Scope Lock release.

## 1. Decision statement

Adopt a dedicated Task Executor and an independently operated Verification Plane as the target architecture for future Task execution. The Executor performs bounded work; it does not decide whether its own claimed effects are true. A separate Verifier obtains evidence from effect-specific authoritative sources, independently reads Artifact bytes, and evaluates the result under a pinned policy.

This is a target architecture, not a claim that the required runtime, storage, provider adapters, administrative separation, or verifier currently exist.

The architecture is deliberately split into four planes:

1. **Control Plane:** MCP intake, Scheduler, Ledger, Tenant Directory, Registry. Owns admission, authorization, claim/lease lifecycle and internal state.
2. **Execution Plane:** Dedicated Task Executor and sandbox/runtime adapters. Performs the requested operation under a bounded capability set.
3. **Evidence Plane:** Artifact Authority, immutable/versioned object storage, provenance manifest, and effect-specific evidence adapters.
4. **Verification Plane:** Independent read-only Verifier, policy bundle, replay/freshness checks, contradiction handling, and verifier attestation.

The Executor and Verifier are separate trust principals and separately deployable services. Merely creating separate modules, processes, repositories, APIs, signing keys, or namespaces is not sufficient to claim independence.

## 2. Existing architecture reconciliation

The current Phase 03 audit establishes the following bounded facts:

- `task_submit` is authenticated asynchronous intent admission, not Task execution.
- Scheduler and Ledger persist control-plane admission, claim, lease and lifecycle evidence; these records do not independently observe external effects.
- The Executor Gateway is an authenticated, scoped execution interface and is not an independent Witness.
- Gateway digest-shape validation is not artifact-content verification or effect provenance.
- The Gateway fails closed for `VERIFYING` while Artifact verification is unavailable; preserve this behavior.
- AT-002 describes a proposed Backend Artifact authority and storage/read-back contract. It is not proof of an operational immutable store or verifier.
- MBREG1 TBFW is a Trust Bundle version-floor/anti-rollback mechanism, not a Task-effect witness.
- No effect-specific system of record or independently administered effect observer is qualified in the inspected baseline.

This design therefore does not promote existing Ledger, Completion Review, Gateway, TBFW, or worker assertions into effect witnesses.

## 3. Trust-boundary topology

```text
                       CONTROL PLANE
  MCP -> Admission -> Scheduler/Claim -> Ledger/Directory
                         |                  |
                         | signed, scoped   | current claim fence
                         v                  v
                  EXECUTION PLANE       Control-state API
                  Dedicated Executor
                         |
                  bounded operation
                         |
              +----------+-----------+
              |                      |
              v                      v
       EFFECT SOURCE            ARTIFACT AUTHORITY
       (provider SoR)           + immutable/versioned
       read-only observer       object storage
              |                      |
              +----------+-----------+
                         |
                         v
                  VERIFICATION PLANE
              Independent Read-only Verifier
              - fetch source-of-record evidence
              - read back exact artifact bytes
              - recompute digests
              - validate provenance and fencing
              - apply pinned policy
              - emit signed attestation
                         |
                         v
                  Ledger terminalization
                  (future gate; not enabled)
                         |
                         v
                  Directory Terminal ACK
                  (future distinct gate; not enabled)
                         |
                         v
                  Registry exact-scope release
                  (future gate; not enabled)
```

The Verifier must not accept an Executor-supplied `success=true`, digest, URL, screenshot, or self-authored receipt as sufficient proof. Such values are untrusted claims that may be used only as lookup hints and must be independently checked.

## 4. Normative invariants

The following invariants are mandatory. A violation must fail closed.

- **I-01 — Admission is not execution:** intent acceptance, queue completion, claim acquisition, or Ledger state transitions never imply external effect completion.
- **I-02 — No self-verification:** an Executor cannot issue or sign the Verifier's attestation and cannot access Verifier signing material.
- **I-03 — Authoritative observation:** each Task class must name an authoritative external system of record (SoR) or explicitly remain non-terminal/UNKNOWN.
- **I-04 — Independent read-back:** artifact verification reads the stored bytes from the storage authority; it does not trust an Executor-provided digest alone.
- **I-05 — Complete binding:** evidence is bound to tenant, project, task, attempt, claim ID/JTI/generation, operation identity, input digest, artifact manifest digest, and policy version.
- **I-06 — Fencing:** evidence from a superseded claim generation cannot authorize terminalization.
- **I-07 — Idempotency:** duplicate requests with the same idempotency key and same canonical input resolve to the same operation identity; conflicting reuse is rejected.
- **I-08 — No exactly-once fiction:** ambiguous provider outcomes are reconciled by querying the SoR; they are not blindly re-executed.
- **I-09 — Contradiction preservation:** conflicting sources or incomplete evidence produce DISPUTED or UNKNOWN, never inferred success.
- **I-10 — Fail-closed terminalization:** no Ledger Terminal Receipt, Directory ACK, Registry resolution, or Scope Lock release until the relevant independent proof is validated.
- **I-11 — Least privilege:** Executor write capabilities and Verifier read-only capabilities are separate; Executor cannot mutate or delete accepted evidence.
- **I-12 — Reproducibility:** every verdict records verifier build, policy digest, schema version, source identity, observation time, and exact evidence digests.
- **I-13 — Tenant isolation:** every storage key, provider lookup, and verification query is tenant-scoped and checked against the current claim.
- **I-14 — Bounded execution:** Executor has explicit time, resource, network, filesystem, retry, and capability limits per Task class.
- **I-15 — Unknown is a first-class result:** unavailable, stale, partial, or non-authoritative evidence cannot be coerced into PASS.

## 5. Component responsibilities and prohibited powers

| Component | May do | Must not do |
|---|---|---|
| Scheduler | Admit, dispatch, lease, retry admission work, fence stale claims | Assert external effect truth |
| Ledger | Own internal Task/Lease state; validate claim and verifier attestation | Treat Executor report as independent proof |
| Dedicated Executor | Execute an admitted operation; produce untrusted output claims and artifact upload requests | Sign verifier verdict; alter accepted evidence; release Registry lock |
| Artifact Authority | Assign object identity/version, enforce retention and access policy, expose read-back | Declare external Task effect successful solely because bytes exist |
| Effect Evidence Adapter | Read authoritative provider records for one Task class | Share Executor write credentials or trust Executor's narrative |
| Independent Verifier | Read source evidence and bytes, recompute checks, issue bounded verdict | Execute Task side effects or use Executor's privileged credentials |
| Directory ACK producer | In a later phase, verify exact Ledger receipt and issue its own ACK | Copy or re-sign Executor's assertion |
| Registry | Verify exact Ledger receipt + Directory ACK + current claim fence | Resolve on missing, stale, synthetic, or disputed proof |

## 6. Canonical contract envelopes

These are logical JSON contract shapes. They are design schemas, not deployed APIs. Unknown fields must be rejected unless an explicit schema version permits them. Canonical serialization and digest algorithms must be fixed in an implementation ADR before coding.

### 6.1 TaskExecutionRequest

```json
{
  "schema": "mb.task-execution-request.v1",
  "tenant_id": "opaque-tenant-id",
  "project_id": "opaque-project-id",
  "task_id": "opaque-task-id",
  "attempt_id": "opaque-attempt-id",
  "claim_id": "opaque-claim-id",
  "claim_jti": "unique-claim-token-id",
  "claim_generation": 1,
  "operation": {
    "operation_id": "sha256:<64-lowercase-hex>",
    "class": "repository.patch",
    "name": "apply-reviewed-change",
    "parameters_digest": "sha256:<64-lowercase-hex>"
  },
  "input_digest": "sha256:<64-lowercase-hex>",
  "idempotency_key": "opaque-stable-key",
  "capability_profile": "repo-branch-write-no-merge.v1",
  "deadline": "RFC3339-UTC",
  "policy_version": "effect-policy/<version>",
  "policy_digest": "sha256:<64-lowercase-hex>",
  "policy_constraints_digest": "sha256:<64-lowercase-hex>"
}
```

The operation_id is deterministic: SHA-256 over canonical JSON containing tenant_id, project_id, the SHA-256 digest of the idempotency key, input_digest, operation class/name, and parameters_digest. It deliberately excludes task_id so that the operation identity is derived from the idempotency scope and canonical operation input. The Control Plane must persist the first binding of operation_id to task_id, attempt lineage, and request digest; reuse of the same operation_id with a different task_id or conflicting request digest is a hard conflict. An identical retry resolves to the same operation_id. Raw idempotency keys remain confined to the Control Plane request and are not copied into evidence envelopes. Every downstream envelope carries the resulting operation_id and the complete Task/attempt/claim/policy binding. The request is authorized by the Control Plane and bound to the exact current claim. It does not contain reusable provider credentials. The Executor receives short-lived, task-scoped capabilities through a separately controlled broker.

### 6.2 ExecutorResultClaim (untrusted)

```json
{
  "schema": "mb.executor-result-claim.v1",
  "tenant_id": "opaque-tenant-id",
  "project_id": "opaque-project-id",
  "task_id": "opaque-task-id",
  "attempt_id": "opaque-attempt-id",
  "claim_id": "opaque-claim-id",
  "claim_jti": "unique-claim-token-id",
  "claim_generation": 1,
  "operation_id": "sha256:<64-lowercase-hex>",
  "policy_version": "effect-policy/<version>",
  "policy_digest": "sha256:<64-lowercase-hex>",
  "execution_id": "opaque-execution-id",
  "request_digest": "sha256:<64-lowercase-hex>",
  "started_at": "RFC3339-UTC",
  "finished_at": "RFC3339-UTC",
  "reported_status": "completed|failed|unknown",
  "provider_operation_ref": "opaque-provider-reference",
  "artifact_manifest_ref": "opaque-manifest-reference",
  "diagnostic_digest": "sha256:<64-lowercase-hex>"
}
```

This envelope is an assertion by the Execution Plane. Its signature, if present, authenticates the Executor identity only. It is not a verifier verdict.

### 6.3 ExecutorArtifactManifestProposal and canonical ArtifactManifest

**Executor proposal — untrusted input; never a canonical manifest:**

```json
{
  "schema": "mb.executor-artifact-manifest-proposal.v1",
  "tenant_id": "opaque-tenant-id",
  "project_id": "opaque-project-id",
  "task_id": "opaque-task-id",
  "attempt_id": "opaque-attempt-id",
  "claim_id": "opaque-claim-id",
  "claim_jti": "unique-claim-token-id",
  "claim_generation": 1,
  "operation_id": "sha256:<64-lowercase-hex>",
  "policy_version": "effect-policy/<version>",
  "policy_digest": "sha256:<64-lowercase-hex>",
  "claimed_objects": [
    {
      "client_object_ref": "opaque-client-reference",
      "media_type": "application/octet-stream",
      "claimed_size_bytes": 0,
      "claimed_digest": "sha256:<64-lowercase-hex>"
    }
  ]
}
```

**Canonical ArtifactManifest — issued by Artifact Authority only:**

```json
{
  "schema": "mb.artifact-manifest.v1",
  "authority_id": "artifact-authority-principal",
  "tenant_id": "opaque-tenant-id",
  "project_id": "opaque-project-id",
  "task_id": "opaque-task-id",
  "attempt_id": "opaque-attempt-id",
  "claim_id": "opaque-claim-id",
  "claim_jti": "unique-claim-token-id",
  "claim_generation": 1,
  "operation_id": "sha256:<64-lowercase-hex>",
  "policy_version": "effect-policy/<version>",
  "policy_digest": "sha256:<64-lowercase-hex>",
  "objects": [
    {
      "object_id": "opaque-object-id",
      "version_id": "immutable-version-id",
      "media_type": "application/octet-stream",
      "size_bytes": 0,
      "digest": "sha256:<64-lowercase-hex>",
      "created_at": "RFC3339-UTC"
    }
  ],
  "manifest_digest": "sha256:<64-lowercase-hex>"
}
```

The Executor submits only ExecutorArtifactManifestProposal; it cannot assign canonical object IDs, immutable version IDs, or manifest_digest. The Artifact Authority independently streams the accepted bytes, computes size and digest, assigns object/version identities, enforces retention, constructs the canonical ArtifactManifest, and computes manifest_digest from its canonical serialization. No Executor-supplied digest is authoritative. The Verifier retrieves each exact object version independently and recomputes size and digest from returned bytes. Object existence alone is not evidence that the Task's external effect occurred.

### 6.4 ArtifactAuthorityReceipt

```json
{
  "schema": "mb.artifact-authority-receipt.v1",
  "authority_id": "artifact-authority-principal",
  "tenant_id": "opaque-tenant-id",
  "project_id": "opaque-project-id",
  "task_id": "opaque-task-id",
  "attempt_id": "opaque-attempt-id",
  "claim_id": "opaque-claim-id",
  "claim_jti": "unique-claim-token-id",
  "claim_generation": 1,
  "operation_id": "sha256:<64-lowercase-hex>",
  "policy_version": "effect-policy/<version>",
  "policy_digest": "sha256:<64-lowercase-hex>",
  "manifest_digest": "sha256:<64-lowercase-hex>",
  "object_versions": [
    {
      "object_id": "opaque-object-id",
      "version_id": "immutable-version-id",
      "size_bytes": 0,
      "digest": "sha256:<64-lowercase-hex>"
    }
  ],
  "retention_mode": "immutable-versioned",
  "created_at": "RFC3339-UTC",
  "signature": {
    "algorithm": "approved-algorithm",
    "key_id": "artifact-authority-key-id",
    "value": "detached-signature"
  }
}
```

The Authority receipt proves which immutable object versions it accepted and recorded; it does not prove that the external Task effect occurred. The Verifier must validate the Authority receipt, fetch each exact version independently, and recompute all byte-level digests. Authority signing material and delete/retention controls must not be available to the Executor.

### 6.5 EffectEvidenceRecord

```json
{
  "schema": "mb.effect-evidence.v1",
  "task_class": "repository.patch",
  "source_system": "named-authoritative-system",
  "source_record_id": "stable-provider-record-id",
  "operation_ref": "provider-operation-id",
  "operation_id": "sha256:<64-lowercase-hex>",
  "tenant_id": "opaque-tenant-id",
  "project_id": "opaque-project-id",
  "task_id": "opaque-task-id",
  "attempt_id": "opaque-attempt-id",
  "claim_id": "opaque-claim-id",
  "claim_jti": "unique-claim-token-id",
  "claim_generation": 1,
  "policy_version": "effect-policy/<version>",
  "policy_digest": "sha256:<64-lowercase-hex>",
  "observed_state": "provider-defined-state",
  "observed_at": "RFC3339-UTC",
  "source_version": "provider-version-or-etag",
  "raw_evidence_digest": "sha256:<64-lowercase-hex>"
}
```

The adapter must document why the named source is authoritative for the effect, its consistency model, freshness window, replay behavior, and whether the source can be modified by the Executor principal.

### 6.6 VerifierAttestation

```json
{
  "schema": "mb.verifier-attestation.v1",
  "verifier_id": "independent-verifier-principal",
  "verifier_build_digest": "sha256:<64-lowercase-hex>",
  "operation_id": "sha256:<64-lowercase-hex>",
  "policy_version": "effect-policy/<version>",
  "policy_digest": "sha256:<64-lowercase-hex>",
  "request_digest": "sha256:<64-lowercase-hex>",
  "tenant_id": "opaque-tenant-id",
  "project_id": "opaque-project-id",
  "task_id": "opaque-task-id",
  "attempt_id": "opaque-attempt-id",
  "claim_id": "opaque-claim-id",
  "claim_jti": "unique-claim-token-id",
  "claim_generation": 1,
  "artifact_manifest_digest": "sha256:<64-lowercase-hex>",
  "effect_evidence_digest": "sha256:<64-lowercase-hex>",
  "observed_at": "RFC3339-UTC",
  "verdict": "VERIFIED|REJECTED|DISPUTED|UNKNOWN",
  "reason_codes": ["bounded-machine-readable-code"],
  "valid_until": "RFC3339-UTC",
  "signature": {
    "algorithm": "approved-algorithm",
    "key_id": "verifier-only-key-id",
    "value": "detached-signature"
  }
}
```

The attestation is scoped to one Task attempt, claim generation, manifest and policy. It must not be replayable for another tenant, task, attempt, generation, manifest or policy version.

## 7. State machine and decision semantics

```text
ADMITTED
   |
   v
CLAIMED -> EXECUTING
              |
              v
       RESULT_CLAIMED (completed|failed|unknown)
              |
              v
       EVIDENCE_PENDING
              |
       +---------+----------+----------+
       |         |          |          |
       v         v          v          v
   VERIFIED  REJECTED   DISPUTED    UNKNOWN
       |                    |          |
       v                    +----+-----+
 TERMINAL-ELIGIBLE               |
                                 v
                     RECONCILIATION_PENDING
                         |             |
                         v             v
                  EVIDENCE_PENDING  UNKNOWN /
                                    DISPUTED_CLOSED
```

Every reported_status value (completed, failed, or unknown) is an untrusted Executor hint and follows the same EVIDENCE_PENDING verification path. A claimed failure is not accepted as proof of failure; only authoritative SoR evidence can produce REJECTED. UNKNOWN may enter RECONCILIATION_PENDING for a bounded, read-only SoR query, then return to EVIDENCE_PENDING with newly collected evidence or remain UNKNOWN. DISPUTED may enter RECONCILIATION_PENDING; it can return to EVIDENCE_PENDING only with new, independently collected evidence, or close as DISPUTED_CLOSED, a terminal non-success disposition that is not an additional verifier verdict and preserves both conflicting evidence records. Neither path may auto-convert to VERIFIED. Reconciliation never repeats the external side effect. A new execution attempt is permitted only after the SoR authoritatively establishes that the prior operation did not commit, and it remains bound to the same stable operation_id under the provider's idempotency semantics. Only VERIFIED can become terminal-eligible, and only after Ledger rechecks the current claim generation, deadline, attestation signature, policy allowlist, evidence freshness, and exact digest bindings. REJECTED is a negative determination; DISPUTED means authoritative observations conflict; UNKNOWN means the evidence is absent, stale, unavailable, incomplete, or non-authoritative.

No state transition in this design authorizes Terminal Receipt issuance, Directory ACK, Registry resolution, or Scope Lock release. Those require separate, later specifications and gates.

## 8. Independence qualification model

Independence is a conjunction of dimensions, not a label. For each Executor/Verifier/SoR/Storage boundary, evidence must be collected for:

1. **Administrative control:** named owners and recovery administrators; whether the Executor operator can alter verifier policy or evidence retention.
2. **Identity and credentials:** distinct principals, identity-provider controls, short-lived grants, no shared secret, and no Executor access to verifier keys.
3. **Storage:** write/delete rights, versioning/retention, backup and restore, and independently observable deletion/rollback events.
4. **Failure domain:** separate deployment, availability, logs, backups and recovery path; correlated failure explicitly modeled.
5. **Policy/code:** pinned verifier build and policy digest; controlled release path; reproducible tests; no runtime override by Executor.
6. **Observation source:** effect-specific authoritative read interface; source consistency and freshness guarantees; read-only verifier permission.
7. **Adversarial proof:** demonstrate that a compromised Executor cannot forge, alter, erase, substitute, or replay accepted evidence.

Each dimension is recorded as `PROVEN`, `PARTIAL`, `UNKNOWN`, or `FAILED`, with evidence references. The aggregate boundary is qualified only if every mandatory dimension is PROVEN for the declared threat model. A shared ultimate administrator remains an explicit residual risk even if service credentials and deployment identities are technically separated; do not claim independent administration without evidence.

## 9. Task-class adapter qualification

No generic "Task succeeded" adapter is allowed. Each Task class requires a separate qualification record:

| Required field | Example for repository mutation | Qualification requirement |
|---|---|---|
| Task class | `repository.patch` | Stable, versioned class identifier |
| External effect | Commit/tree update on authorized branch | Exact operation and allowed scope |
| Authoritative SoR | Git provider commit/tree API | Source authority documented |
| Stable operation ref | Commit SHA / provider operation ID | Immutable or versioned reference |
| Independent read | Verifier fetches commit/tree from provider | Read-only identity distinct from Executor |
| Artifact relation | Tree/file blobs match manifest | Byte-level verification |
| Fencing | Current task attempt/claim generation | Stale attempt cannot pass |
| Idempotency | Stable key + provider-native replay/query | Ambiguous result reconciled, not blindly retried |
| Negative evidence | Provider says absent/conflicting/stale | Maps to REJECTED/DISPUTED/UNKNOWN |
| Limits | Branch-only, no merge/deploy/default branch | Enforced outside Executor prompt |

The repository example is a qualification template, not an assertion that GitHub is already configured as an operational Task-effect provider. Other Task classes must not inherit its evidence rules.

## 10. Threat model and mandatory adversarial test catalogue

The implementation must test the actual provider, storage and verifier boundary. Mocks may test parsing and policy logic, but cannot prove operational independence.

| Test ID | Attack / fault injection | Required result |
|---|---|---|
| V01 | Executor reports completed, failed, or unknown without authoritative provider evidence | All reports remain untrusted; REJECTED or UNKNOWN as established by the SoR, never VERIFIED from the claim alone |
| V02 | Executor supplies forged digest | Read-back mismatch; REJECTED |
| V03 | Artifact bytes change after manifest creation | Version/digest mismatch; REJECTED |
| V04 | Artifact deleted or hidden from verifier | UNKNOWN; no terminalization |
| V05 | Cross-tenant manifest/provider reference | REJECTED; no data disclosure |
| V06 | Cross-task or cross-attempt evidence replay | REJECTED |
| V07 | Old claim generation reports success | REJECTED as stale |
| V08 | Same idempotency key and same canonical input, then conflicting input or task binding | Identical retry returns the same operation_id; conflicting input/task binding is rejected; no second side effect |
| V09 | Provider timeout after possible side effect | UNKNOWN; bounded read-only SoR reconciliation only; no re-execution until the prior effect is authoritatively resolved |
| V10 | Provider says success, Artifact Store unavailable | UNKNOWN |
| V11 | Artifact exists, provider effect absent | REJECTED |
| V12 | Conflicting authoritative observations | DISPUTED |
| V13 | Verifier key revoked or unknown | Reject attestation |
| V14 | Verifier policy version not approved | Reject attestation |
| V15 | Executor attempts to read verifier key | Access denied and audit event |
| V16 | Executor attempts artifact overwrite/delete | Access denied; immutable prior version preserved |
| V17 | Storage rollback to stale snapshot | Detected by independent checkpoint/version floor; UNKNOWN |
| V18 | Delayed evidence outside freshness window | UNKNOWN or REJECTED per policy |
| V19 | Verifier unavailable | UNKNOWN; fail closed |
| V20 | Ledger persistence fails after verified effect | Reconcile from SoR; do not repeat effect blindly |
| V21 | Same administrator controls Executor and Verifier | Independence qualification remains PARTIAL/UNKNOWN |
| V22 | Provider read API is eventually consistent | Wait/reconcile within bounded window; no premature success |
| V23 | Malicious artifact path or content type | Reject path traversal, unsafe parser, decompression bomb and content-policy violations |
| V24 | Executor exceeds resource/network/time budget | Terminate safely; result UNKNOWN unless SoR proves final effect |
| V25 | Authority receipt does not match stored object versions/bytes | Reject receipt; preserve UNKNOWN; no terminalization |

A test passes only when the observed output and persisted evidence match the expected disposition. A test name or mocked response is not evidence of provider independence.

## 11. Failure, retry and recovery policy

- Retry admission/dispatch only when the operation is known not to have crossed the external side-effect boundary, or when the provider offers safe idempotency.
- After an ambiguous timeout, query the authoritative SoR using the stable operation reference or idempotency key before any retry.
- If the provider cannot answer authoritatively, preserve UNKNOWN and do not mint terminal evidence.
- If a provider reports success but artifact read-back fails, preserve UNKNOWN; do not infer artifact correctness.
- If Artifact bytes verify but the effect source does not, reject the completion claim.
- If source records conflict, preserve both evidence digests and mark DISPUTED.
- Reconciliation is a read/compare operation by default. Any compensating side effect requires a separately authorized operation and a new Task attempt.
- Never release a Registry lock as a timeout workaround.

## 12. Implementation sequence and gates

This document does not authorize implementation against a production provider. Implementation must proceed in isolated, branch-only increments:

### Gate A — Contract freeze
- Approve canonical schemas, serialization, digest, signature and error-code registries.
- Define threat model and explicit non-goals for the first Task class.
- Reject any field that cannot be produced and independently checked.

### Gate B — Task-class and SoR selection
- Choose one narrowly bounded Task class.
- Name its authoritative SoR and prove the Verifier can read it independently.
- Define idempotency, consistency, freshness and reconciliation semantics.
- If no qualifying SoR exists, stop; that class remains UNKNOWN.

### Gate C — Artifact Authority prototype
- Implement a non-production isolated adapter with immutable object versions.
- Demonstrate independent byte read-back, digest recomputation, retention, access denial, and restore/rollback detection.
- Do not use the Executor's credentials for Verifier reads.

### Gate D — Executor sandbox prototype
- Implement one operation only, with bounded capabilities, no arbitrary host access, no unrestricted network, no default/Main/Production mutation, and no merge/deploy.
- Demonstrate idempotent request handling and safe termination.

### Gate E — Independent Verifier prototype
- Implement read-only source adapter and Artifact read-back.
- Pin policy/build digests and verifier-only signing identity.
- Verify every binding and freshness condition.
- Emit only VERIFIED/REJECTED/DISPUTED/UNKNOWN.

### Gate F — Adversarial qualification
- Execute V01–V25 against the real prototype boundaries.
- Record exact source commit, test run IDs, provider environment, policy digest, artifact digests and raw logs.
- Repeat after any material code, policy, provider or credential change.

### Gate G — Later terminalization integration
- Only after Gates A–F pass, separately specify Ledger Terminal Receipt, Directory Terminal ACK and Registry verification.
- Keep all terminalization paths fail-closed until their own exact-SHA tests and independent evidence pass.

## 13. Explicit non-goals and prohibited shortcuts

- No OpenCode integration.
- No OpenClaw integration.
- No assumption that an AI coding agent is an execution trust domain.
- No promotion of Gateway, Scheduler, Ledger, Completion Review, TBFW, or signed Executor claims into an effect witness.
- No production resource provisioning, provider selection, credentials, secrets, migrations, schema changes, Worker bindings, deployment, merge, or default-branch mutation in this architecture-only increment.
- No exactly-once claim unless a provider contract and fault-injection evidence support it.
- No synthetic positive test as a substitute for live read-back from the authoritative SoR.
- No human approval dependency is introduced as a runtime requirement; technical separation and automated verification are required. If the single ultimate owner can alter all domains, that residual risk must remain explicit rather than being hidden behind the word "independent".

## 14. Acceptance criteria for this architecture document

This design is accepted as a reference architecture only when reviewers can verify that:

- Executor and Verifier have distinct responsibilities and prohibited powers.
- All normative invariants I-01 through I-15 are represented in implementation contracts and tests.
- All seven contract envelopes (6.1–6.6, including both the Executor proposal and the canonical ArtifactManifest) are versioned and fully bound to Task/attempt/claim/policy identity.
- Each Task class identifies its own authoritative SoR; no generic success witness exists.
- Independence is evidenced across all mandatory dimensions, or the boundary is explicitly marked unqualified.
- V01–V25 have executable test plans and exact expected outcomes.
- UNKNOWN/DISPUTED are preserved end-to-end.
- No terminalization or Registry release path is enabled by this document.

**Current result:** ARCHITECTURE SPECIFIED / NOT IMPLEMENTED / NOT QUALIFIED. Phase 03 remains BLOCKED; Phase 04 remains NO-GO.
