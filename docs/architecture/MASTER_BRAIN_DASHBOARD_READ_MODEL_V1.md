# Master Brain Dashboard Read Model v1

> **Current scope decision — 2026-12-07 (MB-DEC-009):** OpenClaw is preserved as an optional, deferred runtime adapter; no active runtime is established and none is required for the current release candidate. The platform authority boundary remains the tenant-scoped Executor Gateway inside Chat-gpt, a bounded OrchestratorLedger consumer. Optional adapters must use the Gateway and shared Task/Identity/Capability/Lease/Result/Audit contracts without Ledger authority. See [Task Admission and Tenant-Scoped Executor Lease Contract Draft v1.0](MASTER_BRAIN_TASK_ADMISSION_EXECUTOR_LEASE_CONTRACT_DRAFT_V1.md). This remains a non-authorizing design/source candidate; Production authorization is NONE.


- Status: isolated implementation candidate
- Source snapshot: Chat-gpt@c17d5385a62d2d1ea3be7ff7577b52be7ffafb8b
- Evidence date: 2026-12-03
- Runtime writes: prohibited
- Production authorization: NONE

## 1. Purpose

Provide one coherent read-only view over the Master Brain architecture without collapsing the independent service repositories or transferring system-of-record authority to the UI.

The dashboard is a presentation/read-model client. It is not a second Backend, Ledger, MCP Hub, signer, Scheduler, or Executor Gateway.

## 2. Initial views

| View | Responsibility | Write authority |
|---|---|---|
| Command Center | Summarize architecture components and evidence classifications | None |
| Atomic Architecture | Show ownership, layers, dependencies, and trust boundaries | None |
| Intelligence Layer | Show intended cognition, model, and domain boundaries | None |
| Proof & Audit | Show contradiction/falsification lifecycle and outcome semantics | None |
| Engineering Operations | Show release gates, CI/source/runtime distinctions, and authorization | None |

## 3. Evidence state contract

Every displayed capability must have a stable component identifier, owning repository or service boundary, evidence reference and snapshot date, explicit state from the controlled vocabulary, and a human-readable limitation and next proof required.

Controlled states:

- IMPLEMENTED_SOURCE
- SOURCE_TEST_SUPPORTED
- NOT_ESTABLISHED
- NOT_PRESENT
- UNKNOWN
- NOT_AUTHORIZED

A green status must never be inferred from a source export, CI run, HTTP health response, valid signature, stale audit, or visual placeholder. The initial static client maps these states to visual labels but does not calculate runtime readiness.

## 4. Trust and ownership boundaries

The initial view preserves these independent owners:

- Master_Brain Backend: BrainEntry persistence and receiver-side idempotency.
- Master-Brain-MCP-Hub: typed MCP adapter and explicit observation tool.
- Chat-gpt Worker/Orchestrator: connector source and orchestration source; deployed Ledger/TenantDirectory authority is not established by the current inventory.
- Executor Gateway: tenant-scoped Chat-gpt boundary; bounded Ledger consumer, not a system of record.

Credentials, tenant identity, persistence, task admission, lease authority, and external side effects remain owned by their respective services. The dashboard must not proxy broad credentials or duplicate their write models.

## 5. Proof lifecycle

A claim is represented through hypothesis and scope, counter-evidence and alternatives, falsification test and expected discriminator, reconciliation with provenance preserved, and a decision record with explicit conditions that would change the outcome.

Outcome labels are SUPPORTED, DISPUTED, REJECTED, and UNKNOWN. Unknown is not success or failure.

## 6. Atomic delivery and release controls

- Each adapter is a separately testable unit.
- Each status has provenance and a freshness policy before being called live.
- UI code is read-only; no secrets are rendered or persisted.
- No dashboard action may merge, deploy, mutate Cloudflare, write Brain entries, create Tasks, claim Leases, or deliver Outbox events.
- Runtime connectivity requires an approved versioned identity/ownership contract and service-specific read-only authorization.
- Staging acceptance and Production approval are separate gates.

## 7. Identity and ownership design dependency

The proposed cross-system identity and ownership model is recorded in `MASTER_BRAIN_IDENTITY_OWNERSHIP_CONTRACT_DRAFT_V0.md`. It is explicitly not approved and does not authorize implementation, credential issuance, live adapters, or tenant exposure. The existing Hub-to-Backend shared service token and optional `source.user_id` metadata do not establish end-user identity or tenant isolation.

## 8. Known limitations

The current dashboard slice is a static, pinned evidence snapshot. It has no live service adapters, authentication, user/tenant isolation, real-time telemetry, or operational controls. Browser-level interaction, screen-reader, and cross-viewport acceptance remain pending and must be completed before the PR is marked ready. It must not be published as a live system-health dashboard until those capabilities are designed, implemented, and independently verified.

## 9. Acceptance criteria for this slice

- All five views are navigable and responsive.
- Every module displays owner, evidence reference, state, and next proof.
- Search filters modules without mutating source data.
- Unknown and unestablished states remain distinct from success.
- Production authorization is visibly NONE.
- Tests assert provenance, status vocabulary, filtering, and module completeness.
- No external API or credential is required to render the page.
