# Task Admission and OpenClaw Lease Fencing — Internal Hostile Review

> **Historical evidence notice — 2026-12-06:** This document records an earlier repository and architecture snapshot. External agent-runtime references, including any OpenClaw executor scope or acceptance criteria, are historical provenance only and are superseded by the owner decision excluding external runtimes. They are not current components, dependencies, blockers, or authorization. The current bounded executor boundary is the tenant-scoped Executor Gateway inside Chat-gpt. Do not use this snapshot as current-state evidence without exact-head revalidation.


- **Review date:** 2026-12-03
- **Review type:** Internal hostile architecture/documentation review
- **Review status:** PARTIAL — DESIGN REVIEW ONLY
- **Independent human reviewer:** Not assumed or required
- **Production / Staging authority:** NONE
- **Reviewed branch:** `feature/master-brain-atomic-dashboard-v1`
- **Reviewed baseline:** `36c9b8253a88f1a86b037207fe3d53799cd78ea1`
- **Scope:** Task Admission draft, Identity and Ownership draft, dashboard contract tests, Dashboard CI workflow
- **Important limitation:** This review inspects repository source and documentation. It does not execute a deployed Ledger, TenantDirectory, signer, Worker, MCP Hub, or OpenClaw executor.

## 1. Executive result

The Task Admission and Lease Fencing document is a non-authorizing target contract. Its security invariants are coherent as design requirements, but the repository currently contains no demonstrated live implementation of the admission authority, receiver-side lease-generation fencing, or OpenClaw executor binding.

**Overall outcome: UNKNOWN for runtime capability; PROPOSED for the target contract.**

The current green Dashboard CI and Full History Secret Scan establish only that the checked source snapshot passed those workflows. They do not establish that the Task protocol is implemented, that the runtime enforces the contract, or that a stale executor cannot commit a result.

## 2. Evidence checked

| Evidence | Observed result | Safe conclusion |
|---|---|---|
| Task Admission / Lease Fencing Draft v0.1 | Present; status PROPOSED — NOT APPROVED; authority NONE | Design requirements exist only |
| Identity and Ownership Draft v0.1 | Present; status PROPOSED — NOT APPROVED | Identity and tenant ownership remain unresolved |
| Dashboard contract tests | 17 tests at the reviewed baseline | Static dashboard and architecture-contract checks pass; no live Ledger protocol tests |
| Dashboard CI path filters | Push and pull_request include `docs/architecture/**` | Architecture documentation changes trigger this workflow |
| Dashboard CI run | `47150486899`, SUCCESS on reviewed SHA | Syntax and dashboard contract test job passed |
| Full History Secret Scan | `47150486825`, SUCCESS on reviewed SHA | Configured history/diff scan completed successfully; not a general security certification |
| Cross-repository inventory | Live Ledger/TenantDirectory authority and OpenClaw task binding not established | No safe claim of live end-to-end integration |

## 3. Hostile findings

### HR-01 — No executable runtime admission boundary

- **Outcome:** UNKNOWN
- **Severity:** BLOCKER for activation
- **Evidence:** The contract is explicitly a draft and the reviewed dashboard tests read the document as text. No deployed admission endpoint or receiver-side atomic Task write was exercised.
- **Counter-hypothesis:** A separate repository or deployed service may implement this protocol.
- **Discriminating evidence required:** Exact repository/commit, deployed service binding, versioned request/response contract, runtime identity and authorization policy, and a reproducible staging test against the actual candidate artifact.
- **Required action:** Do not activate Task Admission or claim it is implemented.

### HR-02 — Lease fencing is specified but not demonstrated

- **Outcome:** UNKNOWN
- **Severity:** BLOCKER for executor integration
- **Evidence:** The draft requires monotonically increasing `lease_generation` and receiver-side validation at commit time. No production receiver implementation or concurrency test was exercised.
- **Counter-hypothesis:** The Ledger may already have an equivalent fencing mechanism under another name.
- **Discriminating evidence required:** Exact state transition implementation, atomic compare-and-swap/transaction boundary, concurrent claim test, stale-generation result rejection test, and expiry-during-commit test.
- **Required action:** Do not connect OpenClaw as a privileged executor until receiver-side fencing is proven.

### HR-03 — Identity and tenant authorization remain unresolved

- **Outcome:** DISPUTED as an activation assumption; NOT ESTABLISHED as a runtime capability
- **Severity:** BLOCKER for multi-tenant use
- **Evidence:** The identity draft explicitly states that shared service-token possession is not end-user identity and that tenant isolation is not established.
- **Counter-hypothesis:** Another authoritative identity/tenant layer may exist outside the reviewed inventory.
- **Discriminating evidence required:** Issuer and audience configuration, principal-to-tenant membership source, receiver-side authorization enforcement, revocation ordering, and cross-tenant negative tests.
- **Required action:** Fail closed for cross-tenant operations; do not infer tenant membership from caller metadata.

### HR-04 — Current CI tests do not exercise the Task protocol

- **Outcome:** SUPPORTED
- **Severity:** HIGH evidence limitation
- **Evidence:** Tests at the reviewed baseline assert dashboard behavior, workflow path filters, and selected text markers in the contract documents. They do not instantiate an admission/lease state machine or call a real receiver.
- **Counter-hypothesis:** Runtime-level tests may exist in another repository.
- **Discriminating evidence required:** Locate and verify exact test suites in the owning runtime repository and tie them to the deployed candidate artifact.
- **Required action:** Describe the current 17 tests as dashboard/contract-presence tests only. Do not call them Task Admission or Lease Fencing behavioral tests.

### HR-05 — Idempotency does not guarantee exactly-once external side effects

- **Outcome:** SUPPORTED as a protocol risk
- **Severity:** HIGH for external operations
- **Evidence:** The contract itself correctly states that a lease alone cannot guarantee exactly-once provider delivery and that ambiguous acknowledgements require reconciliation.
- **Counter-hypothesis:** A downstream provider may expose a stable idempotency key and queryable receipt.
- **Discriminating evidence required:** Provider-specific idempotency semantics, retention window, replay behavior, and ambiguous-ACK integration tests.
- **Required action:** Keep provider side effects disabled until each provider has its own explicit idempotency/reconciliation contract.

### HR-06 — Dashboard CI is not a security or accessibility certification

- **Outcome:** SUPPORTED
- **Severity:** MEDIUM
- **Evidence:** The workflow runs JavaScript syntax and Node tests; it does not run browser automation, screen-reader validation, dynamic security testing, or deployed-service integration tests.
- **Counter-hypothesis:** Separate browser/accessibility/security workflows may be configured elsewhere.
- **Discriminating evidence required:** Exact workflow runs and test artifacts for each additional verification domain.
- **Required action:** Keep browser-level accessibility and runtime security status UNKNOWN until directly tested.

## 4. Internal hostile verification passes

| Pass | Status | Reason |
|---|---|---|
| Contract consistency | SUPPORTED — document-level only | Ownership and fail-closed invariants are internally stated |
| Adversarial falsification | PARTIAL | Threat matrix exists; no runtime execution |
| Security boundary | PARTIAL | Trust boundaries identified; deployed issuer/receiver not verified |
| Concurrency and failure | UNKNOWN | No live lease state machine or concurrency harness exercised |
| Evidence reconciliation | SUPPORTED — reviewed-source scope only | Claims are bounded to the checked source and workflow runs |

These are internal checks, not independent external assurance. No human-review dependency is part of this workflow.

## 5. Required next atomic work

1. Locate the actual Ledger and Task/Lease implementation in the owning repository; do not infer it from symbol names.
2. Establish the exact deployed runtime binding and whether the source revision matches it.
3. Build tests at the receiver's real public seam for admission, digest recomputation, replay, tenant substitution, lease generation, expiry race, and idempotent result receipts.
4. Add concurrent claim and stale executor tests against the actual persistence/transaction mechanism.
5. Verify OpenClaw executor authentication, task scoping, revocation, and credential isolation.
6. Verify provider-specific idempotency and ambiguous-ACK reconciliation for every external side effect.
7. Only after these pass, propose a bounded Staging test using synthetic identities and non-production data.

## 6. Decision

- Task Admission: **NOT AUTHORIZED**
- Ledger namespace creation/binding: **NOT AUTHORIZED**
- Lease claim/renewal mutation: **NOT AUTHORIZED**
- OpenClaw privileged executor binding: **NOT AUTHORIZED**
- Cross-tenant operation: **NOT AUTHORIZED**
- Staging mutation: **NOT AUTHORIZED**
- Production mutation: **NOT AUTHORIZED**

The next valid engineering step is source/runtime discovery in the owning Ledger and OpenClaw repositories, followed by receiver-level behavioral tests. If the owner implementation cannot be located or tied to a deployed binding, record the capability as **NOT ESTABLISHED** and do not build a speculative adapter.


## 7. Post-review evidence refresh — exact PR #561 head

This section updates verification evidence without changing the original review baseline or its runtime conclusions.

- Current PR head: `c82b8a87027e470a90ae85c21318344657d9d5ee`.
- Dashboard CI run `47156982907`: SUCCESS, 20/20 tests.
- Push Dashboard CI run `47156967388`: SUCCESS, 20/20 tests.
- Full History Secret Scan run `47156982863`: SUCCESS; 6,305 commits scanned (~20.16 MB), no leaks found.
- Merge-resolution coverage: 189 covered, 188 eligible, zero unsupported, zero unscanned.
- **Allowlist-necessity proof: NOT RUN / UNKNOWN.** The independent full-coordinate oracle and reviewed 16-scan legacy allowlist matrix are not implemented. Do not convert baseline-scan success into a claim that every allowlist exception is necessary.
- The 20 dashboard tests remain static dashboard and contract-presence checks. They do not execute Task Admission, Lease Fencing, tenant authorization, or OpenClaw runtime behavior.

The original hostile findings HR-01 through HR-06 remain unchanged. No runtime capability is promoted to IMPLEMENTED or AUTHORIZED by this evidence refresh.
