# Task Admission and Tenant-Scoped Executor Lease Contract — Draft v1.0

- **Status:** PROPOSED — NOT APPROVED
- **Authority:** NONE; design and source/test reconciliation only
- **Version:** 1.0.0-draft
- **Date:** 2026-12-07
- **Scope:** Chat-gpt OrchestratorLedger and its tenant-scoped Executor Gateway
- **Architecture decision:** External agent runtimes, including OpenClaw, are excluded from the current Master Brain architecture, integration requirements, acceptance criteria, release blockers, and dependency chain. This contract defines the internal, bounded Chat-gpt Executor Gateway/Ledger boundary only; it does not select or authorize an external runtime.

## 1. Purpose and non-goals

Define the bounded contract between the Chat-gpt Executor Gateway and the OrchestratorLedger. The Gateway is an authenticated, tenant-scoped Ledger consumer implemented inside the Chat-gpt platform. It is not a second system of record, scheduler, admission authority, signer, reconciliation authority, general-purpose proxy, or itself an execution runtime. No external runtime adapter is included in the current project scope; the Gateway remains an internal platform boundary.

This draft does not authorize Task admission, key provisioning, live binding changes, Staging mutation, Production operations, or deployment. Branch-only source and CI do not prove deployed runtime behavior.

## 2. Ownership and trust boundaries

| Concern | Sole owner | Gateway constraint |
|---|---|---|
| Task admission provenance | Approved admission authority and Ledger receiver | Cannot mint or upgrade admission proof |
| Task state and version | OrchestratorLedger | May request only allowlisted transitions |
| Lease generation, expiry, renewal, release | OrchestratorLedger | Cannot self-assign, self-renew, or choose current generation |
| Tenant/project authorization | Receiver-verified platform policy | Caller-supplied scope is not trusted without receiver checks |
| Executor authentication | Chat-gpt per-worker credential boundary | Credential maps to one registered worker and is revocable |
| Immutable Task Admission Receipt | OrchestratorLedger | Internal Gateway validation only; never exposed in external response |
| Dashboard | Read-only presentation | No write, signing, claim, or lease authority |

The Gateway is a bounded consumer of Ledger APIs. It must not duplicate Task/Lease state or make authorization decisions independently of the Ledger.

## 3. Request contract

All operations are authenticated POST requests under the versioned Executor route prefix. The Gateway authenticates the worker, enforces request-size limits and rate limits, resolves the registered worker identity, and obtains a short-lived Worker Assertion bound to the exact operation and scope.

Supported operations:

- `claim`: tenant and project are required; task ID may be omitted only for Ledger-controlled candidate discovery; a caller-supplied task ID, when present, is exact scope.
- `renew`: requires tenant, project, task, active Lease generation, and bounded renewal duration.
- `release`: requires tenant, project, task, and active Lease generation.
- `state`: reads the scoped execution projection only.
- `transition`: requires expected state/version, next state, active Lease generation, and validated evidence.

Unknown operations, unknown fields, malformed identifiers, unsupported states, invalid generations, expired credentials, and scope substitution fail closed. No operation accepts arbitrary URLs, arbitrary service names, or unrestricted proxy payloads.

## 4. Claim and Lease invariants

1. The Ledger alone chooses the Task and allocates a monotonically increasing `lease_generation`.
2. Every successful Claim response is bound to the authenticated worker, requested tenant/project, exact Task ID, claim operation ID, and a live Lease.
3. Candidate discovery does not allow the caller to choose a Task outside the authorized tenant/project scope.
4. Renewal and release require the current Lease generation; stale generations, including an old lease generation, are rejected by the Ledger.
5. A successful renewal must return the requested generation and a live expiry.
6. A successful state transition must return the requested next state and exactly one expected version increment.
7. Gateway responses are exact allowlisted projections. Unknown internal fields fail closed rather than being forwarded.
8. The immutable Task Admission Receipt remains Ledger-owned. The trusted Gateway may validate its integrity internally, but the external Claim response and state projection must not disclose the receipt, principal, membership, policy-decision, or grant-digest fields.
9. A response timeout is an unknown outcome. Clients reconcile against Ledger-owned state and idempotency identifiers; they do not assume the operation failed.
10. External side effects are not exactly-once merely because a Lease exists. Provider idempotency and ambiguous-ACK reconciliation must be specified separately.

## 5. State-transition restrictions

The Gateway may request only transitions explicitly permitted by the Ledger state machine. It must bind the request to expected state and version and validate the response against the requested transition.

Transition to `VERIFYING` is unavailable until an artifact-manifest verifier is implemented and independently validated. The Gateway must return a bounded fail-closed error; the Ledger must not create a Lease or execution-start record for a Task that cannot be verified.

## 6. Required adversarial tests

| ID | Adversarial case | Required result |
|---|---|---|
| EG-01 | Missing, invalid, expired, or revoked worker credential | Deny before Ledger mutation |
| EG-02 | Worker credential maps to another tenant/project | Deny; no cross-scope disclosure |
| EG-03 | Caller substitutes Task ID during claim | Deny or remain within Ledger-selected authorized scope |
| EG-04 | Claim replay with changed operation ID/body | Conflict or deny; no duplicate Lease |
| EG-05 | Stale Lease generation on renew/release/transition | Deny at Ledger commit boundary |
| EG-06 | Response Task ID differs from requested Task ID | Gateway fails closed |
| EG-07 | Claim response has missing/expired Lease | Gateway fails closed |
| EG-08 | Renewal returns a different generation | Gateway fails closed |
| EG-09 | Transition returns wrong state or version increment | Gateway fails closed |
| EG-10 | Internal Task includes an unknown field | Projection fails closed; field is not leaked |
| EG-11 | Admission Receipt or private authorization fields appear in external response | Test fails; no disclosure |
| EG-12 | Task is VERIFYING without an artifact verifier | No Lease, reservation, or execution-start record |
| EG-13 | Gateway receives oversized body or unsupported operation | Reject before Ledger operation |
| EG-14 | Gateway acknowledgement is lost after Ledger commit | Reconcile by canonical Ledger state and idempotency key |
| EG-15 | Executor attempts arbitrary service/API access | No generic proxy or unrestricted access path |

## 7. Internal hostile verification protocol

No independent human reviewer is assumed or required by this workflow. Before activation, record separate internal passes for:

1. Contract consistency and field ownership.
2. Adversarial falsification and counterexamples.
3. Tenant isolation, credential scope, replay, and secret exposure.
4. Concurrency, Lease expiry, ambiguous acknowledgements, and recovery.
5. Exact-SHA evidence reconciliation across source, tests, CI, and runtime inventory.

An unexecuted or failed pass remains UNKNOWN or DISPUTED. CI on one branch is not proof of cross-repository or deployed readiness.

## 8. Current evidence and limitations

PR #603 is the current combined Executor Gateway/Ledger source candidate. Its branch-only source and exact-head tests support a bounded Gateway design, but the PR remains Draft, open, unmerged, and undeployed. Exact-head CI, security scans, and hostile review must be rerun after every new commit. No live Cloudflare namespace, credential provisioning, Staging acceptance, or Production authority is established.

The previous `MASTER_BRAIN_TASK_ADMISSION_OPENCLAW_LEASE_CONTRACT_DRAFT_V0.md` is archived historical material only. Its adapter-specific controls are not current architecture, integration requirements, acceptance criteria, dependencies, blockers, or authorization.

## 9. Activation blockers

- Final approval of the identity issuer, principal model, tenant ownership, and revocation semantics.
- Independent admission signer governance, key custody, rotation, and revocation.
- Exact Task canonicalization and admission provenance.
- Exact-head tests and security scans on the integrated candidate.
- Runtime binding parity and isolated Staging failure tests.
- Provider idempotency and ambiguous-ACK reconciliation.
- Rollback and operational observability evidence.

Until these blockers are closed, the Gateway remains a branch-only candidate. Production authorization remains **NONE**.
