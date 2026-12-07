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

- Cross-repository capability registry and continuity records exist as draft artifacts on PR #606; they are evidence carriers, not runtime implementation. Latest audit head is `fdce5e3067f09d9715f34d5098327d6aad6ac52b`; Full History run `47794003064` failed closed on eight historical coordinates. The PR-diff scan found no leaks; the historic findings remain source/test/Git metadata on current review, not verified live credentials. No broad scanner exception is authorized.
- Chat-gpt PR #599 → #600 → #603 → #561 is an ancestry-aligned stacked candidate chain; #603 and #561 remain Open/Draft/unmerged.
- OpenClaw scope is reconciled on candidate branches under MB-DEC-009: optional/deferred, no active runtime. Removed bootstrap/install/watchdog assets remain a separate item-by-item restoration assessment, not a cancellation of the adapter capability.
- Chat-gpt PR #605 current exact head is `8cf79c819fac274dbcc10c9c0c3302b89032dd8f`. Latest change refactors the Lease-renewal receipt table declaration as a static SQL template without changing its schema constraints. Exact-head Connector CI `47791611969`, Gitleaks Allowlist Integrity `47791612444`, and Full History `47791612018` all pass. Staging smoke is skipped.
- Chat-gpt PR #608 remains at `a41ff5ddc838ec29b89312198a7066c3091adc9e`, recorded against stale base `971f5b0216756d11b21d512471659a5b764119fa`. Against current PR #605 head `8cf79c819fac274dbcc10c9c0c3302b89032dd8f` it is 77 ahead / 62 behind and diverged, with eight overlapping Ledger/test paths. The candidate omits the current-parent Lease-renewal chain across five boundaries: Worker assertion claims, TenantDirectory adapter, reservation persistence/handler, permit verifier, and Ledger schema-v26 atomic receipt consumption. Three previous CI assertion failures map to the missing Worker contract; one transition failure remains separately unresolved. Keep Draft; do not mechanically rebase or merge.
- Backend PR #2 and #19 remain Open/Draft; Backend main's PROJECT_STATE.md is a placeholder and capabilities.yml is not a full product inventory.
- Backend PR #20 is a design-only semantic-search proposal, one commit ahead of its recorded PR #19 base; the intervening #19 change is documentation-only.
- MCP Hub PR #58 and #55 remain Open/Draft. Hub #58 runtime types/tools now support keyword/hybrid only, but README/API-contract documentation still advertises semantic; Backend semantic mode remains HTTP 501. Preserve semantic as a required capability, not a delivered one.
- Backend BrainEntry still uses a shared service token without authenticated Tenant identity or database-enforced Tenant ownership/isolation.
- Completion Evidence code verifies issuer signature, scope and digest equality against the preflight request, but the inspected path does not fetch `source.locator`, rehash artifact bytes or record an independent verifier receipt. Artifact read-back and independent verification remain P0 acceptance gaps.
- PR #605 and #608 both use Ledger migration version 26 for different tables/guards: Lease-renewal receipts versus Admission keyset state. This is an order/prior-state-dependent P0 migration-identity collision; no migration has been run in this audit. A compatibility-aware reconciliation matrix is required.
- The sampled #608 test deltas add security cases rather than deleting the three reviewed scenarios; full remaining path/test review is still open.
- `task_submit` is authorized as shared service principal `service:shared-mcp-bearer`, not a verified per-human identity. It returns Intent acceptance only. Scheduler capacity is a single global queue capped at 5,000 active intents and at most 10 claims per minute; per-Tenant fairness is not established.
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
