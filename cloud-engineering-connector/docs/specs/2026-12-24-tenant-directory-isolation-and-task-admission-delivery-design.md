# TenantDirectory Worker Isolation and Task Admission Delivery — Design v1

**Date:** 2026-12-24  
**Status:** ENGINEERING DESIGN — AWAITING USER APPROVAL  
**Parent implementation:** Chat-gpt PR #792  
**Design branch base:** `5150374ab3a3541bf6a8f7d13fb612a4bd33c40a`  
**Scope:** Staging-first architecture and source changes only after approval. No deployment, key provisioning, binding mutation, migration, or Production change is authorized by this document.

## 1. Executive decision

Move TenantDirectory's Durable Object ownership and its Ed25519 Task Admission signing secret into a dedicated, private Worker. Keep MCP/OIDC ingress and Orchestrator Runtime as separate callers. Expose only narrowly scoped named `WorkerEntrypoint` RPC interfaces through Cloudflare Service Bindings; do not expose a public TenantDirectory HTTP endpoint and do not give MCP ingress or Runtime the TenantDirectory signing private key.

Use two independent internal caller-assertion key pairs:
- MCP ingress signs short-lived assertions only after the OAuth provider-authenticated identity and `ctx.auth.userId` have been matched.
- Orchestrator Runtime signs a distinct short-lived assertion only after it has independently verified the Task Admission Grant, for the current-policy recheck operation.

TenantDirectory verifies the caller assertion and derives Principal/tenant/scope from its signed claims. It must not trust a caller-supplied `principalId`, forwarded headers, or an unverified RPC payload. Grant issuance consumes the MCP assertion JTI and appends the Grant audit event in one SQLite transaction. The Grant's own JTI remains independently consumed atomically by Ledger under PR #788.

**Important:** this is a design, not an implementation. The production Task-creation caller remains unidentified in the inspected source. This proposal does not add a public `create_task` MCP tool, create a Scheduler role, or decide Scheduler admission policy.

## 2. Evidence snapshot — exact source and live account

### 2.1 Source evidence at PR #792 head `5150374ab3a3541bf6a8f7d13fb612a4bd33c40a`

| File | Blob SHA | Observed responsibility |
|---|---|---|
| `cloud-engineering-connector/worker.js` | `b296785d159843e33031e7fc4ab118c0c224d93e` | MCP ingress; direct TenantDirectory adapter; OAuth API handler; no Task-creation caller found |
| `identity/tenant-directory.js` | `684004d772ec029c6f2c0692edce0b1cc0b20d36` | TenantDirectory DO, schema v2, membership/policy methods and Grant signing |
| `identity/tenant-directory-adapter.js` | `e60876ef27bab7818ad99024d6acc1fcbe42076b` | Direct DO stub adapter for membership, policy and Grant issuance |
| `wrangler.toml` | `4d95731dc139cc2ad5b952013c0af924adc13938` | Source declares TenantDirectory and Ledger exports/bindings in default/Staging config; Staging Runtime service binding |
| `orchestrator-runtime/worker.js` | `97e83006c8023e4adc9f2387e878435e1f41a7cc` | Runtime validates Grant, rechecks TenantDirectory, forwards Grant transiently to Ledger |
| `orchestrator-runtime/wrangler.toml` | `d43c961f2fd1da35d519f47fac15f7fb1bf93ba2` | Private Runtime target name and cross-script Ledger/TenantDirectory bindings |

The current source TenantDirectory DO receives `env.TENANT_DIRECTORY_ADMISSION_SIGNING_PRIVATE_KEYS` in its constructor environment. In the current single-Worker layout, MCP ingress and TenantDirectory share the same Worker script; Worker secrets are not isolated per Durable Object class.

The Runtime source config already defines the intended private Worker name `chat-gpt111-orchestrator-runtime-staging`, with `workers_dev = false` and `preview_urls = false`. It binds Ledger and TenantDirectory from `chat-gpt111-staging`. This is source configuration, not proof the Runtime Worker is deployed.

### 2.2 Cloudflare live read-only evidence — 2026-12-24

The Cloudflare Worker architecture read for `chat-gpt111-staging` found only the deployed `WriteControl` Durable Object binding and the rate-limit binding. The production `chat-gpt111` Worker diagram did not show a TenantDirectory or Ledger binding.

The account Durable Object namespace inventory returned exactly four namespaces:
- `master-brain-cloud-agent_AgentBudget`
- `master-brain-cloud-agent_AgentSession`
- `chat-gpt111-staging_WriteControl`
- `master-brain-cloud-agent-replay-staging_ReplayRegistry`

There is no `TenantDirectory` or `OrchestratorLedger` namespace in that inventory. The inventory reported `total_count = 4`. Therefore the repository's declared Staging TenantDirectory/Ledger exports are not currently reflected in the observed live account state.

A read-only lookup of `chat-gpt111-orchestrator-runtime-staging` returned “No Worker with that name was found in the account this sign-in can read.” Treat the private Runtime as NOT DEPLOYED / UNKNOWN in the live account, not as an operational service.

**Consequence:** do not attempt a Durable Object transfer from `chat-gpt111-staging`; there is no observed live TenantDirectory namespace to transfer. The approved future Staging target should create a new SQLite-backed TenantDirectory namespace only after separate deployment approval and a fresh pre-deploy namespace inventory. Do not deploy the current MCP Wrangler config unchanged: its declared TenantDirectory export could create the namespace in the ingress Worker and recreate the key-custody defect.

### 2.3 Cross-source conclusions

- Source implementation exists; live TenantDirectory namespace does not.
- Source Runtime config exists; deployed Runtime Worker was not found.
- Source declares a Staging Ledger namespace; live inventory did not show it.
- No production source call site was found that obtains a Grant and calls Runtime. The MCP tool set currently exposes repository inspection/read, standards/review, and Draft PR creation; no Task creation tool.
- Green source CI does not close these runtime integration gaps.

## 3. Target trust boundaries

### 3.1 Workers and ownership

1. **MCP ingress Worker** — OIDC authorization, user consent, OAuth session, MCP request authorization, GitHub operations. Holds OIDC client credentials and only the MCP→TenantDirectory caller-assertion private key. It never holds the TenantDirectory Grant signing key.
2. **TenantDirectory Worker** — owns the `TenantDirectory` Durable Object namespace and SQLite data. Holds `TENANT_DIRECTORY_ADMISSION_SIGNING_PRIVATE_KEYS` and active KID. No public route, workers.dev endpoint, preview URL, browser client, or generic fetch API. It exports only named RPC entrypoints.
3. **Orchestrator Runtime Worker** — private service, no workers.dev, preview URL, route or custom domain. Holds Runtime caller-assertion private key and Ledger assertion-signing key as distinct role-scoped keys. It does not hold TenantDirectory private signing material.
4. **Ledger Durable Object** — remains independently authoritative for Grant signature verification, Grant JTI consumption, Task/Receipt/Audit atomicity. It receives the original Grant transiently from Runtime and never stores raw Grant bytes.

### 3.2 Named RPC capability surfaces

The TenantDirectory Worker exports separate named entrypoints:

- `McpTenantDirectoryEntrypoint`: `getActiveMembership`, `authorizeProjectAction`, `issueTaskAdmissionGrant`.
- `RuntimeTenantDirectoryEntrypoint`: `recheckTaskAdmission` only.
- Provisioning operations (`upsertMembership`, `revokeMembership`, `upsertProjectPolicy`) are not exposed to MCP or Runtime. They remain unavailable until an independently authenticated administrative caller and its authorization contract are identified and approved.

MCP ingress binds only to `McpTenantDirectoryEntrypoint`. Runtime binds only to `RuntimeTenantDirectoryEntrypoint`. This uses Cloudflare named Service Binding entrypoints as role-specific RPC surfaces; the Durable Object namespace itself is not bound directly into MCP or Runtime.

Service Binding RPC avoids a public URL. A Service Binding is not, by itself, proof of end-user identity: the callee must validate the signed caller assertion and its audience/role/claims. Do not rely on forwarded HTTP headers or assume Cloudflare Access context propagates.

### 3.3 Caller assertion contract

Use Ed25519-signed, canonical, size-bounded internal assertions. Separate key pairs and KIDs for:
- `mcp-ingress → tenant-directory`
- `orchestrator-runtime → tenant-directory`

Minimum claims:
- version, issuer, audience, KID, JTI, issued-at, expiry;
- role and allowed operation;
- human Principal ID (only for MCP-originated human operations);
- tenant ID and, when applicable, project ID;
- exact Task ID, Task digest, idempotency digest and input hash for Grant issuance/recheck;
- the exact scopes/operation capability needed by the call.

Rules:
- Maximum lifetime 60 seconds; use TenantDirectory's own clock for acceptance and bounded skew.
- Verify signature, issuer, audience, KID, role, operation, expiry, claim shape, and exact resource binding before invoking the DO.
- Never accept a Principal ID from an unsigned RPC argument. The MCP assertion is created only after the existing OIDC verifier and `ctx.auth.userId === derivedPrincipal.id` check succeed.
- Runtime assertion is created only after Runtime independently verifies the original TenantDirectory Grant and derives claims from those verified claims.
- For `issueTaskAdmissionGrant`, consume the assertion JTI in the same `transactionSync()` transaction as the final Membership/Policy recheck and append-only issuance Audit event. A duplicate JTI must fail closed with no Grant returned and no partial writes.
- Read-only membership/policy calls may use short-lived assertions; no mutating/admin RPC is exposed through those entrypoints.
- No OIDC ID token, OAuth access token, browser cookie, Grant private key, or raw Grant is written to logs or audit metadata.

### 3.4 Key custody and rotation

TenantDirectory Worker alone holds the Grant signing private key. MCP ingress and Runtime receive only their own caller-assertion private keys. TenantDirectory receives only the corresponding public verification keys for callers.

Rotation protocol:
1. Add the new public KID to TenantDirectory while retaining the old public KID.
2. Provision the new private key only to the relevant caller Worker.
3. Switch that caller's active KID.
4. Verify new assertions at exact Staging versions and confirm old-key overlap behavior.
5. Remove the old public KID only after the maximum assertion lifetime, in-flight request window and audit evidence show no remaining use.

Grant signing key rotation remains independent from caller-assertion key rotation. Ledger and Runtime continue to use their separate Grant-verification public-key sets. Missing, malformed, unknown-KID, or stale key configuration fails closed.

## 4. End-to-end flow

1. User authenticates through the existing OIDC authorization-code flow. MCP ingress accepts identity only from the provider-authenticated context and checks it against `ctx.auth.userId`.
2. MCP ingress resolves tenant context and project authorization through its named TenantDirectory RPC entrypoint using a short-lived signed internal assertion.
3. A separately identified, authorized Task-creation caller must construct the canonical Task and idempotency/input digests. No such production caller is present in the inspected MCP source today.
4. MCP ingress (or the explicitly approved caller adapter, once its identity is established) signs a narrowly scoped `issueTaskAdmissionGrant` assertion. TenantDirectory verifies it, derives Principal and tenant from signed claims, checks current Membership and `task.create` policy, signs the Grant, then atomically consumes the caller assertion JTI and appends the Grant digest/JTI audit event.
5. The original Grant is returned only to the authorized in-memory caller and forwarded transiently to the private Runtime Service Binding. No public task route is introduced by this design.
6. Runtime independently verifies the Grant using `TASK_ADMISSION_PUBLIC_KEYS`, recomputes Task/idempotency/input bindings, and signs a Runtime→TenantDirectory recheck assertion.
7. Runtime calls `recheckTaskAdmission` through the Runtime-only named entrypoint. TenantDirectory rechecks current Membership and Policy epoch/version using its own authoritative state.
8. Runtime creates its existing Orchestrator assertion and forwards the original Grant only in the private `createTask` Ledger argument.
9. Ledger independently verifies the Grant using `ORCHESTRATOR_LEDGER_ADMISSION_VERIFY_PUBLIC_KEYS` and atomically consumes Grant JTI with Task, immutable Admission receipt, initial Audit event and Orchestrator assertion JTI under the PR #788 contract.
10. The caller receives a result only after Runtime reports the Ledger outcome. A timeout or lost RPC response is UNKNOWN, never inferred success or failure; existing Ledger reconciliation/idempotency rules govern recovery.

The TenantDirectory policy recheck and Ledger commit remain cross-DO operations. This design does not claim a cross-DO atomic transaction or eliminate the revocation race. The short Grant lifetime and final recheck bound but do not remove that race.

## 5. Runtime delivery gap — no invented caller

The Runtime Worker config exists in source, but its deployed Worker target was not found in the 2026-12-24 account snapshot. The MCP Worker does contain an `ORCHESTRATOR_RUNTIME` call site for the narrowly scoped `applyMembershipRevocationFence` operation; it does not call Runtime for `createHumanTask` or `createScheduledTask`, and no MCP Task-creation tool/caller was found. Therefore implementation must be split:

- First establish the authorized Task creator and exact source provenance (which component owns the request, how it authenticates, what role it holds, and whether it is allowed to create human-tenant Tasks).
- Separately wire the already-defined Runtime Service Binding and deploy the private Runtime only after its Ledger and TenantDirectory dependencies exist and are verified.
- Do not silently add Scheduler admission requirements or bypass the unresolved Scheduler policy.
- If no authorized caller can be established from existing source, stop at the adapter contract and request an explicit policy/design decision; do not invent a public route.

## 6. Namespace and deployment sequence — Staging only, separately approved

Because the live account inventory contains no TenantDirectory or Ledger namespace, this is a new Staging provisioning sequence, not a transfer:

**Preflight**
- Re-read the complete Cloudflare namespace inventory and Worker diagrams.
- Confirm exact source/target script names, account, environment, compatibility date, namespace absence, and no conflicting class/export.
- Confirm the new TenantDirectory Worker has no public route, workers.dev, preview URL or custom domain.
- Confirm source code and Wrangler exports agree. Abort on any unexpected namespace or deployed binding.

**Deployment order (not authorized by this design)**
1. Deploy the dedicated TenantDirectory Worker without a signing secret. Create the SQLite-backed TenantDirectory namespace in the target Worker; all signing operations remain fail-closed. Verify namespace ownership and schema only.
2. Deploy the Staging MCP ingress candidate with direct TenantDirectory DO binding/export removed and named Service Binding added. Preserve the existing OAuth/MCP behavior. Its Ledger export may be created only after preflight confirms absence and this deployment is separately approved.
3. Deploy the private Runtime Worker after its Ledger namespace exists; configure Ledger binding to the MCP Worker and TenantDirectory RPC binding to `RuntimeTenantDirectoryEntrypoint`. Keep `workers_dev=false`, `preview_urls=false`, no routes/domains.
4. Deploy the MCP ingress candidate with the Runtime Service Binding only after the private Runtime Worker is observed deployed and its private entrypoint is verified.
5. Provision caller-assertion and Grant signing keys only under separate explicit approval; no secrets are included in Git or Wrangler vars.
6. Run authenticated Staging E2E, fault-injection, replay, concurrency, key-rotation and reconciliation tests.
7. Do not promote to Production without a separate production-specific design, approval and evidence gate.

No Durable Object transfer is proposed because no live TenantDirectory namespace was found. If a future fresh inventory discovers one, stop and redesign using Cloudflare's documented four-deploy `expecting-transfer` / `transferred` protocol; do not improvise or create a parallel namespace.

## 7. Atomic implementation plan after approval

1. Add assertion canonicalization, Ed25519 verification, issuer/audience/role/scope binding and tests. Capture RED before implementation.
2. Add TenantDirectory named entrypoints and dedicated Worker entrypoint/config. No public fetch route.
3. Add TenantDirectory schema v3 replay-consumption table with unique `(issuer, jti)`, inserted in the same transaction as Grant issuance Audit. Define bounded expired-row cleanup using TenantDirectory time; never delete audit history.
4. Replace direct MCP→DO adapter with a typed RPC adapter that signs a fresh assertion per call and validates returned object shapes.
5. Replace Runtime→DO direct recheck with Runtime-only RPC, signed by its separate caller key.
6. Add tests for malformed/forged/wrong-role/wrong-audience/expired assertions; duplicate/replayed JTI; claim substitution; tenant/project cross-scope; key rotation; missing keys; RPC failure/cancellation; no token/key logging; schema migration rollback and reopen durability.
7. Add integration test using real TenantDirectory and real Ledger Durable Objects in an isolated test environment; the previous Ledger-stub test remains useful but is not sufficient for end-to-end acceptance.
8. Add exact-source pin and cross-repository conformance evidence. Re-run all CI, npm audit, syntax checks, Wrangler dry-runs and Full History Secret Scan on the final exact PR head.
9. Keep Staging smoke skipped until a separate deployment/key approval. No skipped test counts as passed.

## 8. Acceptance criteria

- TenantDirectory Grant signing private key is present only in the dedicated TenantDirectory Worker environment.
- MCP ingress cannot bind directly to TenantDirectory DO or read its signing secret.
- Runtime cannot call provisioning methods or read signing secret; its named entrypoint allows only policy recheck.
- TenantDirectory derives Principal and tenant exclusively from a valid, role-bound signed assertion; raw caller-supplied identity is rejected.
- Caller assertion replay cannot mint duplicate Grant side effects; JTI consumption and issuance Audit are atomic.
- Runtime verifies Grant independently and rechecks current policy before Ledger submission.
- Ledger independently verifies original Grant and preserves atomic Task/Receipt/Audit/JTI semantics.
- No public Task creation endpoint or Scheduler policy change is introduced without a separate approved design.
- Staging Worker diagrams, bindings, namespace inventory and deployed-version source provenance match the exact candidate code.
- All failures remain fail-closed; unknown outcomes remain UNKNOWN; no Main/Production writes or deployment.

## 9. Risks and explicit unknowns

- The exact production Task-creation caller is unknown and absent from the inspected MCP Worker source.
- The private Runtime Worker is configured in source but absent from the observed Cloudflare account.
- The live account has no TenantDirectory or Ledger Durable Object namespace at the audit snapshot; no assumption about pre-existing TenantDirectory data is permitted beyond that observed inventory.
- Internal caller assertion key custody and rotation need an operator-approved provisioning process.
- Cross-DO revocation race remains bounded, not eliminated.
- Service Binding invocation cancellation may propagate when the calling Worker execution ends; define timeout/retry behavior and treat ambiguous outcomes as UNKNOWN.
- The current TenantDirectory class is exported from the shared `index.js`; the dedicated Worker must import the class without accidentally exporting the same namespace from the MCP Worker.
- Cloudflare DO lifecycle changes are deployment-time operations; lifecycle-change rollbacks have constraints. No such operation may be run without exact preflight and separate deployment approval.

## 10. Safety boundary

This design PR must remain Draft/Open/Unmerged. It must not:
- modify Main/default branch, Production, live Worker code or Cloudflare resources;
- deploy Workers, create/delete/transfer Durable Object namespaces, or change bindings;
- provision or rotate secrets/keys;
- change API contracts, schema, policy, Scheduler admission requirements, or public routes;
- merge PR #792 or PR #788.

## 11. Primary references

- Cloudflare Durable Object class exports and cross-Worker transfer sequence: https://developers.cloudflare.com/durable-objects/reference/durable-objects-migrations/
- Cloudflare Service Binding RPC and named WorkerEntrypoints: https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/rpc/
- Cloudflare Service Bindings overview: https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/
- Cloudflare Worker secrets: https://developers.cloudflare.com/workers/configuration/secrets/


## 12. Source delta audit — 2026-12-26 (PR #796 exact head)

This appendix supersedes stale source-call-site wording above where it conflicts with the later exact-head inspection. It does not change the design approval gate.

**Inspected source:** Chat-gpt PR #796 HEAD `4da5918ddbc3f5c51346e133b57ffd49753833a2` (OPEN / DRAFT / UNMERGED).

| Source | Exact observation at this HEAD | Integration consequence |
|---|---|---|
| `cloud-engineering-connector/worker.js` lines 403–430 | `ORCHESTRATOR_RUNTIME` is used by `callTenantControlRuntime` for `applyMembershipRevocationFence`. | A Runtime service-binding call site exists, but it is for revocation fencing, not Task Admission delivery. |
| `cloud-engineering-connector/worker.js` lines 464–503 and 591 onward | MCP ingress still obtains the direct `TENANT_DIRECTORY` Durable Object binding and uses it for provisioning/reconciliation and Registry evidence paths. | The direct MCP→TenantDirectory trust boundary remains; this is not yet isolated by a dedicated Worker. |
| `cloud-engineering-connector/wrangler.toml` default and Staging sections | `TENANT_DIRECTORY` remains a Durable Object binding/export in the ingress Worker; Staging also declares `ORCHESTRATOR_RUNTIME` as a Service Binding to `chat-gpt111-orchestrator-runtime-staging`. | Source config still co-locates the TenantDirectory class with ingress while separately declaring a Runtime binding. Do not deploy this topology as the isolation design. |
| `cloud-engineering-connector/orchestrator-runtime/worker.js` lines 15–22, 250–310 | Runtime accepts `createHumanTask` and `createScheduledTask` operations and independently verifies admission material before forwarding it to Ledger. | Runtime task operations exist in source, but the inspected MCP ingress has no corresponding invocation path. The authorized upstream Task creator remains unidentified. |
| `cloud-engineering-connector/identity/tenant-directory.js` lines 6556–6733 | `issueTaskAdmissionGrant` accepts `principalId` and tenant/task fields from its input, checks the human Principal shape, signs with `this.env.TENANT_DIRECTORY_ADMISSION_SIGNING_PRIVATE_KEYS`, then performs final Membership/Policy rechecks and appends the Grant audit event in a transaction. No internal caller-assertion parameter or caller-JTI consumption is present in this method. | Dedicated Worker isolation alone is insufficient. The approved design must add signed caller identity/scope binding and one-time caller-JTI consumption atomically with Grant issuance Audit before exposing the method over RPC. |
| `cloud-engineering-connector/orchestrator-runtime/worker.js` | Runtime verifies the supplied Grant/proofs and submits to Ledger; the inspected file has no TenantDirectory Service Binding/recheck call. | The proposed Runtime→TenantDirectory recheck is a future design change, not existing behavior. Keep the final recheck requirement explicit and unproven until implemented and tested. |

### Corrected integration classification

- `ORCHESTRATOR_RUNTIME` call site: **EXISTS**, limited to membership-revocation fencing.
- MCP→Runtime Task Admission call site: **NOT FOUND** in the inspected ingress source.
- Runtime createHumanTask/createScheduledTask handlers: **SOURCE PRESENT**; authorized upstream caller and live reachability: **UNKNOWN**.
- MCP→TenantDirectory direct binding: **PRESENT IN SOURCE**.
- TenantDirectory Grant signing secret in the shared ingress Worker environment: **PRESENT IN SOURCE**.
- Caller assertion + caller-JTI atomic consumption for human Grant issuance: **NOT IMPLEMENTED IN THE INSPECTED METHOD**.
- Runtime→TenantDirectory final policy recheck: **PROPOSED, NOT PRESENT IN THE INSPECTED RUNTIME SOURCE**.
- Live Worker/namespace deployment: retain the prior 2026-12-24 read-only snapshot as historical evidence only; refresh it before any deployment decision.

These findings refine the implementation sequence: first identify and authorize the real Task creator; then implement and test the signed caller assertion contract and atomic JTI/audit boundary; then split Worker/key custody and named RPC; then wire Runtime recheck and end-to-end Task delivery. No route, Scheduler policy, key, binding, namespace, migration, or deployed Worker is changed by this appendix.

**Current classification:** `TENANTDIRECTORY_KEY_CUSTODY_RISK_CONFIRMED_IN_SOURCE / NO_LIVE_TENANTDIRECTORY_NAMESPACE_IN_ACCOUNT_SNAPSHOT / NO_LIVE_LEDGER_NAMESPACE_IN_ACCOUNT_SNAPSHOT / PRIVATE_RUNTIME_WORKER_NOT_FOUND / RUNTIME_TASK_HANDLERS_PRESENT_BUT_UPSTREAM_CALLER_NOT_FOUND / NO_MCP_TASK_DELIVERY_CALLSITE / DEDICATED_WORKER_AND_NAMED_RPC_DESIGN_PROPOSED / USER_APPROVAL_REQUIRED_BEFORE_CODE_OR_DEPLOY / NO_MAIN_OR_PRODUCTION_CHANGE`.


## 13. Scheduler Registry admission source delta — 2026-12-26 (PR #796 exact head)

This section supersedes only the Scheduler/Registry call-site classification in §12. It does **not** close the separate human/OIDC TenantDirectory isolation and delivery approval gate.

**Inspected exact candidate:** Chat-gpt PR #796 HEAD \`af756ec7b3e93d567f7ea30b31b40c64b9468b30\` (OPEN / DRAFT / UNMERGED).

### 13.1 Verified scheduled Task path

| Boundary | Exact source observation | Result |
|---|---|---|
| Scheduler → Runtime | \`platform-admission-scheduler/worker.js\` calls \`prepareRegistryClaimForAdmission\` through the private \`ORCHESTRATOR_RUNTIME\` Service Binding, using a role-scoped caller assertion. The same worker later calls Runtime \`createScheduledTask\`. | Present in source. |
| Runtime → Ledger | \`orchestrator-runtime/worker.js\` verifies the Scheduler caller assertion, creates Runtime/Orchestrator assertions, validates the Admission Grant and signed Scheduler/Directory proofs, then forwards the admission to the canonical Ledger binding. | Present in source. |
| Ledger → TenantDirectory | \`orchestrator-ledger.js\` verifies the Runtime and Orchestrator assertions, uses the TenantDirectory registry adapter to discover the unique active operation, and claims the exact Outbox item. | Present in source. |
| Registry claim → Directory Signer | Scheduler validates the claim scope, generation, claim JTI, event ID and lease; calls Directory Signer preparation/reservation/authorization routes; then binds the resulting \`registryLinkageDigest\` into the signed admission proof and Grant. | Present in source. |
| Grant → Ledger receipt/Audit | Runtime reconstructs the expected Grant claims including optional \`registryLinkageDigest\`; Ledger independently verifies the Grant and binds the digest into the immutable Admission Receipt/Audit details. | Present in source. |

### 13.2 No-Registry semantics

The Scheduler does not treat an omitted digest as sufficient evidence that Registry is unnecessary. The no-op branch accepts only the exact Ledger response:
- \`registryRequired === false\`
- \`claimed === false\`
- \`reason === "REGISTRY_OPERATION_NOT_REQUIRED"\`

A missing/ambiguous/invalid Directory discovery, failed claim, mismatched claim scope, expired lease, invalid reservation, or digest mismatch is rejected or routed to reconciliation. The Scheduler's tests also cover the explicit signed admission mode for Tasks that do not require Registry linkage.

### 13.3 Exact test evidence

At PR #796 HEAD \`af756ec7b3e93d567f7ea30b31b40c64b9468b30\`:

- \`cloud-engineering-connector/test/platform-admission-scheduler.test.js\`
  - \`Registry claim, Directory reservation, authorization, Grant and Ledger admission share one linkage digest\`
  - \`Scheduler signs its admission mode for Tasks that do not require Registry linkage\`
  - \`reuses the exact Registry-bound Directory proof when Signer commits a Grant but its response is lost\`
- \`cloud-engineering-connector/cloudflare-test/orchestrator-runtime-scheduler-registry.test.js\`
  - verifies signed Scheduler/Directory proofs before forwarding scheduled admission;
  - confirms Scheduler authority cannot invoke the human-only Task operation;
  - confirms an authenticated human caller fails closed before Ledger binding resolution.
- \`cloud-engineering-connector/cloudflare-test/tenant-directory-registry-operation.test.js\`
  - covers unique active-operation discovery, exact claim/replay, claim-generation fencing, JTI replay rejection, tenant/digest/operation/outbox substitution, concurrency, and rollback of Runtime proof JTIs on failed claim-intent insertion.
- \`cloud-engineering-connector/test/platform-admission-directory-signer-registry.test.js\`
  - covers authoritative linkage preparation, reservation, receipt verification, claim-generation binding, digest substitution and failure of the final durable reservation step.

Exact-head workflow evidence:
- Connector CI \`51972776903\`: SUCCESS.
- Gitleaks Allowlist Integrity \`51972776896\`: SUCCESS.
- Full History Secret Scan \`51972776955\`: SUCCESS, including merge-resolution and fetched-ref/reachable-commit scans.
- Post-deploy Staging smoke: SKIPPED, not passed.

### 13.4 Corrected integration classification

- Scheduler → Runtime scheduled Task Admission call site: **PRESENT IN SOURCE**.
- Runtime → Ledger scheduled Task delivery: **PRESENT IN SOURCE**.
- Ledger → TenantDirectory Registry discovery/claim adapter: **PRESENT IN SOURCE**.
- Registry linkage digest through Directory authorization, signed Grant, Ledger validation and Admission Audit: **PRESENT IN SOURCE AND COVERED BY SOURCE TESTS**.
- Explicit no-Registry proof semantics: **PRESENT IN SOURCE AND TESTED**.
- MCP ingress → Runtime human Task Admission call site: **NOT FOUND** in the inspected MCP ingress source.
- Runtime \`createHumanTask\`: **INTENTIONALLY FAIL-CLOSED (503)** until the separately approved TenantDirectory named-RPC and caller-identity boundary exists.
- Dedicated TenantDirectory Worker/key custody isolation and Runtime final policy-recheck RPC: **DESIGN ONLY / NOT IMPLEMENTED**.
- Live Staging Worker deployment, bindings, namespace ownership and real provider E2E: **NOT PROVEN BY THESE CI RUNS**. The 2026-12-24 Cloudflare inventory remains historical evidence and must be refreshed before any deployment decision.

**Updated conclusion:** the scheduled Scheduler/Registry/Admission chain is integrated at source level and has exact-head CI/security evidence. Do not duplicate or redesign that path on the basis of the earlier missing-call-site observation. The remaining architectural approval gate is specifically the human/OIDC Task creator, TenantDirectory key custody and named-RPC isolation, Runtime policy recheck, and live Staging qualification. No public Task route, Scheduler policy change, secret, key, binding, namespace, migration, Worker or deployed resource is changed by this documentation update.


### 13.5 Existing MCP Task intake is service-principal-only, not human OIDC admission

A further read of PR #796's exact Worker source narrows the caller inventory:

- \`cloud-engineering-connector/worker.js\` blob \`d7191aac24b184c79e94049850417dbe2f931643\` contains \`submitTask(args, env, principal)\`.
- The function accepts only the authenticated principal \`service:shared-mcp-bearer\` with \`type === "service"\` and \`authenticated === true\`. It resolves tenant membership and authorizes \`task.create\` through the direct TenantDirectory adapter, constructs the canonical Task/intent, signs the private Scheduler intake envelope, and sends it to the Scheduler Service Binding.
- Its response explicitly reports \`status: "intent_accepted"\` and \`task_created: false\`; it does not claim that a Task was already committed.
- \`cloud-engineering-connector/test/worker-oidc-integration.test.js\` blob \`1a36425fcea3ceb03a3691b2544ef42451ccabba\` includes the regression \`OIDC human cannot use the service-only Task intake tool\`, which asserts that an OIDC user is rejected by this service-only boundary.

Therefore:
- An authenticated **shared-bearer service-principal intake caller exists** and feeds the already-integrated Scheduler → Runtime → Ledger scheduled admission path.
- An authenticated **human OIDC caller for Task creation does not exist through this tool**; the service-only guard intentionally rejects it.
- Runtime \`createHumanTask\` remains explicitly fail-closed with HTTP 503 pending the separately approved human TenantDirectory caller/RPC contract.
- The MCP ingress still has a direct TenantDirectory binding for tenant membership and project authorization. The Worker/key-custody isolation design remains relevant and is not closed by the Scheduler integration.

This supersedes any broad reading of “no MCP Task-creation tool/caller” in §2/§12: the precise boundary is **service-principal Task intent intake present; human OIDC Task creation absent**.
