# Owner Decision Addendum — OpenClaw Optional Runtime

- Decision ID: MB-DEC-009
- Date: 2026-12-07
- Status: APPROVED BY OWNER
- Applies to: Chat-gpt, Master_Brain, Master-Brain-MCP-Hub architecture and capability registry
- Scope: Architecture and prioritization only; no runtime implementation or deployment approval

## Decision

OpenClaw is removed from the critical path for completing Master Brain, because the owner has not yet been able to access and use it reliably. This is a prioritization and operational-availability decision, not cancellation of the capability.

The following rules are binding:

1. OpenClaw remains a preserved OPTIONAL local/external runtime adapter in the target architecture and capability registry.
2. Master Brain must not require OpenClaw to install, start, or remain available for core product operation.
3. Other compatible runtime adapters may be used without redesigning the core.
4. OpenClaw activation is deferred until access and runtime behavior can be verified; its operational state remains NOT_ESTABLISHED.
5. The internal Executor Gateway and Orchestrator Ledger remain authoritative for Task, Lease, admission, fencing, settlement, and audit state. OpenClaw receives no Ledger authority.
6. The adapter boundary must use the shared Task, Identity, Capability, Lease, Result, and Audit contracts, subject to future contract review and tests.
7. PRs may describe the current deployment profile as having no active OpenClaw runtime, but must not encode a permanent architecture-wide exclusion or delete the optional adapter capability from product scope.
8. No restoration of bootstrap scripts, watchdogs, or local installation assets is authorized merely by this decision. Those assets require separate need, threat, platform, and test assessment.

## Reclassification

- Architecture scope: PRESERVED_OPTIONAL
- Delivery priority: DEFERRED
- Operational availability: NOT_ESTABLISHED
- PR #603 / #561 exclusion assertions: CONFLICT_WITH_APPROVED_OPTIONAL_ADAPTER_SCOPE where they imply permanent architectural exclusion; deployment-profile assertions may remain if explicitly scoped.
- Deletion of setup/watchdog files: historical source removal confirmed; restoration is not automatically required.

## Acceptance criteria for future activation

- Adapter conforms to the approved shared contracts.
- No direct mutation of Ledger-owned state.
- Least-privilege identity and credential lifecycle are tested.
- Lease expiry, fencing, cancellation, timeout, retry, duplicate delivery, crash recovery, and UNKNOWN reconciliation are adversarially tested.
- Results are persisted, read back, independently verified, and linked to audit evidence.
- Core Master Brain workflows remain functional when OpenClaw is absent or unavailable.

## Boundaries

This decision does not authorize changes to Main, Production, protected API/data contracts, secrets, or live infrastructure. It does not claim OpenClaw is currently accessible, installed, connected, or operational.
