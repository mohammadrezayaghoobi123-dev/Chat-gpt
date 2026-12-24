# Admission Plane and Registry-to-Runtime Integration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Integrate the Scheduler/Registry and human OIDC Task Admission paths behind one private Orchestrator Runtime boundary while preserving separate, fail-closed admission proofs.

**Architecture:** Start from the approved OIDC/Runtime source line (PR #794 → PR #793 → PR #792), then port the Registry/Scheduler pipeline from PR #779 as a separate admission mode. The Runtime verifies the upstream caller and signs the internal Ledger assertion; Ledger independently verifies the exact mode-specific Grant and atomically persists Task, Receipt, Audit and one-time JTI consumption. Scheduler never binds directly to Ledger.

**Tech Stack:** Cloudflare Workers, Durable Objects with SQLite, JavaScript ES modules, Node.js >=22.12.0, Vitest 5.1.2, Wrangler 4.169.1.

**Spec:** `cloud-engineering-connector/docs/specs/2026-12-24-admission-plane-registry-runtime-integration-design.md` (Chat-gpt PR #794); upstream TenantDirectory isolation proposal: `cloud-engineering-connector/docs/specs/2026-12-24-tenant-directory-isolation-and-task-admission-delivery-design.md` (PR #793).

## Global Constraints

- Work only on a new feature branch stacked on PR #794; keep every PR Draft/Open/Unmerged.
- Do not write to Main/default or Production; do not merge, deploy, force-push or rewrite history.
- Do not provision, rotate, read or write secrets/keys; do not mutate Cloudflare bindings, Durable Object namespaces or live resources.
- Do not create a public MCP `create_task` tool or expose a public Task-creation endpoint.
- Do not add a Scheduler policy bypass or silently authorize new Task origins.
- Keep human OIDC and scheduler/Registry admission as separate, explicit, signed modes with strict issuer/proof validation.
- Ledger mutations must be reachable only through the private Orchestrator Runtime.
- Preserve atomic Task + Admission Receipt + Audit + one-time Grant JTI consumption inside the Ledger SQLite transaction.
- Preserve TenantDirectory Outbox claim + immutable claim-event atomicity.
- Expired Registry leases must remain fail-closed and require authoritative reconciliation; no automatic lease takeover.
- Preserve UNKNOWN after any remote timeout until authoritative evidence resolves whether the prior step committed.
- Do not implement TenantDirectory Worker isolation, named RPC migration, namespace transfer or key-custody changes in this plan; PR #793 remains a separate approval/deployment gate.
- No live Staging or Production requests are part of source implementation or CI.

## Review Focus

- A caller presents a valid Grant for the wrong mode; Runtime/Ledger must reject it without mutation.
- A scheduler caller attempts a human-only operation or an MCP caller attempts a scheduler-only Registry operation; reject before Ledger access.
- An expired or stale Registry claim is retried; preserve exact request/assertion identity and return reconciliation-required rather than minting a new generation.
- A timeout occurs after TenantDirectory commits a claim but before Ledger receives the response; retain durable intent and reconcile exact evidence.
- A tenant/project/task/environment or Registry linkage digest is substituted between Scheduler, Runtime, Signer and Ledger; reject before commit.
- A Runtime assertion is replayed with a different operation, request digest or upstream actor/JTI; reject before Ledger mutation.

---

### Task 1: Build a combined Registry + OIDC source candidate

**Files:**
- Create: `cloud-engineering-connector/platform-admission-common.js`
- Create: `cloud-engineering-connector/platform-admission-scheduler/worker.js`
- Create: `cloud-engineering-connector/platform-admission-scheduler/wrangler.toml`
- Create: `cloud-engineering-connector/platform-admission-scheduler/wrangler.test.toml`
- Create: `cloud-engineering-connector/platform-admission-signer/worker.js`
- Create: `cloud-engineering-connector/platform-admission-signer/wrangler.toml`
- Create: `cloud-engineering-connector/platform-admission-directory-signer/worker.js`
- Create: `cloud-engineering-connector/platform-admission-directory-signer/wrangler.toml`
- Modify: `cloud-engineering-connector/orchestrator-ledger.js`
- Modify: `cloud-engineering-connector/identity/tenant-directory.js`
- Test: existing Registry/Admission tests under `cloud-engineering-connector/cloudflare-test/`

**Interfaces:**
- Consumes: PR #779 exact source head `08783e68db0946ff2cb1fb032c98b2f42b40de0e`; PR #792 exact source head `5150374ab3a3541bf6a8f7d13fb612a4bd33c40a`.
- Produces: a single candidate tree containing both Registry claim/reservation logic and OIDC human Grant issuance without replacing the newer Registry Ledger or TenantDirectory files wholesale.

- [ ] **Step 1: Add a source-conformance test**
  
  Add a test that loads the candidate Scheduler and both Signer entrypoints and asserts their exact named operations, imports and environment contracts are present; assert the Registry Ledger method and TenantDirectory claim method are callable through the candidate tree.

- [ ] **Step 2: Verify the test fails on the unintegrated candidate**
  
  Run: `npx vitest run --config vitest.config.js cloudflare-test/registry-admission-runtime-conformance.test.js`
  
  Expected: FAIL because the Scheduler/Signer source and Registry Ledger operations are absent from the PR #792-based candidate.

- [ ] **Step 3: Port the Registry pipeline without replacing advanced files**
  
  Copy the three Platform Admission worker/config pairs and common module from PR #779. Port only the Registry claim schema/method/helper/test dependencies into the PR #792 Ledger and TenantDirectory files. Preserve PR #792's OIDC issuer method and Runtime files. Do not copy entire older Ledger or TenantDirectory files over the newer candidate.

- [ ] **Step 4: Verify the focused pass**
  
  Run: `npx vitest run --config vitest.config.js cloudflare-test/registry-admission-runtime-conformance.test.js cloudflare-test/tenant-directory-registry-operation.test.js cloudflare-test/tenant-directory-registry-admission-reservation.test.js`
  
  Expected: all focused tests pass with no missing imports, schema errors or unhandled exceptions.

- [ ] **Step 5: Run the existing admission and Registry integration tests**
  
  Run: `npx vitest run --config vitest.config.js cloudflare-test/orchestrator-ledger-admission.test.js cloudflare-test/tenant-directory.test.js cloudflare-test/tenant-directory-registry-operation.test.js cloudflare-test/tenant-directory-registry-admission-reservation.test.js`
  
  Expected: all selected tests pass; existing Registry replay and lease-reconciliation semantics remain unchanged.

- [ ] **Step 6: Commit the independently passing source-import deliverable**
  
  Commit message: `feat: combine registry and oidc admission source contracts`.

### Task 2: Add mode-specific Runtime capabilities and the single Ledger authority boundary

**Files:**
- Modify: `cloud-engineering-connector/orchestrator-runtime/caller-identity.js`
- Modify: `cloud-engineering-connector/orchestrator-runtime/worker.js`
- Modify: `cloud-engineering-connector/orchestrator-runtime/wrangler.toml`
- Modify: `cloud-engineering-connector/orchestrator-worker-identity.js`
- Test: `cloud-engineering-connector/cloudflare-test/orchestrator-runtime-worker.test.js`
- Create: `cloud-engineering-connector/cloudflare-test/orchestrator-runtime-scheduler-registry.test.js`

**Interfaces:**
- Consumes: `createRuntimeCallerAssertion(keySet, activeKid, expected)`, `verifyRuntimeCallerAssertion(keySet, token, expected)`, `runtimeRequestDigest(body)`.
- Produces: private Runtime operations `prepareRegistryClaimForAdmission`, `createScheduledTask` and `createHumanTask`, each bound to exactly one caller role and one strict input contract.

- [ ] **Step 1: Add failing Runtime authorization and forwarding tests**
  
  Assert that:
  - Scheduler role may invoke only `prepareRegistryClaimForAdmission` and `createScheduledTask`.
  - MCP ingress role may invoke only `createHumanTask`.
  - A Scheduler assertion cannot invoke `createHumanTask`; an MCP assertion cannot invoke Registry operations.
  - Runtime rejects mixed-mode claims, missing caller assertions, caller-minted `workerAssertion`/`now`, wrong request digest and scope substitution before the Ledger stub is called.
  - The Runtime-signed Ledger assertion preserves verified upstream actor, role, JTI, operation and exact tenant/project/task scope.

- [ ] **Step 2: Verify the focused tests fail for the expected reason**
  
  Run: `npx vitest run --config vitest.config.js cloudflare-test/orchestrator-runtime-scheduler-registry.test.js`
  
  Expected: FAIL because the Runtime allowlist and caller-role map do not yet expose the two new mode-specific operations.

- [ ] **Step 3: Implement the minimum Runtime operations**
  
  Add strict role-to-operation mappings. Verify the signed caller assertion over the canonical request body. For Scheduler operations, pass the exact Platform Admission Grant, Scheduler Assertion and Directory Receipt to Ledger; do not mint or rewrite the Scheduler's identity. For human operations, retain the existing TenantDirectory Grant verification and current-policy recheck. Generate a Runtime-signed internal assertion carrying the verified upstream actor/JTI/scope. Keep the Runtime route private and use only the existing Ledger Service/DO binding.

- [ ] **Step 4: Verify focused Runtime tests pass**
  
  Run: `npx vitest run --config vitest.config.js cloudflare-test/orchestrator-runtime-scheduler-registry.test.js cloudflare-test/orchestrator-runtime-worker.test.js`
  
  Expected: all Runtime role, mode separation, assertion forwarding and fail-closed tests pass.

- [ ] **Step 5: Run Runtime and worker identity regression tests**
  
  Run: `npx vitest run --config vitest.config.js cloudflare-test/orchestrator-runtime-worker.test.js cloudflare-test/orchestrator-worker-identity-scope.test.js`
  
  Expected: all existing Runtime and worker-identity tests pass.

- [ ] **Step 6: Commit the Runtime authority-boundary deliverable**
  
  Commit message: `feat: route admission capabilities through orchestrator runtime`.

### Task 3: Separate Ledger verification modes while preserving one atomic persistence primitive

**Files:**
- Modify: `cloud-engineering-connector/orchestrator-ledger.js`
- Modify: `cloud-engineering-connector/orchestrator-admission.js`
- Modify: `cloud-engineering-connector/identity/tenant-directory.js`
- Test: `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-admission.test.js`
- Test: `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-admission-receipt.test.js`
- Create: `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-admission-mode-separation.test.js`

**Interfaces:**
- Consumes: Runtime-signed assertion; mode-specific signed Grant; exact Task/idempotency/input digests; Scheduler Assertion and Directory Receipt for `scheduler_registry`; OIDC human Principal and Membership/Policy claims for `human_oidc`.
- Produces: Ledger methods `createScheduledTask(input)` and `createHumanTask(input)`; both use the same internal transaction that writes Task, immutable Admission Receipt, Audit, Outbox and one-time Grant JTI consumption.

- [ ] **Step 1: Add failing mode-separation tests**
  
  Assert:
  - A `scheduler_registry` Grant cannot be submitted to `createHumanTask`.
  - A `human_oidc` Grant cannot be submitted to `createScheduledTask`.
  - Unknown/missing mode, mixed claims, issuer mismatch, Registry digest mismatch, reused JTI and altered Task/idempotency/input digest fail closed.
  - Exact committed retries return the original Task/Receipt/Outbox evidence and do not consume a second JTI.
  - No Task, Receipt, Audit or JTI state changes on invalid proof.

- [ ] **Step 2: Verify the focused tests fail for the expected reason**
  
  Run: `npx vitest run --config vitest.config.js cloudflare-test/orchestrator-ledger-admission-mode-separation.test.js`
  
  Expected: FAIL because the Ledger exposes one ambiguous `createTask` admission contract and does not yet enforce explicit mode-specific methods.

- [ ] **Step 3: Implement strict mode-specific verification**
  
  Add signed `admissionMode` claim values `human_oidc` and `scheduler_registry`; require exact issuer, claim set and proof set per mode. Verify the Runtime assertion at the Ledger boundary and independently verify the upstream admission Grant. Keep the existing Platform Admission proof chain intact. Share the existing SQLite transaction body rather than creating a second Task persistence implementation. Include the admission mode in immutable Audit metadata; do not persist raw Grants or private keys.

- [ ] **Step 4: Verify focused Ledger tests pass**
  
  Run: `npx vitest run --config vitest.config.js cloudflare-test/orchestrator-ledger-admission-mode-separation.test.js cloudflare-test/orchestrator-ledger-admission.test.js cloudflare-test/orchestrator-ledger-admission-receipt.test.js`
  
  Expected: all mode, replay, atomicity and receipt tests pass.

- [ ] **Step 5: Run Registry claim and Ledger transaction regression tests**
  
  Run: `npx vitest run --config vitest.config.js cloudflare-test/orchestrator-ledger-registry-claim-runtime.test.js cloudflare-test/orchestrator-ledger-admission.test.js cloudflare-test/orchestrator-ledger-admission-receipt.test.js cloudflare-test/orchestrator-ledger-outbox-atomic-receipt.test.js`
  
  Expected: all Registry and Task/Receipt/Audit/JTI atomicity tests pass.

- [ ] **Step 6: Commit the Ledger admission-mode deliverable**
  
  Commit message: `feat: separate ledger human and scheduler admission modes`.

### Task 4: Route Scheduler through Runtime and prove the end-to-end source contract

**Files:**
- Modify: `cloud-engineering-connector/platform-admission-scheduler/worker.js`
- Modify: `cloud-engineering-connector/platform-admission-scheduler/wrangler.toml`
- Modify: `cloud-engineering-connector/platform-admission-scheduler/wrangler.test.toml`
- Modify: `cloud-engineering-connector/orchestrator-runtime/wrangler.toml`
- Test: `cloud-engineering-connector/cloudflare-test/orchestrator-runtime-scheduler-registry.test.js`
- Test: `cloud-engineering-connector/cloudflare-test/platform-admission-scheduler.test.js`

**Interfaces:**
- Consumes: Runtime private endpoint `POST /internal/v1/ledger`, protocol header `x-orchestrator-protocol: 1`, signed `x-orchestrator-caller-assertion`, operations `prepareRegistryClaimForAdmission` and `createScheduledTask`.
- Produces: Scheduler-to-Runtime private Service Binding; no Scheduler-to-Ledger DO binding or Ledger worker signing key.

- [ ] **Step 1: Add failing Scheduler routing tests**
  
  Assert that both Registry preparation and final Task admission call Runtime with the exact canonical body and Scheduler-role assertion; the Scheduler has no `ORCHESTRATOR_LEDGER` binding path; malformed Runtime responses, 401/403/503 and lost responses do not complete the durable intent; successful responses are accepted only after the existing Receipt/Outbox evidence validator passes.

- [ ] **Step 2: Verify the focused tests fail for the expected reason**
  
  Run: `npx vitest run --config vitest.config.js cloudflare-test/platform-admission-scheduler.test.js`
  
  Expected: FAIL because the current Scheduler reads `env.ORCHESTRATOR_LEDGER` and directly calls Ledger.

- [ ] **Step 3: Replace direct Ledger calls with private Runtime RPC**
  
  Create Scheduler-role caller assertions using only the Scheduler's own role key. Call Runtime for both Registry claim preparation and scheduled Task creation. Remove Scheduler's Ledger DO binding and direct Ledger worker signing key references only after the Runtime path is covered by the failing tests. Preserve exact Registry Claim request identity, Grant bytes, Directory Receipt bytes and durable intent semantics.

- [ ] **Step 4: Verify focused Scheduler routing tests pass**
  
  Run: `npx vitest run --config vitest.config.js cloudflare-test/platform-admission-scheduler.test.js cloudflare-test/orchestrator-runtime-scheduler-registry.test.js`
  
  Expected: all routing, assertion and durable-intent replay tests pass.

- [ ] **Step 5: Run complete admission-plane integration tests**
  
  Run: `npx vitest run --config vitest.config.js cloudflare-test/platform-admission-scheduler.test.js cloudflare-test/orchestrator-runtime-scheduler-registry.test.js cloudflare-test/orchestrator-ledger-admission-mode-separation.test.js cloudflare-test/tenant-directory-registry-operation.test.js cloudflare-test/tenant-directory-registry-admission-reservation.test.js`
  
  Expected: all selected Scheduler→Runtime→Ledger and Registry proof tests pass.

- [ ] **Step 6: Commit the Scheduler routing deliverable**
  
  Commit message: `feat: route scheduler admission through private runtime`.

### Task 5: Full verification, hostile audit and evidence registration

**Files:**
- Modify: `cloud-engineering-connector/docs/specs/2026-12-24-admission-plane-registry-runtime-integration-design.md`
- Modify: `docs/architecture/system-integration-registry-v1.md` in the Master_Brain repository through a separate Draft PR after the Chat-gpt candidate SHA is fixed.
- Test: all Cloud Engineering Connector Node and Durable Object tests.

**Interfaces:**
- Consumes: exact final source commit SHA, exact CI run IDs, exact secret-scan result, npm audit result and Wrangler dry-run output.
- Produces: a reproducible integration evidence record distinguishing source, CI and live-deployment proof.

- [ ] **Step 1: Run complete repository tests**
  
  Run: `npm test`
  
  Expected: Node and Durable Object suites exit 0 with exact test counts and zero failures.

- [ ] **Step 2: Run security and syntax checks**
  
  Run: `npm audit --audit-level=low`
  
  Run: `npm run check`
  
  Expected: zero audit vulnerabilities; all JavaScript syntax checks and Wrangler dry-runs succeed without live deployment.

- [ ] **Step 3: Run Full History Secret Scan**
  
  Expected: exact final candidate head is scanned, all reachable commit coverage is reconciled, and no secret leak or unscanned commit is silently treated as a pass.

- [ ] **Step 4: Run hostile failure-injection review**
  
  Exercise mode confusion, caller-role confusion, JTI replay, concurrent Task creation, stale Registry generation, expired lease, response loss after every remote commit boundary, tenant/project substitution and invalid/missing key configuration. Expected: no unauthorized Task commit; ambiguous cross-DO state remains UNKNOWN/reconciliation-required.

- [ ] **Step 5: Verify the final PR state**
  
  Expected: Draft/Open/Unmerged; no Main/Production write, merge or deployment; all code changes on the feature branch; exact CI evidence pinned to final head SHA.

- [ ] **Step 6: Register evidence**
  
  Add the final PR URL, exact head SHA, test counts, CI run IDs and residual unknowns to the Master_Brain integration registry via a separate documentation-only Draft PR.

## Unresolved external gates

- PR #793 TenantDirectory Worker isolation and named RPC migration require a separate approval before implementation; this plan does not change that boundary.
- The production MCP human Task-creation caller remains unidentified. This plan adds no public Task-creation tool and does not claim that human Task creation is end-to-end operational until a legitimate caller is found and wired.
- Cloudflare Staging namespace creation, Worker binding changes, key provisioning and authenticated E2E require separate explicit deployment approval and a fresh live-resource preflight.
- Scheduler-originated Task admission policy must not be broadened beyond the already approved `scheduler_registry` role without a separate policy decision.
