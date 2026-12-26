# Admission Plane and Registry-to-Runtime Integration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Integrate the Scheduler/Registry and human OIDC Task Admission paths behind one private Orchestrator Runtime boundary while preserving both proof contracts and the newer Registry implementation.

**Architecture:** Use Chat-gpt PR #779 as the implementation base because its source line contains the later Registry/Scheduler pipeline and Ledger schema through Registry claim migrations. Forward-port the OIDC human Principal/Grant issuer and private Runtime from PR #792. Introduce a versioned superset Admission Receipt schema that preserves both source contracts and legacy evidence; new Task writes use explicit signed admission modes and share one atomic Ledger persistence transaction.

**Tech Stack:** Cloudflare Workers, Durable Objects with SQLite, JavaScript ES modules, Node.js >=22.12.0, Vitest 5.1.2, Wrangler 4.169.1.

## Implementation snapshot

- Verified code-bearing candidate: `24ccf2d89e310ada08fcdb4e9ffeb0f2d9289d34`; the later documentation-only candidate `03720fafa97fc8b3b6b0af592fc32d9d9bf955f2` was also verified.
- Cloudflare test suite on the later candidate: **52/52 files, 550/550 tests passed** (CI run `51658198179`).
- `npm audit`: **0 vulnerabilities**; JavaScript syntax checks and Wrangler dry-runs passed in the same CI run.
- Full History Secret Scan on the later candidate: **SUCCESS** (run `51658198174`): 268 merge-resolution diffs covered, 267 eligible, 0 unsupported, 0 unscanned; baseline PASS; no leaks found; 34 causal-necessity checks and legacy allowlist checks passed.
- Gitleaks Allowlist Integrity: **SUCCESS** (run `51658198171`).
- Staging post-deploy smoke: skipped; no live request or deployment was attempted.
- Scheduler-to-Runtime routing and Ledger verification of the Runtime-signed caller/actor assertion are implemented. Direct Scheduler-to-Ledger Task creation is rejected.
- Still incomplete: schema v34 dual-shape receipt migration; explicit `scheduler_registry` / `human_oidc` Ledger methods over one atomic commit primitive; direct MCP membership-revocation fence call still reaches Ledger; human Task caller remains unidentified and fail-closed; PR #793 TenantDirectory isolation remains a separate approval gate.

**Spec:** `cloud-engineering-connector/docs/specs/2026-12-24-admission-plane-registry-runtime-integration-design.md` (approved design, updated with schema-compatibility finding).

## Global Constraints

- Implementation branch is based on PR #779 exact head `08783e68db0946ff2cb1fb032c98b2f42b40de0e`; keep PRs Draft/Open/Unmerged.
- Do not write to Main/default or Production; do not merge, deploy, force-push or rewrite history.
- Do not provision, rotate, read or write secrets/keys; do not mutate Cloudflare bindings, Durable Object namespaces or live resources.
- Do not create a public MCP `create_task` tool or expose a public Task-creation endpoint.
- Do not add a Scheduler policy bypass or silently authorize new Task origins.
- Keep human OIDC and scheduler/Registry admission as separate, explicit, signed modes with strict issuer/proof validation.
- Ledger mutations must be reachable only through the private Orchestrator Runtime.
- Preserve atomic Task + Admission Receipt + Audit + one-time Grant JTI consumption inside the Ledger SQLite transaction.
- Preserve TenantDirectory Outbox claim + immutable claim-event atomicity.
- Expired Registry leases remain fail-closed and require authoritative reconciliation; no automatic lease takeover.
- Preserve UNKNOWN after any remote timeout until authoritative evidence resolves whether the prior step committed.
- Do not implement TenantDirectory Worker isolation, named RPC migration, namespace transfer or key-custody changes in this plan; PR #793 remains a separate approval/deployment gate.
- No live Staging or Production requests are part of source implementation or CI.

## Review Focus

- A caller presents a valid Grant for the wrong mode; Runtime/Ledger must reject it without mutation.
- A Scheduler caller attempts a human-only operation or an MCP caller attempts a scheduler-only Registry operation; reject before Ledger access.
- An expired or stale Registry claim is retried; preserve exact request/assertion identity and return reconciliation-required rather than minting a new generation.
- A timeout occurs after TenantDirectory commits a claim but before Ledger receives the response; retain durable intent and reconcile exact evidence.
- A tenant/project/task/environment or Registry linkage digest is substituted between Scheduler, Runtime, Signer and Ledger; reject before commit.
- Existing PR #779 and PR #792 Admission Receipt rows have different schemas; migration must preserve every original field and must not invent missing recheck/evidence data.
- A legacy mode-less Grant must never create a new Task; exact retries of already committed legacy Tasks may return only the original receipt.

---

### Task 1: Forward-port OIDC human identity and TenantDirectory Grant issuance

**Files:**
- Create: `cloud-engineering-connector/identity/oauth-authorization-handler.js`
- Create: `cloud-engineering-connector/identity/oidc-authentication.js`
- Modify: `cloud-engineering-connector/identity/oauth-provider.js`
- Modify: `cloud-engineering-connector/identity/tenant-context.js`
- Modify: `cloud-engineering-connector/identity/tenant-directory-adapter.js`
- Modify: `cloud-engineering-connector/identity/tenant-directory.js`
- Modify: `cloud-engineering-connector/worker.js`
- Modify: `cloud-engineering-connector/wrangler.toml`
- Test: `cloud-engineering-connector/test/oidc-authentication.test.js`
- Test: `cloud-engineering-connector/test/oauth-authorization-handler.test.js`
- Test: `cloud-engineering-connector/cloudflare-test/tenant-directory-human-admission-grant.test.js`

**Interfaces:**
- Consumes: PR #792 OIDC RS256 discovery/JWKS/PKCE verifier and `issueTaskAdmissionGrant` behavior.
- Produces: provider-authenticated human Principal and TenantDirectory-issued Grant signed with `admissionMode=human_oidc`; no human identity inferred from a shared bearer.

- [ ] **Step 1: Add failing OIDC and Grant issuer tests**
  
  Assert exact issuer/audience/nonce/signature/verified-email validation, provider-authenticated `auth.userId` binding, and TenantDirectory Grant claims bound to Principal, Membership, Policy, Task, idempotency and input digests with explicit `admissionMode=human_oidc`.

- [ ] **Step 2: Verify the focused tests fail for the expected reason**
  
  Run: `node --test test/oidc-authentication.test.js test/oauth-authorization-handler.test.js`
  
  Expected: FAIL because the OIDC modules and human Grant issuer are absent from the PR #779 source line.

- [ ] **Step 3: Port the minimum OIDC implementation**
  
  Port the PR #792 identity modules and Worker OAuth handler. Add the human Grant issuer to the existing PR #779 TenantDirectory implementation without replacing its Registry, Membership, Policy or Outbox code. Bind the mode claim into the Ed25519-signed Grant. Keep the TenantDirectory signing key unprovisioned and preserve the existing fail-closed custody guard.

- [ ] **Step 4: Verify focused OIDC tests pass**
  
  Run: `node --test test/oidc-authentication.test.js test/oauth-authorization-handler.test.js`
  
  Expected: all focused tests pass; shared bearer remains a service Principal.

- [ ] **Step 5: Run Worker and TenantDirectory regression tests**
  
  Run: `npm run test:node`
  
  Expected: all Node tests pass without weakening existing tenant policy or Worker authentication tests.

- [ ] **Step 6: Commit the OIDC identity deliverable**
  
  Commit message: `feat: add verified human oidc admission issuer`.

### Task 2: Add the private Orchestrator Runtime and role-scoped caller assertions

**Files:**
- Create: `cloud-engineering-connector/orchestrator-runtime/caller-identity.js`
- Create: `cloud-engineering-connector/orchestrator-runtime/worker.js`
- Create: `cloud-engineering-connector/orchestrator-runtime/wrangler.toml`
- Modify: `cloud-engineering-connector/orchestrator-worker-identity.js`
- Test: `cloud-engineering-connector/cloudflare-test/orchestrator-runtime-worker.test.js`
- Create: `cloud-engineering-connector/cloudflare-test/orchestrator-runtime-scheduler-registry.test.js`

**Interfaces:**
- Consumes: `createRuntimeCallerAssertion(keySet, activeKid, expected)`, `verifyRuntimeCallerAssertion(keySet, token, expected)`, `runtimeRequestDigest(body)`.
- Produces: private Runtime operations `prepareRegistryClaimForAdmission`, `createScheduledTask` and `createHumanTask`, each bound to exactly one caller role and one strict input contract.

- [ ] **Step 1: Add failing Runtime role and forwarding tests**
  
  Assert Scheduler may invoke only Registry preparation and scheduled admission; MCP ingress may invoke only human admission; mixed roles fail before Ledger access; caller-minted `workerAssertion`/`now` are rejected; Runtime's internal assertion preserves verified upstream actor, role, JTI, operation and exact Task scope.

- [ ] **Step 2: Verify the focused tests fail for the expected reason**
  
  Run: `npx vitest run --config vitest.config.js cloudflare-test/orchestrator-runtime-scheduler-registry.test.js`
  
  Expected: FAIL because the Runtime entrypoint and role-scoped operation map are absent.

- [ ] **Step 3: Implement the minimum private Runtime**
  
  Port the PR #792 Runtime and caller assertion verifier. Add strict operations for `prepareRegistryClaimForAdmission`, `createScheduledTask` and `createHumanTask`. Runtime verifies the upstream caller assertion over the canonical request body, signs the internal Ledger assertion, and forwards the exact Scheduler Assertion/Directory Receipt/Grant bytes for scheduler mode. It must not mint a Scheduler identity or trust unsigned actor headers. Keep the Runtime route private.

- [ ] **Step 4: Verify Runtime tests pass**
  
  Run: `npx vitest run --config vitest.config.js cloudflare-test/orchestrator-runtime-scheduler-registry.test.js cloudflare-test/orchestrator-runtime-worker.test.js`
  
  Expected: all role, operation, mode-separation and assertion-forwarding tests pass.

- [ ] **Step 5: Run Runtime and worker identity regression tests**
  
  Run: `npx vitest run --config vitest.config.js cloudflare-test/orchestrator-runtime-worker.test.js cloudflare-test/orchestrator-worker-identity-scope.test.js`
  
  Expected: all existing worker identity and Runtime tests pass.

- [ ] **Step 6: Commit the Runtime boundary deliverable**
  
  Commit message: `feat: add private orchestrator runtime admission gateway`.

### Task 3: Migrate both immutable Admission Receipt schemas into a canonical superset

**Files:**
- Modify: `cloud-engineering-connector/orchestrator-ledger.js`
- Test: `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-admission-receipt-migration.test.js`
- Test: `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-schema.test.js`

**Interfaces:**
- Consumes: PR #779 receipt schema (`admission_id`, `jti`, `action`, `resource_digest`, `registry_linkage_digest`, `created_at`) and PR #792 receipt schema (`receipt_id`, `issuer`, `admission_jti`, `grant_sha256`, `rechecked_at`, `recheck_decision_id`, `consumed_at`, `evidence_json`, `evidence_sha256`, `replay_fingerprint_sha256`, `audit_event_id`).
- Produces: schema v34 canonical superset (the PR #779 Ledger is currently at schema v33) with explicit `admission_mode`, preserved source fields, immutable constraints and deterministic legacy classification.

- [ ] **Step 1: Add failing migration tests**
  
  Create fixtures for both historical table shapes. Assert exact row-count preservation, exact preservation of all source columns, correct unique constraints, immutable triggers, tenant/project/idempotency scope, rollback on duplicate task/admission/JTI/idempotency conflicts, and that absent recheck/evidence fields remain NULL rather than synthesized. Assert legacy Platform rows classify as `legacy_platform_admission`; historical TenantDirectory rows without a signed mode claim classify as `legacy_human_oidc`; only newly verified mode-bearing Grants classify as `human_oidc`; unprovable rows remain `legacy_unclassified`.

- [ ] **Step 2: Verify the focused tests fail for the expected reason**
  
  Run: `npx vitest run --config vitest.config.js cloudflare-test/orchestrator-ledger-admission-receipt-migration.test.js`
  
  Expected: FAIL because schema v34 and the dual-shape migration are absent.

- [ ] **Step 3: Implement the transactional v34 migration**
  
  Preflight source schema shape, row counts, foreign-key consistency and uniqueness conflicts before DDL. Build a canonical superset table, copy each source shape with a deterministic field map, preserve original fields, retain nullable missing evidence, verify row counts and unique keys, recreate immutable triggers/indexes, and swap the canonical table inside one transaction. If any preflight or copy check fails, roll back without changing the prior schema. Do not infer new admission mode from missing fields.

- [ ] **Step 4: Verify migration tests pass**
  
  Run: `npx vitest run --config vitest.config.js cloudflare-test/orchestrator-ledger-admission-receipt-migration.test.js`
  
  Expected: all migration, rollback, preservation and immutability assertions pass.

- [ ] **Step 5: Run all Ledger schema and admission receipt tests**
  
  Run: `npx vitest run --config vitest.config.js cloudflare-test/orchestrator-ledger-schema.test.js cloudflare-test/orchestrator-ledger-admission-receipt-migration.test.js cloudflare-test/orchestrator-ledger-admission.test.js`
  
  Expected: all selected tests pass; existing v30 Registry claim storage remains intact.

- [ ] **Step 6: Commit the receipt migration deliverable**
  
  Commit message: `feat: migrate admission receipts to versioned superset schema`.

### Task 4: Separate Ledger human and scheduler admission methods over one atomic commit

**Files:**
- Modify: `cloud-engineering-connector/orchestrator-ledger.js`
- Modify: `cloud-engineering-connector/orchestrator-admission.js`
- Modify: `cloud-engineering-connector/platform-admission-signer/worker.js`
- Modify: `cloud-engineering-connector/identity/tenant-directory.js`
- Test: `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-admission-mode-separation.test.js`
- Test: `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-admission.test.js`

**Interfaces:**
- Consumes: Runtime-signed assertion; mode-specific signed Grant; Task/idempotency/input digests; Scheduler Assertion and Directory Receipt for `scheduler_registry`; OIDC Principal and current Membership/Policy evidence for `human_oidc`.
- Produces: Ledger methods `createScheduledTask(input)` and `createHumanTask(input)`; both call one shared atomic Task/Receipt/Audit/Outbox/JTI commit primitive.

- [ ] **Step 1: Add failing mode-separation tests**
  
  Assert a Platform Grant cannot enter `createHumanTask`; an OIDC Grant cannot enter `createScheduledTask`; missing/unknown/mixed `admissionMode`, issuer mismatch, Registry digest mismatch, reused JTI and altered Task/idempotency/input digests fail closed; invalid proof makes no Task/Receipt/Audit/JTI change; exact retries return the original immutable evidence.

- [ ] **Step 2: Verify the focused tests fail for the expected reason**
  
  Run: `npx vitest run --config vitest.config.js cloudflare-test/orchestrator-ledger-admission-mode-separation.test.js`
  
  Expected: FAIL because the current Ledger has one Platform admission method and no explicit two-mode API.

- [ ] **Step 3: Implement strict mode-specific verification**
  
  Require `admissionMode=scheduler_registry` on new Platform Admission Grants and `admissionMode=human_oidc` on new TenantDirectory Grants. Verify exact issuer and claim sets. Verify Runtime assertion as the Ledger caller and bind upstream actor/JTI/role/scope. Keep the legacy method replay-only for exact previously committed Task/Receipt/Grant-digest matches; a mode-less legacy Grant cannot create a new Task. Both new methods must use the same SQLite transaction for Task, Receipt, Audit, Outbox and one-time JTI consumption.

- [ ] **Step 4: Verify focused mode tests pass**
  
  Run: `npx vitest run --config vitest.config.js cloudflare-test/orchestrator-ledger-admission-mode-separation.test.js cloudflare-test/orchestrator-ledger-admission.test.js`
  
  Expected: all mode, replay, atomicity and receipt tests pass.

- [ ] **Step 5: Run Registry claim and Ledger transaction regression tests**
  
  Run: `npx vitest run --config vitest.config.js cloudflare-test/orchestrator-ledger-admission.test.js cloudflare-test/tenant-directory-registry-operation.test.js cloudflare-test/tenant-directory-registry-admission-reservation.test.js cloudflare-test/orchestrator-ledger-outbox-atomic-receipt.test.js`
  
  Expected: Registry claim, admission proof, Task/Receipt/Audit and JTI atomicity tests all pass.

- [ ] **Step 6: Commit the Ledger mode-separation deliverable**
  
  Commit message: `feat: separate human and scheduler ledger admission modes`.

### Task 5: Route Scheduler through Runtime and prove end-to-end source integration

**Files:**
- Modify: `cloud-engineering-connector/platform-admission-scheduler/worker.js`
- Modify: `cloud-engineering-connector/platform-admission-scheduler/wrangler.toml`
- Modify: `cloud-engineering-connector/platform-admission-scheduler/wrangler.test.toml`
- Modify: `cloud-engineering-connector/orchestrator-runtime/wrangler.toml`
- Test: `cloud-engineering-connector/cloudflare-test/platform-admission-scheduler-runtime.test.js`
- Test: `cloud-engineering-connector/cloudflare-test/orchestrator-runtime-scheduler-registry.test.js`

**Interfaces:**
- Consumes: Runtime private endpoint `POST /internal/v1/ledger`, protocol header `x-orchestrator-protocol: 1`, signed `x-orchestrator-caller-assertion`, operations `prepareRegistryClaimForAdmission` and `createScheduledTask`.
- Produces: Scheduler-to-Runtime private Service Binding; no Scheduler-to-Ledger DO binding or Ledger worker signing key.

- [ ] **Step 1: Add failing Scheduler routing tests**
  
  Assert Registry preparation and final Task admission call Runtime with the exact canonical body and Scheduler-role assertion; Scheduler has no Ledger binding path; malformed Runtime responses, 401/403/503 and lost responses do not complete the durable intent; successful responses are accepted only after the existing Receipt/Outbox evidence validator passes.

- [ ] **Step 2: Verify the focused tests fail for the expected reason**
  
  Run: `npx vitest run --config vitest.config.js cloudflare-test/platform-admission-scheduler-runtime.test.js`
  
  Expected: FAIL because the current Scheduler reads `env.ORCHESTRATOR_LEDGER` and directly calls Ledger.

- [ ] **Step 3: Replace direct Ledger calls with private Runtime RPC**
  
  Create Scheduler-role caller assertions using only the Scheduler's own role key. Call Runtime for Registry claim preparation and scheduled Task creation. Remove Scheduler's Ledger DO binding and direct Ledger worker signing key references only after the Runtime path is covered by failing tests. Preserve exact Registry Claim request identity, Grant bytes, Directory Receipt bytes and durable intent semantics.

- [ ] **Step 4: Verify focused Scheduler routing tests pass**
  
  Run: `npx vitest run --config vitest.config.js cloudflare-test/platform-admission-scheduler-runtime.test.js cloudflare-test/orchestrator-runtime-scheduler-registry.test.js`
  
  Expected: all routing, assertion and durable-intent replay tests pass.

- [ ] **Step 5: Run complete admission-plane integration tests**
  
  Run: `npx vitest run --config vitest.config.js cloudflare-test/platform-admission-scheduler-runtime.test.js cloudflare-test/orchestrator-runtime-scheduler-registry.test.js cloudflare-test/orchestrator-ledger-admission-mode-separation.test.js cloudflare-test/tenant-directory-registry-operation.test.js cloudflare-test/tenant-directory-registry-admission-reservation.test.js`
  
  Expected: all selected Scheduler→Runtime→Ledger and Registry proof tests pass.

- [ ] **Step 6: Commit the Scheduler routing deliverable**
  
  Commit message: `feat: route scheduler admission through private runtime`.

### Task 6: Full verification, hostile audit and evidence registration

**Files:**
- Modify: `cloud-engineering-connector/docs/specs/2026-12-24-admission-plane-registry-runtime-integration-design.md`
- Modify: `docs/architecture/system-integration-registry-v1.md` in the Master_Brain repository through a separate Draft PR after the Chat-gpt candidate SHA is fixed.

**Interfaces:**
- Consumes: exact final source commit SHA, exact CI run IDs, exact secret-scan result, npm audit result and Wrangler dry-run output.
- Produces: reproducible integration evidence distinguishing source, CI and live-deployment proof.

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
  
  Add final PR URL, exact head SHA, test counts, CI run IDs and residual unknowns to the Master_Brain integration registry via a separate documentation-only Draft PR.

## Unresolved external gates

- PR #793 TenantDirectory Worker isolation and named RPC migration require a separate approval before implementation; this plan does not change that boundary.
- The production MCP human Task-creation caller remains unidentified. This plan adds no public Task-creation tool and does not claim that human Task creation is end-to-end operational until a legitimate caller is found and wired.
- Cloudflare Staging namespace creation, Worker binding changes, key provisioning and authenticated E2E require separate explicit deployment approval and a fresh live-resource preflight.
- Scheduler-originated Task admission policy must not be broadened beyond the already approved `scheduler_registry` role without a separate policy decision.
