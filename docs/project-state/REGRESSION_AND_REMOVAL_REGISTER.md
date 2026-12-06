# Master Brain Regression and Removal Register

- Document ID: MB-REG-001
- Version: 1.0.0-draft
- Snapshot date: 2026-12-07

| Finding ID | Capability | Affected change | Evidence | Severity | State | Required action |
|---|---|---|---|---|---|---|
| MB-REG-001 | OpenClaw architecture documentation | Chat-gpt PR #603 | Deletes openclaw/OPENCLAW_ARCHITECTURE.md from baseline main | HIGH | CONFIRMED_REMOVAL | Restore or replace with an owner-approved compatible adapter architecture; do not merge exclusion without approval |
| MB-REG-002 | OpenClaw bootstrap/install/watchdog assets | Chat-gpt PR #603 | Deletes .devcontainer/bootstrap-openclaw.sh, devcontainer.json, install-openclaw.sh, keep-openclaw-alive.sh, start-openclaw-gateway.sh | HIGH | CONFIRMED_REMOVAL | Determine intended status of each asset; preserve required Windows/local runtime and Codespaces bootstrap paths separately; test before restoration |
| MB-REG-003 | External runtime integration acceptance | Chat-gpt PR #561 and PR #584 | PR descriptions state external runtimes excluded; dashboard assertions treat OpenClaw absence as expected | CRITICAL | DISPUTED_WITH_OWNER_BASELINE | Replace exclusion with optional adapter compatibility; retain internal Executor and Ledger authority |
| MB-REG-004 | Semantic search | MCP Hub PR #58 / Backend candidate | Hub exposes keyword/hybrid; Backend semantic endpoint reports SEMANTIC_SEARCH_UNAVAILABLE; docs retain semantic wording | HIGH | DISPUTED / NOT_ESTABLISHED | Implement semantic retrieval behind existing protected contract if feasible; otherwise present evidence and seek explicit owner decision before changing contract |
| MB-REG-005 | Strategic Intelligence and multi-model routing | Current Cloud Agent / platform candidates | Cloud Agent is a bounded single-model read-only assistant; no complete routing service established | HIGH | OMITTED_FROM_IMPLEMENTED_SCOPE | Add decomposition, specialist/model/tool routing, budget/fallback and evidence contracts as explicit capability work |
| MB-REG-006 | Federated Memory & Knowledge | Backend + MCP Hub | BrainEntry API and MCP memory tools exist as candidates; cross-domain federation and governance not established | HIGH | PARTIAL | Preserve local memory capability; define federated identity, namespace, provenance, synchronization and conflict resolution |
| MB-REG-007 | Claim Graph and Contradiction Engine | Current proof/audit/dashboard work | Static read model and formal docs do not establish operational claim ingestion/refutation/reconciliation | HIGH | NOT_ESTABLISHED | Add claim lifecycle, provenance, counter-evidence, falsification tests and disputed/unknown outcomes |
| MB-REG-008 | Domain Islands | Backend agent/playbook assets | Existing templates do not establish requested general, industrial, economics/markets, accounting domain islands | HIGH | NOT_ESTABLISHED | Define domain ownership, contracts, evidence policy, specialist tools, evaluations and E2E journeys |
| MB-REG-009 | Cross-session project continuity | All repositories / ChatGPT workflow | No complete canonical state/checkpoint/recovery protocol previously established in audited source | HIGH | NEW_REQUIREMENT_IMPLEMENTATION | Maintain versioned state, decision, evidence, capability, regression and checkpoint records; bootstrap every new chat from them |

| MB-REG-010 | OpenClaw architecture and acceptance criteria | Chat-gpt PR #561 and PR #584 | PR #561 dashboard/tests explicitly assert no OpenClaw module, externalAgentRuntime="excluded", and "no external runtime"; PR #584 states OpenClaw removed from requirements and dependency graph | CRITICAL | DIRECT_CONTRADICTION_OF_OWNER_REQUIREMENT | Restore adapter compatibility in architecture/read-model/tests; keep Executor Gateway and Ledger as authority; obtain no new scope reduction |
| MB-REG-011 | Historical OpenClaw contract material | Chat-gpt PR #561 | Dashboard evidence-refresh, hostile-review, identity/ownership, and OpenClaw lease-contract docs are rewritten with historical-only/superseded notices | HIGH | SCOPE_RECLASSIFICATION | Preserve historical provenance, but add a current owner-approved adapter contract; do not erase old evidence |

## Classification rules

- CONFIRMED_REMOVAL means the exact diff removes a tracked file or code path; it does not prove a separate installed runtime has been deleted.
- DISPUTED means the PR conflicts with an owner-approved requirement or another authoritative source.
- NOT_ESTABLISHED means no sufficient implementation or operational evidence was found.
- OMITTED_FROM_IMPLEMENTED_SCOPE means the candidate architecture does not currently implement the requirement; it does not mean the requirement is canceled.
- No finding may be closed solely because a PR is merged or CI passes. Closure requires a pinned fix, regression test, and evidence that the intended capability remains available.
