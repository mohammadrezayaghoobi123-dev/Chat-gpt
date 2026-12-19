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


## F. Evidence-source and Worker-boundary inventory (read-only)

Inventory baseline: parent integration commit `69021f3644aa2b1a2b8d60ab0bbc871c90904046`. The recursive Git tree contained 267 entries. This inventory is limited to repository code, tests, and Wrangler manifests at that exact commit; it does not assert facts about external systems that are not represented in the repository.

### Observed deployed Worker boundaries

- `cloud-engineering-connector/wrangler.toml` declares the primary `chat-gpt111` Worker with Durable Object bindings for `OrchestratorLedger` and `TenantDirectory`, and service bindings to the Admission Signer and Platform Admission Scheduler. Its staging environment has isolated DO bindings and service bindings.
- `cloud-engineering-connector/platform-admission-signer/wrangler.toml` defines a separately deployable Platform Admission Signer Worker, but its implementation issues admission grants and owns an `ISSUANCE_REGISTRY`; it is not a read-only terminal evidence verifier.
- `cloud-engineering-connector/platform-admission-directory-signer/wrangler.toml` defines a separately deployable Directory Signer Worker. Its implementation calls TenantDirectory and TenantRegistry, signs admission/reservation assertions, and therefore has authority and write/signing responsibilities incompatible with the required read-only independent verifier boundary.
- `cloud-engineering-connector/admission-signer/wrangler.toml` defines a separate execution Admission Signer Worker. Its implementation provisions/rewraps execution signing keys and signs execution permits; this is admission authority, not independent effect verification.
- `cloud-agent/wrangler.toml` defines a separate Cloud Agent Worker. Its current `src/worker.js` exposes bounded, read-only GitHub project inspection and file reading plus a model-budget Durable Object. No terminal-evidence collection, independent external effect observation, or terminal-attestation issuer is implemented there.

Separate Wrangler script names prove deployable process boundaries only. They do not prove separate credentials, operator control, source independence, or a read-only verifier contract. No inspected existing Worker currently satisfies all required verifier properties.

### Existing evidence-like modules and their actual scope

- `orchestrator-reconciliation-evidence.js` accepts Ed25519 evidence only for operation `reconcileExpiredLease`; claims bind task/tenant/project, previous owner and prior generation, issuer, evidence ID, issue/expiry, and signature. It does not attest task effects or outcomes.
- `orchestrator-reviewer-identity.js` validates reviewer assertions with purpose `completion-review` and binds review request, executor, commit, evidence digest, task version, and review outcome/report digest. This is completion-review provenance, not a generic terminal attestation. No separate reviewer Worker/deployment manifest or independent source-collection adapter was found in the inspected tree.
- The Directory Signer has a dedicated Registry reservation signing purpose and checks reservation-key separation from Scheduler and Directory policy keys. That proves a reservation assertion boundary, not a terminal-evidence issuer or independent observer.
- The Platform Admission Signer has a distinct admission-grant key purpose and issuance registry. Reusing its grant key for terminal evidence would collapse authority domains and is prohibited by this design.

### Source inventory result

At this baseline, the repository contains no implemented Artifact Service, external witness adapter, general-purpose terminal evidence source registry, evidence lineage resolver, or policy-bound multi-domain source collector. Existing Executor/Worker assertions, Ledger records, Directory events, Registry events, completion-review assertions, and reconciliation evidence all arise within the same project-controlled execution/governance trust fabric or have a narrower non-terminal purpose. They must not be counted as independent external-effect trust domains without separately evidenced upstream provenance.

**Decision:** no currently inspected source qualifies as an independent external-effect witness. Evidence quorum is therefore not implementable honestly from the present inventory. Keep terminal outcome `UNKNOWN`, preserve the active Scope Lock, and do not manufacture a verifier by relabeling an existing signer/reviewer. A future implementation must first identify and integrate real external evidence systems and prove their collection path, operator/trust-domain separation, issuer/key purpose, immutable reference, freshness, and contradiction handling.

### Exact parent quality-gate observation

On parent SHA `69021f3644aa2b1a2b8d60ab0bbc871c90904046`, GitHub check run `151489393318` (`SonarCloud Code Analysis`) failed with 6.1% duplication on new code against a 3% limit. The check run had zero GitHub annotations, and the accessible PR review/comment payload did not identify duplicate file/line ranges. Sonar's component-measures page was not accessible to the current audit client. This is an evidence-access blocker, not permission to guess or suppress duplication findings. Obtain the exact Sonar duplication detail from an authorized SonarQube project view before refactoring.


## G. Exact-head revalidation — 2026-12-15

Revalidation baseline: current parent PR #683 head `f0ce2b431a6195e91d9456f32fc0b6bad3da9d95`. This addendum supersedes the earlier implication that commit `69021f3644aa2b1a2b8d60ab0bbc871c90904046` is the latest integration baseline. The original inventory above remains a historical observation at its explicitly named SHA.

### Current source findings

Read-only inspection of the exact revalidation baseline confirms the core terminalization blockers remain:

1. **Ledger:** `getTerminalTaskReceipt` reconstructs a version-2 payload from the current Task row, immutable Admission Receipt, and (for `COMPLETED`) Completion Review request/receipt and reviewer-consumption evidence. It returns `sha256Canonical(payload)`; it does not persist a distinct signed immutable Ledger Terminal Receipt or append-only terminalization event.
2. **TenantDirectory:** `getRegistryOperationReceipt` still returns `terminal: false` and `sourceLedgerReceiptDigest: null`. It validates the acceptance event, audit event, active Scope Lock, and outbox state, but it does not provide a terminal ACK receipt or bind a Ledger Terminal Receipt digest.
3. **TenantRegistry:** `resolvePermitAdmission` still requires a valid Ledger terminal response, rejects terminal states other than `COMPLETED` with `TERMINAL_TASK_REQUIRES_ADJUDICATION`, and requires Directory terminality, `operationState === "COMPLETED"`, `outboxState === "ACKNOWLEDGED"`, and event revision >= 2. The current Directory acceptance receipt cannot satisfy these terminal predicates.
4. **Policy:** the TenantDirectory policy decision still lacks an authoritative Evidence Policy ID/version/digest, risk tier, evidence-source requirements, and quorum thresholds.
5. **Independent source inventory:** the recursive tree at the current parent SHA contains no implemented Artifact Service or external-witness adapter. The existing reconciliation and completion-review identities retain their narrow purposes; they are not independent external-effect witnesses.

The previously approved local Registry transaction ordering remains intact: immutable resolution event and receipt are persisted before deleting the exact active Scope Lock, within one local transaction. Preserve this boundary.

### Exact-head verification

For PR #683 head `f0ce2b431a6195e91d9456f32fc0b6bad3da9d95`:

- Cloud Engineering Connector CI run `49644719008`: **SUCCESS**.
- `npm audit --audit-level=moderate`: **0 vulnerabilities**.
- Cloudflare Durable Object Vitest: **47 files / 467 tests passed**.
- Platform Admission Signer Vitest: **1 file / 10 tests passed**.
- Platform Admission Scheduler Vitest: **1 file / 10 tests passed**.
- `npm run check`, JavaScript syntax checks, and Wrangler dry-runs for primary/staging connector, Directory Signer, Scheduler, and Admission Signer: **SUCCESS**.
- Post-deploy Staging smoke: **SKIPPED**; no deployment or live migration occurred.
- Full History Secret Scan run `49644719054`: **SUCCESS**; 9,629 commits scanned, no leaks; merge-resolution coverage 221 covered / 220 eligible / 0 unsupported / 0 unscanned.
- Allowlist-necessity proof remains **UNKNOWN / NOT RUN**. A clean baseline scan does not establish that every historical exception is necessary.

### Branch synchronization and superseded candidate

- PR #683 current head is `f0ce2b431a6195e91d9456f32fc0b6bad3da9d95`.
- This terminalization PR's head remains `344265babf43bca6867a6854ae92c11b81888782`, whose parent is `db178a8236f9e183f4f493b36a35443fedd6dcd4`. The current #683 parent has advanced five commits beyond that common baseline; this documentation-only child branch is not synchronized to the latest parent.
- PR #704's older v15-only implementation is not a safe merge candidate for #683. The current #683 branch already contains the dual-v14 migration path and advances the Registry schema through v15/v16/v17, with explicit tests for the PR #618 shape, the PR #631 shape, and a mixed unsupported shape. The two branches are divergent; do not merge PR #704 wholesale or replace the newer v17 path with its older implementation.

### Current disposition

Keep terminal outcome **UNKNOWN** and the Registry Scope Lock held until real independent evidence sources, authoritative policy snapshots, verifier trust separation, Ledger Terminal Receipt, Directory ACK, and Registry resolution are implemented and independently verified. Do not count project-controlled Ledger/Directory/Registry records or existing reviewer/reconciliation assertions as independent external-effect evidence without proven upstream lineage.

This addendum is read-only with respect to runtime behavior. It does not authorize merge, deployment, live migration, Main/Production mutation, or Scope Lock release.


## H. Live Cloudflare resource inventory — 2026-12-19 (read-only)

**Method:** Cloudflare API GET requests only, through the connected account. The inventory records resource metadata and binding names/types only. No secret values, secret payloads, Worker source bundles, queue messages, database rows, or credentials were read.

**Scope limitation:** the connected Cloudflare account list returned one account. These observations establish only the resources visible in that account; they do not prove that no external account, provider, or separately administered deployment exists.

### H.1 Live Worker deployments

The account's Worker Script inventory returned exactly three Workers:

| Worker | Newest listed deployment version | Newest listed deployment time | Live binding observation |
|---|---|---|---|
| `chat-gpt111` | `b4667a11-aa74-49ca-8d29-2f7b62608de0` (100%) | 2026-11-03T14:29:40Z | No Durable Object namespace or Service Binding for Ledger, TenantDirectory, Admission Signer, or Scheduler was returned. |
| `chat-gpt111-staging` | `2a3283f0-f443-4d51-885c-e30e4ff7434a` (100%) | 2026-11-02T19:15:06Z | `WRITE_CONTROL` is the only Durable Object binding returned. No Ledger, TenantDirectory, TenantRegistry, Admission Signer, or Scheduler binding was returned. |
| `master-brain-cloud-agent` | `b5a8f54d-e2bc-4e3f-8a4b-b2172b739e2c` (100%) | 2026-11-03T14:17:53Z | Durable Object bindings are `AgentBudget` and `AgentSession`; no Artifact Service or terminal-evidence collection binding was returned. |

Secret binding names and values are intentionally omitted from this inventory. Their presence is not used as evidence of any application integration.

### H.2 Durable Objects and queues

The live Durable Object Namespace inventory returned exactly three namespaces:

- `AgentBudget` on `master-brain-cloud-agent`.
- `AgentSession` on `master-brain-cloud-agent`.
- `WriteControl` on `chat-gpt111-staging`.

No live namespace for `OrchestratorLedger`, `TenantDirectory`, `TenantRegistry`, `AdmissionIntentQueue`, `AdmissionIssuanceRegistry`, or a Terminal Evidence Verifier was returned.

The live Queue inventory returned six queues:

- `chat-gpt111-orchestrator-outbox`
- `chat-gpt111-orchestrator-outbox-dlq`
- `chat-gpt111-orchestrator-outbox-dlq-quarantine`
- `chat-gpt111-staging-orchestrator-outbox`
- `chat-gpt111-staging-orchestrator-outbox-dlq`
- `chat-gpt111-staging-orchestrator-outbox-dlq-quarantine`

A separate GET of the consumer list for each of the six queue IDs returned **zero consumers**. Queue existence therefore does not establish a running publisher/consumer path, terminal ACK delivery, or reconciliation.

### H.3 Storage inventory

- D1 database listing returned **zero databases**.
- R2 bucket listing returned Cloudflare error code `10042`: R2 must be enabled through the Cloudflare Dashboard. No R2 bucket inventory was available; this is not represented as a successful empty-bucket listing.
- KV namespace listing returned only `chat-gpt111-oauth-production` and `chat-gpt111-oauth-staging`. No artifact/evidence namespace was observed.
- No Artifact Service, independent evidence object store, or external witness source was identified in the inspected Cloudflare resources.

### H.4 Source-manifest versus live-resource drift

At PR #683 parent source head `8440c484f0e7f3ed599561228c6209e50be4477d`, the source manifests declare integrations not present in the live Worker settings inventory:

| Source manifest | Blob SHA | Declared source-side integration |
|---|---|---|
| `cloud-engineering-connector/wrangler.toml` | `8d222e968bda6a7a2df2f3ec13a27bb6cc2c5d8f` | `ORCHESTRATOR_LEDGER`, `TENANT_DIRECTORY`, `ADMISSION_SIGNER`, `PLATFORM_ADMISSION_SCHEDULER`; Staging additionally declares `TENANT_REGISTRY`. |
| `cloud-engineering-connector/platform-admission-signer/wrangler.toml` | `1193dabead270338d064038503ba0a6bccd277f4` | Separate Platform Admission Signer Worker and `ISSUANCE_REGISTRY`. |
| `cloud-engineering-connector/platform-admission-scheduler/wrangler.toml` | `628ba21f03b3c77b411b7a3daa3f5209aca19a00` | Separate Scheduler Worker, `ADMISSION_INTENT_QUEUE`, Directory Signer and Platform Admission Signer service bindings, and Ledger binding. |
| `cloud-engineering-connector/platform-admission-directory-signer/wrangler.toml` | `9cf2d5af2c23c55fb352a38dbe134af38c1c2181` | Separate Directory Signer Worker and TenantDirectory binding; Staging also declares TenantRegistry. |

The live account inventory does not contain those separate Signer/Scheduler Workers or their Durable Object namespaces, and the live primary/staging Worker settings do not contain the source-declared Ledger/Directory/Signer/Scheduler bindings.

**Classification:** source configuration exists, but live deployment parity is **UNVERIFIED / NOT OBSERVED**. The mismatch is a deployment/configuration gap, not evidence that the source code is absent. No deployment or binding change was attempted.

### H.5 Evidence-source independence disposition

None of the observed Cloudflare resources qualifies as an independent external-effect witness:

- The three Workers are project-controlled deployments; their existence does not establish independent upstream observation.
- The AgentBudget and AgentSession Durable Objects are control/runtime state, not independent evidence of an external effect.
- The six Outbox/DLQ queues have no registered consumers.
- OAuth KV namespaces are not an Artifact Service or immutable evidence store.
- No R2 or D1 evidence store was observed in the connected account.

The inventory therefore does not satisfy Phase 1's requirement for provenance-verified, independently administered evidence sources. A separate Worker name, a distinct KID, or a queue name must not be counted as an independent trust domain.

### H.6 Required disposition

1. Preserve `ARTIFACT_VERIFICATION_UNAVAILABLE` and `RECONCILIATION_HOLD` where independent evidence is unavailable.
2. Keep terminal outcome `UNKNOWN`; do not issue a supported/rejected terminal decision from Task state, Outbox state, or an Executor assertion alone.
3. Keep the Registry Scope Lock held. Do not release it based on this inventory.
4. Do not infer production readiness from source manifests, local tests, or historical CI.
5. The next valid Phase 1 action is to identify and independently verify a real external evidence provider/source and its administrative, credential, storage, failure-domain, and code/policy independence. No provider is selected or invented by this audit.

**Safety:** this update records GET-only metadata. It performs no Worker deployment, binding/secret mutation, queue operation, database migration, merge, or Production change.
