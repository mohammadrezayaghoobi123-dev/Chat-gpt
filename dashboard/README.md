# Master Brain Atomic Dashboard

A dependency-free, responsive, read-only architecture console.

## Scope

This first dashboard slice provides five navigable views:

1. Command Center
2. Atomic Architecture
3. Intelligence Layer
4. Proof & Audit
5. Engineering Operations

The UI is an evidence-pinned read model, not an operational control plane. The central proof/reconciliation graphic is a target-architecture marker; it does not assert that a live Trusted Reconciliation Authority is deployed. It does not call service APIs, execute agents, write memory, mutate GitHub, change Cloudflare resources, or deploy.

## Evidence model

The initial snapshot is pinned to Chat-gpt@c17d5385a62d2d1ea3be7ff7577b52be7ffafb8b and the cross-repository boundary audit dated 2026-12-03. Statuses are deliberately conservative:

- implemented-source: source implementation exists; this is not runtime acceptance.
- source-test-supported: source and focused tests support the behavior; this is not proof of deployed runtime behavior.
- not-established: required evidence or a cross-system contract is missing.
- not-present: the referenced live inventory did not contain the required runtime component.
- unknown: available evidence cannot establish the state.
- not-authorized: an operation is explicitly outside the approved release boundary.

The overview exposes the exact immutable source revisions for Chat-gpt, Master_Brain, and Master-Brain-MCP-Hub. The snapshot does not claim live telemetry; repository refs and unresolved findings are shown separately from runtime health.

The evidence snapshot separates immutable `main` refs from open candidate PR refs. Backend `main` remains `489d086d...`. Backend PR #2 current candidate HEAD is `fa99a5e662d8c6d903296af4ee670beb4131df6a` (86 ahead / 0 behind). Runtime Build and Contract CI `47393252644`, Quality Gate `47393252344`, and PR Quality Checks `47393252322` passed; Root CI `47393252570` and Organization Policy `47393252340` remain fail-closed because the Production checklist is 0 complete / 120 open. Do not mark unsupported items complete to bypass the gate.

Backend PR #19 current head is `5befeb7d08cc9c268e8025b8ff49d2c649268453`, stacked on PR #2 head `fa99a5e...`; its exact candidate Runtime CI `47403681842` passed 46/46 tests, and Root CI `47403690974`, Quality Gate `47403691013`, and Organization Policy `47403690912` passed. Production-readiness was skipped, not approved. MCP Hub PR #54 was closed unmerged as superseded by consolidated PR #58. PR #58 head `76cce4d93e160a5c052b4a3106bc4616d10eb2e3` pins that exact PR #19 head and carries the BrainClient/PostgreSQL 16 integration workflow; Hub CI `47668996226` and Backend integration `47668996236` pass. No SonarCloud or Gitleaks check was present on that exact Hub head. PR #55 remains the documentation-only decision record: Backend returns HTTP 501 `SEMANTIC_SEARCH_UNAVAILABLE`; PR #58 proposes keyword/hybrid-only contract narrowing but remains Draft pending explicit owner approval. This does not prove tenant isolation, semantic retrieval, Task Admission, Reviewer workflow, or Production readiness.

A cross-repository capability mismatch remains disputed: the Hub advertises `semantic` search but Backend returns HTTP 501 `SEMANTIC_SEARCH_UNAVAILABLE`; hybrid search is tested, semantic is not established. No frozen contract or runtime change was made.

Reviewer workflow candidates in Chat-gpt are separate from runtime authority: PR #577 adds TenantDirectory schema v10 and immutable 30-second reservations; PR #579 consumes them in the Ledger transaction and now uses the canonical `COMPLETION_EVIDENCE_TRUSTED_ISSUERS` binding; PR #582 exposes authenticated MCP claim/submit tools on the corrected #579 base. #577/#579 exact-head CI and Full History Secret Scan pass; #582 CI and exact-head Full History Secret Scan `47403015488` pass (6,617 commits, no leaks). All remain Draft and unmerged. No keys, policy rows, external Reviewer service, Dashboard adapter, or live runtime were activated. Revocation before reservation creation denies; revocation after issue does not retroactively revoke the 30-second capability.

Historical Dashboard evidence snapshot (2026-12-03/04), head `f0ebe4a495347c9ad9248f23a84e9e8e6eadc40f`: Dashboard CI `47404351192` passed 24/24 tests (0 failed, 0 skipped). Full History Secret Scan `47404351130` passed: Gitleaks scanned 6,628 commits and reported no leaks; merge-resolution coverage completed for 191 commits (190 eligible, zero unsupported, zero unscanned). This historical result is superseded by the live exact-head verification below. Allowlist-necessity proof remains UNKNOWN / NOT RUN because the independent full-coordinate oracle and reviewed 16-scan legacy allowlist matrix are not implemented. A successful baseline scan is not proof that every historical allowlist exception is necessary. See [Dashboard Evidence Refresh](../docs/architecture/2026-12-03-dashboard-evidence-refresh.md) and [Reviewer Workflow Evidence](../docs/architecture/2026-12-04-review-workflow-integration-evidence.md) for the dated historical evidence.

### Live revocation integration — 2026-12-07

- Replacement PR: [#605](https://github.com/mohammadrezayaghoobi123-dev/Chat-gpt/pull/605), head 971f5b0216756d11b21d512471659a5b764119fa, based directly on PR #575 head 5525cd44979b67fc42a3a74575f8a8181c4cd954; compare **7 ahead / 0 behind**.
- The previous parallel branch PR #578 and intermediate PR #604 were closed unmerged as superseded; do not merge either stale branch.
- PR #605 implements TenantDirectory schema v11, immutable Ledger receipt lookup, receipt-bound membership finalization, and bounded crash-recovery reconciliation. It also makes finalized revocation replay terminal, prevents reactivation of finalized revoked memberships, and fails closed if v11 storage or any integrity guard is missing.
- Exact-head Cloud Engineering Connector CI: **PASS**, 38 test files and 329/329 tests, 0 failures.
- Gitleaks Allowlist Integrity: **PASS**; Full History Secret Scan 47709673688: **PASS**, 7,304 commits scanned with no leaks; merge-resolution coverage 202/202 (201 eligible, zero unsupported, zero unscanned).
- SonarCloud Quality Gate: **PASS**; Gitar review: **PASS**, no open inline findings.
- Allowlist necessity remains **UNKNOWN / NOT RUN**. Staging smoke remains skipped.
- Revocation scope remains limited to completion-review leases in the Ledger fence. Execution-start permits, Task Leases, reservations, and issued execution receipts are not proven revoked. No Worker orchestration route, Staging verification, Production operation, key provisioning, or deployment is included.

### Verified PR #561 snapshot — 2026-12-06

- Verified snapshot HEAD: `ce0352fd8b318e48d9be4961613d25a243ff2244`; base PR #603 HEAD at that snapshot: `a74f12f7103406afead5cb3bde10dbcc791efc61`; compare 145 ahead / 0 behind.
- Dashboard CI `47675744041`: SUCCESS, 28/28 tests, 0 failures, 0 skipped.
- Full History Secret Scan `47675744027`: SUCCESS; Gitleaks scanned 7,252 commits with no leaks; merge-resolution coverage 202/202 (201 eligible, 0 unsupported, 0 unscanned).
- SonarQube Cloud Quality Gate: PASSED; 0 new issues, 0 new dependency risks, 0 security hotspots.
- Gitar Code Review: APPROVED, medium risk, 4/4 findings closed; all four inline review threads are resolved.
- Allowlist-necessity proof remains UNKNOWN / NOT RUN; browser, screen-reader, keyboard, and cross-viewport acceptance remain pending.
- PR remains OPEN / DRAFT / unmerged. No main mutation, merge, Staging mutation, Production operation, key provisioning, or deployment occurred.
- This section is a fixed evidence snapshot for the SHA above, not a live branch pointer. The PR #561 description carries the latest branch HEAD and subsequent exact-head CI/security results.

## Local preview and verification

Requires Node.js 22 or newer.

From this directory, run:

```sh
npm run check
npm test
python -m http.server 4173
```

Open `http://localhost:4173` in a browser. The preview is static and requires no API credentials or third-party font service.

GitHub Actions runs the same syntax and contract checks on changes to this dashboard. A passing CI run verifies the static dashboard contract only; it does not establish live service connectivity, staging acceptance, or production readiness. CI does not launch a real browser or perform screen-reader and cross-viewport acceptance; browser-level review remains a release-readiness gate.

## Current owner decision — 2026-12-07

Owner decision **MB-DEC-009** preserves OpenClaw as an **optional, deferred runtime adapter**. The decision record is pinned in the [capability-registry candidate](https://github.com/mohammadrezayaghoobi123-dev/Chat-gpt/blob/3f6b13774e70746af33ffac6b44e24909c0a5ef0/docs/project-state/OPENCLAW_OPTIONAL_RUNTIME_DECISION.md). No active OpenClaw runtime is established, and reliable access has not yet been demonstrated. The current deployment profile may therefore contain no active OpenClaw runtime, but the architecture must not permanently exclude the adapter. The core Master Brain must operate without it.

The platform authority boundary remains the tenant-scoped Executor Gateway inside Chat-gpt as a bounded OrchestratorLedger consumer. The Ledger remains the sole owner of Task state, Lease generation, admission receipts and settlement. Any optional runtime adapter must use the shared Task/Identity/Capability/Lease/Result/Audit contracts through the Gateway; it receives no Ledger authority and cannot create a second admission or completion authority.

The current contract is [Task Admission and Tenant-Scoped Executor Lease Contract Draft v1.0](../docs/architecture/MASTER_BRAIN_TASK_ADMISSION_EXECUTOR_LEASE_CONTRACT_DRAFT_V1.md). It is proposed and non-authorizing. PR #603 is the current branch-only implementation candidate; it remains Draft, open, unmerged, and undeployed. Exact-head tests, hostile review, security scans, a runtime worker client, artifact verification and runtime-parity evidence remain required before any activation proposal. No independent human reviewer is a prerequisite.

The prior [Task Admission and OpenClaw Lease Fencing Contract Draft v0.1](../docs/architecture/MASTER_BRAIN_TASK_ADMISSION_OPENCLAW_LEASE_CONTRACT_DRAFT_V0.md) is superseded as the active contract but retained as historical design input for a future optional adapter. It does not authorize activation. Do not restore bootstrap, install, watchdog or device-specific assets automatically; assess each separately for platform need, security, credential lifecycle and tests.

Do not connect live services until identity ownership and versioned contracts are approved. Run the recorded internal hostile-verification passes and attach exact source/test/runtime evidence. No independent human reviewer is assumed by this workflow. Production authorization remains NONE.

Historical evidence inventory dated 2026-12-03/04 inspected an account repository named `openclaw` and several generic extensions, but did not establish a working Master Brain adapter. That repository and its extensions remain unverified and are not active deployment dependencies; the optional adapter target remains preserved under MB-DEC-009.

### Evidence refresh — exact candidate heads verified 2026-12-03

- Backend PR #2 exact HEAD: `9b0442920d9e69edb90797e44ed0763891f8b220`; documentation-only hostile review pins source blobs for auth, tenant scoping, schema and runtime tests. Push Runtime CI `47177253794` and PR Runtime CI `47177265117` succeeded; Quality Gate `47177265200` and PR Quality `47177265261` succeeded. Root PR CI `47177265148` remains fail-closed at 0/120 Production checklist.
- Backend `PROJECT_STATE.md` blob `2a8c58c4bb49a8f0d8e53c9951adad7f24d12616` explicitly states `Idempotency-Key` is optional and callers must reconcile ambiguous no-key writes. Backend `README.md` blob `188329ca0f41dc4ea2ffdaa562234f64de91130a` contains no Idempotency-Key statement. The previous claim that README contradicted the route was unsupported and has been removed.
- Hub PR #55: https://github.com/mohammadrezayaghoobi123-dev/Master-Brain-MCP-Hub/pull/55; documentation-only source-pinned hostile review, commit `ebb2992d5419062a5556c5cdab63c9b4d99fe088`. It records the Hub's advertised semantic mode versus Backend's tested 501 rejection and presents three resolution options. No option was selected without owner approval.
- Hub PR #54 remains the candidate integration workflow and does not resolve semantic search. Hub PR #55 is a separate documentation-only Draft; both remain unmerged.
- Semantic search remains `DISPUTED / NOT ESTABLISHED`; hybrid integration does not prove semantic retrieval.

### Evidence refresh — exact PR head `723eb379a747cf655c8f84a52746d42cb2668f09` (2026-12-04)

- Dashboard CI `47399393739`: PASS, 24/24 tests, 0 failures, 0 skipped; JavaScript syntax verification passed.
- Full History Secret Scan `47399393827`: PASS; Gitleaks scanned 6,602 commits, no leaks found; merge-resolution scan covered 191 merges (190 eligible, 0 unsupported, 0 unscanned).
- Allowlist-necessity proof remains UNKNOWN / NOT RUN. The independent full-coordinate oracle and reviewed 16-scan legacy allowlist matrix are not implemented; no allowlist necessity PASS is claimed.
- The current dashboard snapshot records Reviewer candidate PRs #577/#579/#580 as source-only, OPEN/DRAFT/UNMERGED. It does not claim live Ledger/TenantDirectory authority, provisioned keys/policies, or an external Reviewer service.
- Backend PR #2 current head `fa99a5e662d8c6d903296af4ee670beb4131df6a` remains blocked at 0/120 Production checklist items. Stacked Backend PR #19 adds narrow auth/rate-limit rejection audit events and passes its own Runtime, Root, Quality, and Organization Policy workflows, but does not clear PR #2's Production blocker. MCP Hub PR #54 pins PR #19 head `6efbaa38860835cb1294ba4c52fe3e499b63932e`; semantic search remains HTTP 501 and unestablished.
- Dashboard remains read-only. Browser/accessibility acceptance and live Staging integration remain NOT VERIFIED. Production authorization remains NONE.


### Final verification snapshot — 2026-12-04

- Exact candidate HEAD `f0ebe4a495347c9ad9248f23a84e9e8e6eadc40f` is verified by Dashboard CI `47404351192` (24/24, 0 failed, 0 skipped) and Full History Secret Scan `47404351130` (6,628 commits, no leaks; 191 merge resolutions covered, 190 eligible, 0 unsupported, 0 unscanned).
- The independent allowlist-necessity proof remains UNKNOWN / NOT RUN. The Dashboard PR remains OPEN/DRAFT; mergeability is not approval. No live service or Staging/Production change is claimed.


### Cross-repository candidate refresh — 2026-12-04

- Backend PR #19 current head `6efbaa38860835cb1294ba4c52fe3e499b63932e` is stacked on Backend PR #2 head `fa99a5e662d8c6d903296af4ee670beb4131df6a`. It adds privacy-preserving auth/rate-limit rejection audit events. Runtime Build and Contract CI `47397870070` passed 45/45 tests; Root CI `47397881537` passed; Quality Gate `47397881639` and Organization Policy `47397881526` passed. This does not resolve PR #2's 0/120 Production checklist blocker; PR #19 remains Draft and Production readiness is not approved.
- MCP Hub PR #54 current head `912a33471f044bc565e1b0d52d1dd687c2a2b611` pins Backend PR #19 exact head `6efbaa38860835cb1294ba4c52fe3e499b63932e`. Its integration run `47398503280` and Hub CI `47398503484` passed. This verifies the tested BrainClient/PostgreSQL 16 contract only, not tenant isolation, semantic retrieval, Task Admission, Reviewer workflow, or the current internal Executor Gateway runtime.
- Hub PR #55 remains Draft; semantic search still returns HTTP 501 `SEMANTIC_SEARCH_UNAVAILABLE` in the Backend contract. No silent fallback or API contract change is authorized.


### Competing membership-revocation protocols — hostile finding, 2026-12-04

Two candidate branches encode different revocation semantics and are not a single mergeable stack:

- PR #575 current HEAD `5525cd44979b67fc42a3a74575f8a8181c4cd954` implements the Ledger-side signed membership-revocation fence. Exact-head Cloud Engineering Connector CI `47416102884` and Full History Secret Scan `47416102896` pass. TenantDirectory finalization and authenticated receipt verification remain unimplemented.
- PR #578 current HEAD `241be44d34dd8cb503e35a680ab0983f60719500` now includes durable `REVOCATION_PENDING` intent, membership suspension, signed transition assertion emission, and the Ledger fence/receipt path. It is diverged from current PR #575 parent: 24 commits ahead / 20 behind, with eight overlapping files. No exact-head PR or push workflow runs are recorded. It still has no TenantDirectory finalization method or independent Ledger-receipt verification; older CI results do not apply to this HEAD.
- PRs #577/#579 instead define a 30-second TenantDirectory authorization reservation. Reservation creation is the authorization linearization point; revocation after issuance does not retroactively revoke the capability. PR #579 does not contain PR #575's `applyMembershipRevocationFence` method or `orchestrator_membership_authorization_fences` table.
- These branches diverge from common base `6be14d4210c0d4fc18a0b987b4ce4b259c813008`. Do not merge or cherry-pick them as one stack. Owner decision accepted: retain bounded 30-second Reviewer reservations as the normal authorization capability and implement immediate membership revocation as a separate two-phase protocol. These controls are complementary, not alternatives. The revocation branch remains blocked until Ledger receipt authenticity, TenantDirectory finalization, and exact-head CI are proven.

### Corrected Reviewer integration stack

- PR #579 exact head `4f057d0274c15d90cec13b654d63b4654aebe0a3` aligns the Ledger issuer-policy binding to `COMPLETION_EVIDENCE_TRUSTED_ISSUERS` and adds two no-mutation tests for missing evidence public keys and missing trusted issuer policy. CI `47402578645`: 220/220 Node, 320/320 Vitest across 37 files, npm audit 0 vulnerabilities; Full History Secret Scan `47402578920`: 6,614 commits, no leaks; merge-resolution 191 covered / 190 eligible / 0 unsupported / 0 unscanned. Allowlist necessity remains UNKNOWN / NOT RUN.
- Old PR #580 was closed as stale-base/superseded. PR #582 (`2a20332b73f9b46d10405c145ab62ea9e74779ad`) is its rebased successor on PR #579 exact head `4f057d...`. CI `47403015398` passes 224/224 Node and 320/320 Vitest across 37 files; Full History Secret Scan `47403015488` is still running. No deployment or key provisioning.


### Rebased MCP tool PR verification — 2026-12-04

- PR #582 exact head `2a20332b73f9b46d10405c145ab62ea9e74779ad` is based on corrected PR #579 head `4f057d0274c15d90cec13b654d63b4654aebe0a3`.
- Cloud Engineering Connector CI `47403015398`: PASS, Node 224/224, Vitest 320/320 across 37 files, npm audit 0 vulnerabilities, syntax and Wrangler dry-run checks passed.
- Full History Secret Scan `47403015488`: PASS, 6,617 commits, no leaks; merge-resolution 191 covered / 190 eligible / 0 unsupported / 0 unscanned. Allowlist necessity remains UNKNOWN / NOT RUN.
- PR #580 is closed unmerged as stale-base; PR #582 is its rebased successor. Both are not merged; no deployment.


### Reviewer workflow ancestry — exact dependency chain

The active candidate lineage is **PR #572 → #573 → #577 → #579 → #582**. Their current base branches form a linear chain (each exact head is the next PR's base):

- #572 `04c191731ccc414ba913bb5759c0dfb051e02858`: immutable Acceptance Contract reapplication; CI 220 Node / 314 Vitest, secret scan 6,509 commits, no leaks.
- #573 `521c09a6209f0ca7dc3298e23ad88eeae1ee7bd0`: signed completion-evidence binding; CI 220 Node / 316 Vitest, secret scan 6,522 commits, no leaks.
- #577 `a6aa8ae3a923ea64bfea5ad3e1c7cc4d25208d17`: TenantDirectory schema v10 and 30-second authorization reservations; CI 220 Node / 317 Vitest, secret scan 6,569 commits, no leaks.
- #579 `4f057d0274c15d90cec13b654d63b4654aebe0a3`: atomic reservation consumption, canonical trusted-issuer binding, missing-trust no-mutation tests; CI 220 Node / 320 Vitest, secret scan 6,614 commits, no leaks.
- #582 `2a20332b73f9b46d10405c145ab62ea9e74779ad`: authenticated MCP claim/submit tools; CI 224 Node / 320 Vitest, secret scan 6,617 commits, no leaks.

All remain OPEN/DRAFT/UNMERGED. PR #576 is an alternate acceptance/evidence branch; PRs #575/#578 are an alternative membership-revocation design. Do not mix those branches into the active chain without explicit reconciliation.


### Historical owner-approved revocation contract — 2026-12-04 (current implementation status is recorded above)

**Decision:** preserve the 30-second immutable Reviewer authorization reservation in PRs #577/#579 as the normal authorization capability. Implement immediate membership revocation separately through the PR #575/#578 design. The two mechanisms are complementary and must not be collapsed into one stack.

**Required state machine:**

1. ACTIVE → REVOCATION_PENDING: TenantDirectory atomically suspends membership, disables all policy grants, advances the membership authorization epoch, and appends an immutable revocation intent. Authorization must deny immediately from this point.
2. REVOCATION_PENDING → REVOKED: Ledger verifies the signed transition, atomically writes its immutable authorization fence and receipt, and fences every affected Reviewer Lease. TenantDirectory may finalize only after it verifies an authenticated Ledger receipt bound to the exact tenant, membership, principal, transition ID, membership version, authorization epoch, and receipt digest.
3. Any timeout, unavailable Ledger, invalid receipt, stale version, duplicate conflict, or uncertain cross-DO result remains REVOCATION_PENDING and fail-closed. No automatic unsuspend or optimistic REVOKED state.

**Current hostile findings:** PR #575 current HEAD `5525cd44979b67fc42a3a74575f8a8181c4cd954` passes exact-head Cloud Engineering Connector CI `47416102884` and Full History Secret Scan `47416102896`; it provides Ledger-side fence storage and `applyMembershipRevocationFence`. PR #578 current HEAD `241be44d34dd8cb503e35a680ab0983f60719500` adds durable TenantDirectory pending intents and signed transition assertion emission, while the Ledger path persists immutable fence receipts. However, #578 is diverged from its current parent by 24 ahead / 20 behind, overlaps eight files, and has no exact-head CI or push runs. It still has no TenantDirectory finalization method or independently authenticated Ledger receipt verification. Older failing/passing workflow runs refer to older SHAs and are not evidence for this HEAD. This is not a deployable protocol. Keep #575/#578 Draft and separate from the #572→#573→#577→#579→#582 reservation chain.
