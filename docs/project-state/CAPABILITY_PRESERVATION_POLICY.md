# Capability Preservation and Restoration Policy

- Document ID: MB-POL-CAP-001
- Version: 1.0.0-draft
- Status: Binding project execution rule, pending owner review of repository artifact
- Effective snapshot: 2026-12-07

## Governing rule

The approved Master Brain capability baseline must be preserved across branches, refactors, integrations, and repository boundaries. A current PR, implementation gap, test limitation, or temporary architecture decision cannot silently redefine product scope.

## Prohibited changes without explicit owner approval

- Deleting a capability, runtime, domain island, adapter, user workflow, or documented acceptance requirement.
- Excluding a previously accepted runtime or integration from architecture, dependency graphs, or acceptance criteria.
- Replacing a capability with a narrower mock, static dashboard tile, documentation-only placeholder, or reduced contract while presenting it as equivalent.
- Removing a domain, model/tool route, memory pathway, evidence type, contradiction state, audit trail, rollback path, or client surface.
- Renaming or restructuring in a way that breaks compatibility, discoverability, persistence, or user workflows.
- Downgrading an operational requirement to "out of scope" solely to make a PR pass.

## Required removal/change procedure

Every proposed removal or material change must include:
1. Stable capability ID and original source of requirement.
2. Exact affected repository, branch, base/head SHA, paths, and diff.
3. User-visible and system-level impact.
4. Dependencies, consumers, data migration, compatibility, security, and recovery implications.
5. Evidence for the proposed change and counter-evidence.
6. Alternatives, including preservation or adapter-based compatibility.
7. Explicit owner approval recorded in DECISION_LEDGER.md before implementation/merge.

Without these elements, classify the change as DISPUTED and block integration.

## Capability status vocabulary

- REQUIRED: approved requirement, regardless of implementation status.
- IMPLEMENTED_SOURCE: relevant source exists.
- SOURCE_TEST_SUPPORTED: source and focused tests support the behavior on a pinned SHA.
- OPERATIONALLY_VERIFIED: controlled runtime/end-to-end evidence proves behavior.
- PARTIAL: only a bounded subset is supported.
- NOT_ESTABLISHED: evidence is insufficient.
- DISPUTED: source/PR scope conflicts with approved requirement.
- REMOVAL_PROPOSED: explicit proposal exists; not approved.
- REMOVED_WITH_APPROVAL: owner-approved removal with migration and audit evidence.

Never infer REQUIRED = implemented. Never infer NOT_ESTABLISHED = unwanted. Never infer a green CI = operationally verified.

## Required audit dimensions

For each capability, inspect:
- requirement origin and original architecture decision;
- source files and exact commit history;
- branch/PR additions, modifications, deletions and test assertions;
- API/schema/contract references and downstream consumers;
- focused tests, integration tests, security tests and workflow job-level outcomes;
- runtime/deployment evidence, observable output and read-back;
- migration, rollback, recovery and backwards compatibility.

## Preserved architecture requirements

At minimum, explicitly track Supreme Command Core, Strategic Intelligence & Cognition, Mission Orchestrator, Proof & Falsification, Independent Evaluation/Red Team, Federated Domain Islands, AI Models/Agents/Tools, Federated Memory & Knowledge, Evidence Ledger, Claim Graph, Contradiction Engine, Security/Governance/Audit, Cost/Quota controls, Recovery/Rollback, Runtime/Execution/Client Access, and OpenClaw adapter compatibility.

## Hostile review questions

- What capability becomes impossible if this change is accepted?
- Which user journey, consumer, data type, contract, or integration breaks?
- Does a test assert absence where the product requirement expects presence?
- Is a runtime being removed because it is genuinely redundant, or merely because the current PR did not implement its adapter?
- Does the change convert a missing implementation into an "out of scope" declaration?
- Can the same outcome be achieved by a compatible adapter or staged implementation instead of deletion?
- What falsifying evidence would prove the preservation claim wrong?
