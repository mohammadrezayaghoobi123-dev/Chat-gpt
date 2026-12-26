# Admission Plane and Registry-to-Runtime Integration — Design v1

**Date:** 2026-12-24  
**Status:** APPROVED FOR SOURCE IMPLEMENTATION — DEPLOYMENT AND KEY PROVISIONING NOT AUTHORIZED  
**Scope:** Source implementation on the approved feature branch is authorized. Key provisioning, live binding mutation, namespace creation/transfer, database migration execution, deployment, merge and Production change remain outside this approval and require separate authorization.

## 1. Executive finding

The Registry Claim and Scheduler admission flow is substantially implemented on Chat-gpt PR #779's source line, while the human OIDC Task Admission and private Orchestrator Runtime flow is implemented on a separate source line in PR #792. These are not yet one coherent source revision.

The two branches currently implement **different Task Admission protocols**:
- Scheduler/Registry path: Platform Admission Signer Grant, Scheduler Assertion, Directory Receipt, Registry claim/reservation linkage, direct Scheduler→Ledger calls.
- Human/OIDC path: TenantDirectory-issued OIDC Principal Grant, Runtime verification/current-policy recheck, Runtime→Ledger call.

The integration gap is not a missing Registry Claim implementation. It is the missing **admission-plane reconciliation and authority handoff** between these independently developed paths.

Recommended direction: preserve two explicit, discriminated admission modes (human OIDC and scheduler/Registry) and route all Ledger mutations through Orchestrator Runtime. Share only the final atomic Ledger persistence primitive and receipt/audit contract. Do not silently reinterpret one issuer's Grant as the other issuer's Grant.

## 2. Exact source evidence

### 2.1 PR #779 — Scheduler/Registry implementation

Repository: mohammadrezayaghoobi123-dev/Chat-gpt  
PR: https://github.com/mohammadrezayaghoobi123-dev/Chat-gpt/pull/779  
Branch: assistant/registry-access-jwt-ordering  
Head: 08783e68db0946ff2cb1fb032c98b2f42b40de0e  
Base: PR #760 branch integration/registry-historical-proof-terminal-v2-20261220.

Exact file blobs at that head:
- platform-admission-scheduler/worker.js: a1a0f81492fb0b70fa69e59700f60d1cbdc4f758
- platform-admission-scheduler/wrangler.toml: 628ba21f03b3c77b411b7a3daa3f5209aca19a00
- orchestrator-ledger.js: 1d61700b6796246e0c86afc6ca1f12285da148c1
- identity/tenant-directory.js: 3cc4de39d3f7ad49a467125814cdcd8ef367f4e4
- identity/tenant-directory-adapter.js: e10e69def4e81b191f037d4a2fe653dd0ec07c70

Observed flow:
1. Scheduler processIntent calls prepareRegistryClaimForAdmission.
2. Scheduler creates a Ledger worker assertion with subject orchestrator-scheduler, operation prepareRegistryClaimForAdmission.
3. Scheduler directly calls ledger.prepareRegistryClaimForAdmission.
4. Ledger discovers the unique active execution_start Registry operation in TenantDirectory, persists a deterministic claimRequestId and signed assertion in its own orchestrator_registry_claim_attempts row before the Directory RPC, and then calls TenantDirectory claimOutbox.
5. TenantDirectory verifies the scoped assertion and atomically compare-and-sets the Outbox row, increments claim generation/attempt count and appends the immutable claim event.
6. Scheduler calls Directory Policy Signer prepare-registry-admission, reserve-registry-admission, and authorize-registry; it verifies the linkage/reservation proofs.
7. Platform Admission Signer issues a Grant bound to request digest, Scheduler Assertion digest, Directory Receipt digest and optional Registry linkage digest.
8. Scheduler directly calls ledger.createTask, then validates Ledger receipt/outbox evidence before completing its durable intent.

The TenantDirectory claim transaction uses transactionSync; the compare-and-set, generation increment and claim-event insertion are in the same transaction. Cloudflare documents that a synchronous transaction commits atomically and rolls back if its callback throws. This is the correct primitive for the local atomic boundary, not a cross-DO transaction. Reference: https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/

Expired LEASED Outbox rows intentionally return REGISTRY_OUTBOX_RECONCILIATION_REQUIRED; they are not silently reclaimed. The SQL update contains an expired-lease predicate, but the preceding guard makes it unreachable in this method. Do not remove that guard or enable lease takeover until an authoritative reconciliation protocol proves whether the previous caller performed external effects.

### 2.2 PR #792 — Human OIDC and Runtime implementation

PR: https://github.com/mohammadrezayaghoobi123-dev/Chat-gpt/pull/792  
Branch: feat/oidc-human-principal-admission-grant-20261224  
Head: 5150374ab3a3541bf6a8f7d13fb612a4bd33c40a  
Base: PR #788 branch fix/ledger-independent-admission-grant-verification-20261224.

Exact file blobs at that head:
- orchestrator-runtime/worker.js: 97e83006c8023e4adc9f2387e878435e1f41a7cc
- orchestrator-runtime/wrangler.toml: d43c961f2fd1da35d519f47fac15f7fb1bf93ba2
- orchestrator-ledger.js: 90c345924ce8a708905b8bb082a76c6c03fb2a4f
- identity/tenant-directory.js: 684004d772ec029c6f2c0692edce0b1cc0b20d36

Observed flow:
1. MCP OIDC authenticates a human Principal.
2. TenantDirectory issueTaskAdmissionGrant signs a short-lived human Task Admission Grant.
3. Runtime validates the Grant, recomputes Task/idempotency/input digests and rechecks current TenantDirectory membership/policy.
4. Runtime signs an Orchestrator assertion and calls Ledger createTask.
5. Ledger independently verifies the TenantDirectory Grant and atomically persists Task, Receipt, Audit and consumed Grant JTI.

Runtime's explicit OPERATIONS allowlist includes createTask, claimTask, transition and outbox operations, but does not include prepareRegistryClaimForAdmission. Its dispatch path invokes only ledger[operation]. Its current CALLER_POLICY.createTask authorizes orchestrator-scheduler; no human-MCP Task creation operation/caller is exposed. The Runtime branch does not contain platform-admission-scheduler/worker.js.

### 2.3 The source branches do not form one integration candidate

- PR #779 contains the Scheduler/Registry path and its direct Ledger binding, but does not contain the private orchestrator-runtime Worker.
- PR #792 contains the private Runtime and OIDC Grant path, but does not contain platform-admission-scheduler or the Registry Claim pipeline.
- The Scheduler Wrangler config on PR #779 binds ORCHESTRATOR_LEDGER directly to chat-gpt111 / Staging chat-gpt111-staging.
- PR #792 establishes Orchestrator Runtime as the Ledger caller boundary.
- Therefore PR #779's direct Scheduler→Ledger calls are incompatible with the intended Orchestrator-only Ledger authority boundary until routed through Runtime.
- PR #792's OIDC Grant schema does not currently bind the Registry linkage digest or the Platform Admission Scheduler proof chain. These are distinct issuer/proof contracts, not interchangeable tokens.

Separate green CI runs on each branch cannot prove cross-branch integration. PR #779 exact head 08783e68db0946ff2cb1fb032c98b2f42b40de0e has Cloud Engineering Connector CI and Full History Secret Scan success. PR #792 exact head 5150374ab3a3541bf6a8f7d13fb612a4bd33c40a has 255/255 tests and Full History Secret Scan success. No combined-head test has been run.

### 2.4 Ledger Admission Receipt schemas are incompatible

A second source-level incompatibility was found by comparing the exact PR #779 and PR #792 Ledger blobs.

PR #779 (blob `1d61700b6796246e0c86afc6ca1f12285da148c1`) uses a receipt schema keyed by `admission_id`, with a unique `jti`, `action`, `resource_digest`, `registry_linkage_digest` and `created_at`. Its Task Admission flow is the Platform Admission Signer path.

PR #792 (blob `90c345924ce8a708905b8bb082a76c6c03fb2a4f`) uses a different schema keyed by `receipt_id`, with `issuer`, `admission_jti`, `grant_sha256`, `rechecked_at`, `recheck_decision_id`, `consumed_at`, `evidence_json`, `evidence_sha256`, `replay_fingerprint_sha256` and `audit_event_id`. Its Task Admission flow is the TenantDirectory OIDC Grant path.

These are not additive changes to one table. Copying either entire Ledger file over the other would discard a distinct receipt contract, and reusing a Grant verifier without a migration would make replay/idempotency behavior ambiguous. The integration therefore needs a new, explicit superset receipt contract and a transactional, lossless migration that preserves every existing field and classifies legacy evidence without fabricating missing recheck/evidence fields. New writes must include an explicit signed admission mode; legacy rows must remain marked as legacy and must not be silently promoted to either new mode.

**Implementation-base ruling:** use PR #779 head `08783e68db0946ff2cb1fb032c98b2f42b40de0e` as the implementation base because it contains the later Registry/Scheduler pipeline and Ledger schema through the Registry claim migrations. Forward-port the OIDC human issuer and Runtime behavior from PR #792 into that code line. Do not start from the smaller PR #792 Ledger and attempt to reconstruct the later Registry schema/migrations.

## 3. Root-cause classification

1. **Authority split:** Scheduler currently binds Ledger directly and creates Ledger worker assertions itself; Runtime is intended to be the only Ledger mutation gateway.
2. **Admission protocol split:** Platform Admission Signer Grant and TenantDirectory OIDC Grant have different issuer/proof semantics and required claim sets.
3. **Runtime API gap:** Runtime does not expose a Registry Claim preparation operation and its current createTask policy is Scheduler-only.
4. **Human caller gap:** No production MCP source call site was found that sends the OIDC human Grant to Runtime. No public create_task tool should be invented as a shortcut.
5. **TenantDirectory custody gap:** PR #793 proposes a dedicated TenantDirectory Worker and named RPC entrypoints. Both the Scheduler/Registry and Runtime paths still need to consume that boundary without direct DO binding access.
6. **Cross-DO uncertainty:** Ledger intent persistence, TenantDirectory claim, Directory reservation, Platform Signer issue, and Ledger Task commit are separate durability boundaries. A timeout after any boundary is UNKNOWN until exact replay/reconciliation evidence is retrieved.\n7. **Receipt schema incompatibility:** PR #779 and PR #792 define different immutable Admission Receipt schemas and different replay keys. A lossless schema migration and explicit legacy classification are required before the two Grant modes can share one Ledger.

## 4. Recommended target architecture

### 4.1 Keep two explicit admission modes

Use a discriminated internal request type. The exact public/API contract remains unchanged until separately approved.

**Mode A — human_oidc**
- Origin: authenticated MCP OIDC human Principal.
- Issuer: TenantDirectory human Grant issuer.
- Proofs: OIDC-derived Principal, current Membership/Policy snapshot, Task digest, idempotency digest, input hash, admission ID, Grant JTI.
- Caller: an explicitly authorized MCP→Runtime service identity that preserves the human Principal as signed, scoped data.
- Ledger: independently verifies the TenantDirectory Grant and atomically consumes its JTI with Task/Receipt/Audit.

**Mode B — scheduler_registry**
- Origin: authenticated Platform Scheduler.
- Issuer: Platform Admission Signer, unless a separately approved issuer migration replaces it.
- Proofs: Scheduler Assertion, Directory Policy Receipt, Registry linkage digest, historical reservation proof, Registry claim generation/event/JTI and Task/idempotency/input digests.
- Caller: Scheduler→Runtime using the Scheduler role; Runtime is the only service that calls Ledger.
- Ledger: independently verifies the Platform Admission Grant and all Registry-linked evidence before atomic Task/Receipt/Audit persistence.

Do not infer one mode from token prefix, caller-controlled fields, missing claims or issuer fallback. The mode must be explicit, signed, and validated against a mode-specific strict schema. Unknown mode, mixed-mode claims, missing proof or issuer mismatch fails closed.

### 4.2 Runtime operations and capability translation

Runtime must expose only named, role-scoped operations. Proposed internal operations:
- prepareRegistryClaimForAdmission: Scheduler role only; Runtime verifies Scheduler caller assertion, derives Task scope, signs a Runtime→Ledger assertion that carries verified Scheduler actor/JTI and exact scope, then calls the Ledger preparation method.
- createHumanTask: MCP-ingress role only; Runtime validates the human Grant and TenantDirectory policy, then calls the human-mode Ledger admission method.
- createScheduledTask: Scheduler role only; Runtime validates the Platform Admission Grant/proof envelope, Registry linkage and Directory receipt, then calls the scheduler-mode Ledger admission method.
- applyMembershipRevocationFence: dedicated tenant_control role only; Runtime accepts only the exact tenantId, transitionId and signed TenantDirectory transition assertion, selects the existing tenant-keyed Ledger Durable Object, and forwards the expected tenant/transition scope. Runtime mints both a short-lived HMAC Worker Assertion and an Ed25519 Orchestrator Assertion carrying the verified tenant_control principal, upstream caller JTI, operation, tenant and transition. Ledger verifies both Runtime proofs at its own boundary, then independently verifies the Ed25519 TenantDirectory transition and matches its signed tenant/transition before mutation. The HMAC Runtime assertion JTI is consumed inside the same Ledger transaction as the fence/receipt write. The control Worker has a dedicated single-role caller key; it does not receive the Runtime verification key ring.

The membership-revocation route is now implemented on this feature branch through the end-to-end source trust boundary: MCP control → authenticated private Runtime → dual Runtime proofs → tenant-keyed Ledger → verified TenantDirectory transition. Its source Wrangler config binds the MCP control Worker to the private Staging Runtime and declares a Staging-only signing-key contract. The tenant_control key and Runtime/Ledger signing keys are intentionally not provisioned. Missing Runtime binding/key configuration or Runtime proof verification fails closed; there is no direct Ledger mutation fallback. The Ledger consumes the Runtime HMAC assertion JTI atomically with the revocation fence/receipt. This does not authorize a live binding change, key provisioning or deployment.

The Runtime must not mint a Scheduler identity or forward unsigned actor headers. Ledger should authenticate Runtime as its caller and verify the Runtime assertion binds the upstream verified caller role, principal, JTI, operation and exact Task scope. The current Ledger method's expectation of a direct Scheduler Worker assertion must be redesigned as part of this capability translation; do not simply pass a Runtime assertion into a verifier expecting a Scheduler assertion.

### 4.3 TenantDirectory access

After PR #793's separate design approval and implementation:
- Scheduler/Runtime call named TenantDirectory RPC entrypoints through private Service Bindings.
- No Scheduler or Runtime Worker binds directly to the TenantDirectory Durable Object namespace.
- MCP ingress receives only the MCP-scoped RPC entrypoint.
- Grant private signing key remains isolated in the TenantDirectory Worker.
- Runtime's current-policy recheck and Scheduler Registry Claim/Reservation use distinct role-scoped entrypoints.
- The Runtime-only Ledger mutation path for membership revocation does not complete PR #793's TenantDirectory isolation work: the control Worker still uses the existing TenantDirectory provisioning adapter to begin and reconcile revocation. Named TenantDirectory RPC isolation remains separately gated.
- The live Cloudflare inventory must be refreshed before any deployment; no live TenantDirectory or Ledger namespace was observed in the 2026-12-24 account snapshot.

### 4.4 Atomicity and recovery boundaries

Retain the existing durable-intent pattern:
1. Scheduler persists its intent and exact deterministic claim request ID/assertion before the TenantDirectory RPC.
2. TenantDirectory atomically consumes the claim request and appends its immutable claim event.
3. Directory Policy Signer persists/returns reservation evidence with an immutable linkage digest.
4. Platform Admission Signer issues the mode-specific Grant.
5. Runtime forwards the exact Grant/proofs to Ledger.
6. Ledger atomically consumes the correct mode's one-time Grant JTI and persists Task, Admission Receipt, Audit and any required outbox records.

A lost response after a committed remote step is UNKNOWN. Retry must reuse the exact same idempotency/claim identity and retrieve authoritative evidence. Do not mint a new claim generation, new Grant, or new request ID until reconciliation proves the previous step did not commit. Expired leases require authoritative reconciliation; no automatic lease takeover.

### 4.5 Unified immutable Admission Receipt contract

The implementation must migrate the PR #779 receipt table to a canonical superset that preserves the Platform Admission fields (`action`, `resource_digest`, `registry_linkage_digest`) and the OIDC evidence fields (`issuer`, `admission_jti`, `grant_sha256`, `rechecked_at`, `recheck_decision_id`, `consumed_at`, `evidence_json`, `evidence_sha256`, `replay_fingerprint_sha256`, `audit_event_id`). Migration must run transactionally, preflight row counts and uniqueness conflicts, preserve all original values, and never synthesize missing evidence. Historical Platform receipts without OIDC recheck evidence remain explicitly legacy-classified; they are not upgraded to `human_oidc`. New receipts bind `admission_mode` to the signed Grant and immutable Audit metadata.

### 4.6 Legacy receipt and Grant compatibility

The new mode-specific methods must not let a legacy, mode-less Grant authorize a new Task. Existing PR #779 receipts represent the historical Platform Admission contract and must be retained as `legacy_platform_admission`; they are not silently promoted to the new `scheduler_registry` mode. Existing PR #792 receipts with complete TenantDirectory evidence may be classified as `human_oidc` only after exact issuer and evidence validation.

For legacy retries, permit only an exact match to an already-persisted Task, immutable Receipt and Grant digest. A legacy Grant without an explicit signed `admissionMode` must never create a new Task. New Platform Admission Grants must sign `admissionMode=scheduler_registry`; new TenantDirectory human Grants must sign `admissionMode=human_oidc`. Unknown, missing or mixed mode claims fail closed for new writes.

## 5. Implementation sequence after approval

1. Create a new feature branch from PR #779 exact head `08783e68db0946ff2cb1fb032c98b2f42b40de0e`, then forward-port PR #792's OIDC/Runtime changes and PR #788's independent Grant verification. Preserve the newer Registry schema and source; pin exact parent SHAs; do not merge any PR.
2. Add contract tests first (RED) for both admission modes, issuer separation, Runtime-only Ledger authority, upstream caller binding and mixed-mode rejection.
3. Add Runtime role-scoped operations and capability translation. The tenant_control membership-revocation operation is source-implemented and covered by caller-role, scope-binding, fail-closed and replay/negative tests. Any remaining Scheduler-to-Ledger bypass must still be removed only after equivalent Runtime path tests pass.
4. Add a transactional, lossless migration to the unified immutable Admission Receipt superset; preflight duplicate task/admission/JTI/idempotency keys and preserve legacy rows without fabricating missing evidence. Then add strict mode-specific Ledger validators while preserving Task/Receipt/Audit atomicity and one-time JTI consumption.
5. Route Registry Claim/Reservation through dedicated TenantDirectory named RPC entrypoints from PR #793's approved architecture. Keep TenantDirectory private key isolated.
6. Reconcile Directory Policy Signer and Platform Admission Signer contracts with the selected scheduler mode. Do not delete the Platform Admission Signer or silently switch issuer.
7. Add real integration tests across Scheduler → Runtime → TenantDirectory → Directory Policy Signer → Platform Admission Signer → Ledger using real Durable Objects, not stubs alone.
8. Add fault injection after every remote commit boundary, concurrent claim race, duplicate JTI, duplicate claim request, expired lease, stale generation, lost response, tenant/project substitution, issuer/mode confusion, key rotation and exact replay.
9. Run CI, Full History Secret Scan, npm audit, syntax/Wrangler checks and exact-head evidence on the final combined PR. No test is passed by inference.
10. Keep all PRs Draft/Open/Unmerged; no live deployment until a separate Staging approval and fresh resource preflight.

## 6. Decisions and authorization gates

1. **Admission mode policy — APPROVED FOR SOURCE IMPLEMENTATION:** keep separate `human_oidc` and `scheduler_registry` modes with strict discriminated schemas and separate Ledger verification paths. No cross-mode fallback.
2. **Human Task creation caller — UNRESOLVED / NOT WIRED:** do not authorize a new MCP Task-creation caller until the exact production caller and its source provenance are identified. Do not create a public `create_task` tool or reuse Scheduler authority.
3. **Scheduler caller — APPROVED:** preserve the existing Scheduler role for `prepareRegistryClaimForAdmission` and `createScheduledTask`; route these operations through the private Runtime and verify the Runtime-signed upstream actor proof at Ledger.
4. **Registry lease policy — PRESERVE:** retain no-auto-reclaim behavior after expiry until authoritative reconciliation proves the previous attempt's external effect status.
5. **Deployment and key custody — NOT AUTHORIZED:** source changes and CI on the feature branch are approved; provisioning keys, changing live bindings/namespaces, Staging deployment, merge and Production changes require separate explicit approval.

## 7. Acceptance criteria

- Exactly one Ledger mutation boundary for Task Admission, Registry claim and membership-revocation operations: Orchestrator Runtime.
- Scheduler cannot bind directly to Ledger or possess Ledger worker assertion keys.
- MCP TenantDirectory control cannot mutate Ledger directly. Its revocation request must pass through the private Runtime using the tenant_control role and a dedicated caller key. Runtime selects the existing tenant-keyed Ledger object and supplies an HMAC Worker Assertion plus an Ed25519 Orchestrator Assertion binding tenant_control principal, caller JTI, operation, tenant and transition. Ledger independently verifies both Runtime proofs, the signed TenantDirectory transition, and exact expected tenant/transition scope before mutation; it consumes the Runtime assertion JTI in the same transaction. Missing or invalid Runtime proofs fail closed, with no direct Ledger fallback.
- TenantDirectory begin/reconciliation still uses the existing control-plane access path; PR #793 named RPC isolation remains a separate acceptance gate.
- MCP ingress cannot call scheduler-only operations.
- Human and Scheduler/Registry admission modes are explicit, mutually exclusive, issuer-verified and fail closed.
- Registry claim and reservation proofs bind tenant/project/task/environment/operation/outbox/attempt/request digest/generation/JTI.
- TenantDirectory's claim event and outbox transition remain one SQLite transaction.
- Task/Receipt/Audit/Grant-JTI consumption remain one Ledger transaction.
- Every cross-DO timeout remains UNKNOWN until authoritative reconciliation.
- No new public Task creation endpoint, Scheduler policy bypass, key provisioning, binding mutation, deployment or Production change.

## 8. Safety boundary

Source implementation on the approved feature branch is authorized. This approval does not authorize live infrastructure actions. It does not:
- change Main/default or Production source, public/API contracts, database schema, Wrangler config or tests outside the feature branch;
- create or migrate a Durable Object namespace;
- provision secrets or signing keys;
- alter Cloudflare bindings, deploy Workers or perform authenticated Staging requests;
- merge PR #779, #792, #788, #793 or any other PR;
- write to Main/default or Production.

**Current classification:** SOURCE_IMPLEMENTATION_IN_PROGRESS / SCHEMA_V34_MIGRATION_AND_CROSS_MODE_RECEIPT_REPLAY_GUARD_SOURCE_IMPLEMENTED / ADMISSION_MODE_VALIDATOR_COMPLETION_NOT_YET_PROVEN / SCHEDULER_TO_RUNTIME_ROUTING_SOURCE_PRESENT / LEDGER_RUNTIME_ASSERTION_REQUIRED_FOR_REVOCATION / TENANT_CONTROL_PRINCIPAL_OPERATION_TENANT_TRANSITION_AND_JTI_BOUND / RUNTIME_HMAC_ASSERTION_JTI_CONSUMED_ATOMICALLY_WITH_REVOCATION / TENANT_CONTROL_SECRET_AND_RUNTIME_SIGNING_KEYS_NOT_PROVISIONED / HUMAN_TASK_CALLER_UNKNOWN_AND_FAIL_CLOSED / TENANTDIRECTORY_RPC_ISOLATION_REQUIRES_SEPARATE_APPROVAL / CI_AND_FULL_HISTORY_SCAN_PENDING_ON_CURRENT_HEAD / NO_KEY_PROVISIONING_OR_DEPLOYMENT_AUTHORIZED.
