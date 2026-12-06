# Master Brain — Canonical Project State

- Document ID: MB-STATE-001
- Version: 1.0.0-draft
- Snapshot date: 2026-12-07
- Status: Active engineering baseline; not a release approval
- Authority: Repository owner decisions + source-pinned evidence
- Production authorization: NONE

## Project identity

Master Brain is a federated intelligence and execution system. It combines strategic intelligence, multi-model and specialist routing, domain islands, memory/knowledge, evidence-led reasoning, adversarial evaluation, governed execution, and multi-client access. The established architecture is the baseline to preserve and implement; current PR scope is not permission to redesign or reduce it.

## Repository map

| Repository | Role | Current audited main SHA |
|---|---|---|
| mohammadrezayaghoobi123-dev/Chat-gpt | Platform orchestration, TenantDirectory, Ledger, admission, Executor Gateway candidate, Cloud Agent, Dashboard, OpenClaw assets | c17d5385a62d2d1ea3be7ff7577b52be7ffafb8b |
| mohammadrezayaghoobi123-dev/Master_Brain | Backend, BrainEntry/memory API, governance and capability definitions | 489d086d38f46165084c7b6c5bf918be83f9fa0a |
| mohammadrezayaghoobi123-dev/Master-Brain-MCP-Hub | MCP adapter and Auto-Memory tools | 07c0a5c392a50fbd1b4adde93be033f406e76243 |

## Established architecture baseline

1. Supreme Command Core.
2. Strategic Intelligence & Cognition layer.
3. Mission Orchestrator.
4. Proof & Falsification / contradiction evaluation.
5. Independent Evaluation and Red Team.
6. Federated Domain Islands (general, industrial, economics/markets, accounting, and future domains).
7. AI models, agents, tools, and specialist routing.
8. Federated Memory & Knowledge.
9. Evidence Ledger and Claim Graph.
10. Contradiction Engine.
11. Security, Governance, Audit, cost controls and rollback.
12. Runtime, Execution, and client access, including OpenClaw as a preserved optional local/external runtime adapter behind shared contracts.

This list is a preservation baseline, not a claim that all capabilities are implemented or operational.

## Current verified project position

- Cross-repository capability registry exists as a draft in PR #606.
- PR #599 → #600 → #603 → #561 is a stacked candidate chain, not four independent merge candidates.
- PR #603 and #561 contain an OpenClaw/external-runtime exclusion conflict with the preserved architecture baseline.
- Backend PR #2 and #19 remain open drafts; Backend main's PROJECT_STATE.md is a placeholder and capabilities.yml is not a full product inventory.
- MCP Hub PR #58 and #55 remain open drafts. Semantic search is disputed/unavailable in the candidate backend path; do not silently narrow the intended capability.
- PR #5 and #12–17 in MCP Hub remain read-only and outside the current write scope.
- No complete end-to-end Master Brain workflow or Production readiness is established by this snapshot.

## Hard constraints

- Work atomically on isolated branches and pin every claim to exact repository and commit SHA.
- Do not modify Main, Production, live resources, secrets, or protected API/data contracts without the required explicit authorization.
- Do not merge a PR merely because its CI is green or because it is a parent in a stack.
- Preserve unknown/disputed states; absence of evidence is not proof of failure or success.
- Do not delete, exclude, rename incompatibly, or materially simplify an approved capability without a documented impact analysis and explicit owner approval.
- Keep software artifacts in English. Communicate project status to the owner in Persian.
- Hostile review is mandatory; independent human review is not a prerequisite.
- Use SentinelX first for local Windows/OpenClaw operations; reserve Desktop Commander for essential tasks.

## Current stage

Stage 0 — cross-repository truth baseline, capability preservation, regression audit, and continuity infrastructure.

## Next safe actions

1. Complete capability and removal audit across source, PRs, tests, and exact-head workflow evidence.
2. Reconcile OpenClaw and semantic-search conflicts without modifying protected contracts.
3. Establish canonical continuity/checkpoint records.
4. Propose atomic repairs on isolated branches with tests and hostile review.
5. Integrate only after exact-SHA cross-repository verification and controlled end-to-end evidence.

## Update rule

Update this file only when a material state transition is backed by evidence. Record the exact SHA, action, result, limitations, and next safe action in EXECUTION_CHECKPOINT.md and EVIDENCE_LEDGER.md.


## Owner decision MB-DEC-009 — OpenClaw optional and deferred

OpenClaw is preserved as an optional local/external runtime adapter, but it is removed from the critical path because reliable access and use have not yet been achieved. Master Brain core operation must not depend on OpenClaw. Operational state remains NOT_ESTABLISHED. Alternative compatible runtime adapters remain allowed. The internal Executor Gateway and Orchestrator Ledger retain all Task/Lease/admission/settlement authority. See `OPENCLAW_OPTIONAL_RUNTIME_DECISION.md`. This is a prioritization decision, not a cancellation of the capability and not an instruction to restore every deleted bootstrap/watchdog asset.
