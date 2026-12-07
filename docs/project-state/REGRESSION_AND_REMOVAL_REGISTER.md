# Master Brain Regression and Removal Register

- Document ID: MB-REG-001
- Version: 1.0.0-draft
- Snapshot date: 2026-12-07

| Finding ID | Capability | Affected change | Evidence | Severity | State | Required action |
|---|---|---|---|---|---|---|
| MB-REG-001 | OpenClaw architecture documentation | Chat-gpt PR #603 | Deletes openclaw/OPENCLAW_ARCHITECTURE.md from baseline main; MB-DEC-009 preserves the optional adapter scope | HIGH | CONFIRMED_REMOVAL; SCOPE PRESERVED | Preserve the owner-approved optional adapter contract in the capability registry. Do not automatically restore the deleted file; replace or restore it only if the existing runtime-neutral architecture fails to preserve the required adapter boundary. |
| MB-REG-002 | OpenClaw bootstrap/install/watchdog assets | Chat-gpt PR #603 | Deletes .devcontainer/bootstrap-openclaw.sh, devcontainer.json, install-openclaw.sh, keep-openclaw-alive.sh, start-openclaw-gateway.sh | HIGH | CONFIRMED_REMOVAL; RESTORATION NOT_DECIDED | Assess each asset independently for platform need, security, credential handling, lifecycle and tests. Do not blanket-restore setup/watchdog files. The core product must remain usable without OpenClaw. |
| MB-REG-003 | OpenClaw optional adapter architecture scope | Chat-gpt PR #603, #561 and #584 | PR #603 cross-repo boundary docs now preserve optional/deferred adapter scope; PR #561 dashboard includes an inactive OpenClaw adapter module and updated contract/tests; PR #584 design/plan/evidence notices now preserve MB-DEC-009 | HIGH | SCOPE_RECONCILED_ON_CANDIDATE_BRANCHES; PR603_SECURITY_GREEN; PR561_DASHBOARD_AND_SECURITY_GREEN; PR584_SECURITY_GREEN | Keep all PRs Draft/unmerged until final exact-head checks and hostile review pass. Preserve the inactive deployment profile and optional adapter boundary; do not restore bootstrap/watchdog assets or activate a runtime. |
| MB-REG-004 | Semantic search | MCP Hub PR #58 / Backend candidate | Hub exposes keyword/hybrid; Backend semantic endpoint reports SEMANTIC_SEARCH_UNAVAILABLE; docs retain semantic wording | HIGH | DISPUTED / NOT_ESTABLISHED | Implement semantic retrieval behind existing protected contract if feasible; otherwise present evidence and seek explicit owner decision before changing contract |
| MB-REG-005 | Strategic Intelligence and multi-model routing | Current Cloud Agent / platform candidates | Cloud Agent is a bounded single-model read-only assistant; no complete routing service established | HIGH | OMITTED_FROM_IMPLEMENTED_SCOPE | Add decomposition, specialist/model/tool routing, budget/fallback and evidence contracts as explicit capability work |
| MB-REG-006 | Federated Memory & Knowledge | Backend + MCP Hub | BrainEntry API and MCP memory tools exist as candidates; cross-domain federation and governance not established | HIGH | PARTIAL | Preserve local memory capability; define federated identity, namespace, provenance, synchronization and conflict resolution |
| MB-REG-007 | Claim Graph and Contradiction Engine | Current proof/audit/dashboard work | Static read model and formal docs do not establish operational claim ingestion/refutation/reconciliation | HIGH | NOT_ESTABLISHED | Add claim lifecycle, provenance, counter-evidence, falsification tests and disputed/unknown outcomes |
| MB-REG-008 | Domain Islands | Backend agent/playbook assets | Existing templates do not establish requested general, industrial, economics/markets, accounting domain islands | HIGH | NOT_ESTABLISHED | Define domain ownership, contracts, evidence policy, specialist tools, evaluations and E2E journeys |
| MB-REG-009 | Cross-session project continuity | All repositories / ChatGPT workflow | No complete canonical state/checkpoint/recovery protocol previously established in audited source | HIGH | NEW_REQUIREMENT_IMPLEMENTATION | Maintain versioned state, decision, evidence, capability, regression and checkpoint records; bootstrap every new chat from them |
| MB-REG-010 | OpenClaw architecture and acceptance criteria | Chat-gpt PR #561 and PR #584 | PR #561 now models `externalAgentRuntime="optional-deferred"`, `runtimeProfile="no-active-openclaw"`, a not-established optional adapter card, and MB-DEC-009 assertions; PR #584 design/plan/evidence notices now preserve optional/deferred scope | HIGH | SCOPE_RECONCILED_ON_CANDIDATE_BRANCHES; PR603_SECURITY_GREEN; PR561_DASHBOARD_AND_SECURITY_GREEN; PR584_SECURITY_GREEN | Keep the current deployment profile inactive while retaining the optional architecture capability. Confirm PR #561 latest exact-head Full History rerun and PR #584 metadata-exception scan; preserve Ledger authority and no-activation boundary. |
| MB-REG-011 | Historical OpenClaw contract material | Chat-gpt PR #561 | Dashboard evidence-refresh, hostile-review, identity/ownership, and OpenClaw lease-contract docs are rewritten with historical-only/superseded notices | HIGH | SCOPE_RECLASSIFICATION | Preserve historical provenance and reconcile the current optional adapter contract; do not erase old evidence |

| MB-REG-012 | TenantDirectory-to-Brain API identity bridge | Chat-gpt TenantDirectory/Worker, Backend PR #19, MCP Hub PR #58 | TenantDirectory exists and is code-wired for `create_change_pr`, but Worker maps one shared MCP bearer to `service:shared-mcp-bearer`; OAuth `/authorize` scaffold returns 503 and is not wired; Hub uses one process-wide Backend API key; Backend BrainEntry routes have no tenant identity context. | CRITICAL | NOT_ESTABLISHED / RELEASE_BLOCKING_FOR_MULTI_TENANT | Reuse the existing TenantDirectory; complete trusted human/service authentication, request-bound signed assertion propagation and Backend verification, then tenant-scope every BrainEntry operation and DB row. Preserve single-tenant compatibility only as an explicit profile; do not duplicate tenant registry or trust client metadata. |

## Classification rules

- CONFIRMED_REMOVAL means the exact diff removes a tracked file or code path; it does not prove a separate installed runtime has been deleted.
- DISPUTED means the PR conflicts with an owner-approved requirement or another authoritative source.
- NOT_ESTABLISHED means no sufficient implementation or operational evidence was found.
- OMITTED_FROM_IMPLEMENTED_SCOPE means the candidate architecture does not currently implement the requirement; it does not mean the requirement is canceled.
- No finding may be closed solely because a PR is merged or CI passes. Closure requires a pinned fix, regression test, and evidence that the intended capability remains available.


## 2026-12-07 owner decision refinement — MB-DEC-009

OpenClaw is preserved as an optional runtime adapter but deferred from the critical path. The owner removed it from immediate use because reliable access had not been achieved. Therefore:
- The absence of an active OpenClaw runtime in the current deployment profile is not a regression by itself.
- Permanent exclusion of the optional adapter capability from architecture, registry, or product scope remains a scope regression.
- Deleted setup/bootstrap/watchdog files are confirmed historical removals, but restoration is not automatically required; assess each asset separately.
- OpenClaw operational state remains NOT_ESTABLISHED. No claim of successful access, installation, connection, or execution is permitted.
- Core Master Brain must remain usable without OpenClaw; internal Executor Gateway and Ledger remain authoritative.
