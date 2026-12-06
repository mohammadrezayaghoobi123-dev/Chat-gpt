# Master Brain Evidence Ledger

- Document ID: MB-EVID-001
- Version: 1.0.0-draft
- Snapshot date: 2026-12-07

| Evidence ID | Repository / artifact | Exact ref | Observation | Scope and limitation | State |
|---|---|---|---|---|---|
| MB-EV-001 | Chat-gpt main tree | c17d5385a62d2d1ea3be7ff7577b52be7ffafb8b | Contains OpenClaw architecture and bootstrap assets | Presence in main does not prove a running runtime | SOURCE_PRESENT |
| MB-EV-002 | Chat-gpt PR #603 | a74f12f7103406afead5cb3bde10dbcc791efc61 | Deletes openclaw/OPENCLAW_ARCHITECTURE.md and multiple .devcontainer OpenClaw bootstrap/install/watchdog files | Does not prove every local OpenClaw installation or external binary is removed | REMOVAL_CONFIRMED_IN_DIFF |
| MB-EV-003 | Chat-gpt PR #561 | bb1a29871af461e1e9e0042fad68083b79a60850 | PR body and dashboard assertions exclude external runtime/OpenClaw from current architecture | Static dashboard CI does not prove a runtime integration | SCOPE_CONFLICT — refined by MB-DEC-009 |
| MB-EV-004 | Chat-gpt PR #606 | 3279197ec484f247db5e4dc490f49fcbcd9638a3 | Source-pinned cross-repository capability registry already exists | Draft registry; not merged or a release approval | DRAFT_ARTIFACT |
| MB-EV-005 | Backend main PROJECT_STATE.md | 489d086d38f46165084c7c6b5bf918be83f9fa0a | File is an unfilled template | Not a canonical project status record | PLACEHOLDER |
| MB-EV-006 | Backend main capabilities.yml | 489d086d38f46165084c7c6b5bf918be83f9fa0a | Defines policy_enforcement and template_provision | Backend-local schema; not full cross-repository product registry | PARTIAL |
| MB-EV-007 | MCP Hub PR #58 | 76cce4d93e160a5c052b4a3106bc4616d10eb2e3 | Keyword/hybrid candidate path and Backend semantic-unavailable response | Semantic retrieval not established; contract mismatch remains disputed | DISPUTED |
| MB-EV-008 | Chat-gpt PR chain #599/#600/#603/#561 | exact heads recorded in capability registry | Stacked dependency chain | Must validate exact base/head SHAs before integration | STACKED_DRAFTS |
| MB-EV-009 | PR #606 branch checkpoint | 82427e74b634ee4f1ea23a2e31dcbce4a9f517bb | Eight documentation files read back; PR head/base and changed-file list verified | Documentation integrity only; Full History Secret Scan run 47714121976 was still in progress at checkpoint time | VERIFIED_READBACK / SCAN_PENDING |
| MB-EV-010 | Chat-gpt PR #561 dashboard tests | feature/master-brain-atomic-dashboard-v1 @ bb1a29871af461e1e9e0042fad68083b79a60850; test blob e101a920003c1433d5e5559c7802919a168a8299 | Lines 59, 71–79, 83 assert OpenClaw filter is empty, no OpenClaw module, externalAgentRuntime="excluded", "no external runtime", and absence of OpenClaw executor wording | Direct test-level architecture exclusion; interpretation refined by MB-DEC-009 | SCOPE_CONFLICT_REQUIRES_PROFILE_SCOPING |
| MB-EV-011 | Chat-gpt PR #584 Atomic Integration v2 | integration/atomic-integration-v2-20261205 @ e3cbf9f3011aadb052df4570c84a2ec501351dce | PR body and design document state OpenClaw removed from architecture, integration requirements, acceptance criteria and dependency graph | Draft design candidate; no approval should be inferred from its existence | SCOPE_CONFLICT_REQUIRES_PROFILE_SCOPING |
| MB-EV-012 | Owner decision MB-DEC-009 | ChatGPT owner confirmation, 2026-12-07; committed as 1b114ad83d2daa48a1d411ceae7c223fe641836e and indexed in DECISION_LEDGER.md | OpenClaw was removed because access/use had not been achieved; owner approves it as an optional runtime, deferred from the critical path | Decision changes prioritization and architecture interpretation; it does not prove runtime availability or authorize restoration of every deleted setup file | OWNER_APPROVED_OPTIONAL_DEFERRED |
| MB-EV-013 | Chat-gpt Full History Secret Scan | run 47714360396; commit 880522e7f9fb32794d6d853b7d0096924c61adda; job 146287144926 | Gitleaks scanned 7,341 commits / ~22.25 MB and reported six historical findings: three synthetic scheduler test identifiers at lines 118/160/181 and three generic-api-key matches in test allowlist metadata at lines 259–261 | Workflow failed closed. Matches appear test-related from inspected context, but no clean scan may be claimed until exact findings are safely triaged and rescanned | FAILED_CLOSED / TRIAGE_REQUIRED |
| MB-EV-014 | Chat-gpt PR #606 decision update | branch audit/master-brain-capability-registry-v1-20261207; decision doc commit 1b114ad83d2daa48a1d411ceae7c223fe641836e; decision ledger commit 0580efd9680313e73342813afa238401fdcc007d; checkpoint commit 7f730cbba40e7e78ff792d83e584bd317498e56f | Added optional-runtime decision, indexed decision, and updated checkpoint | Documentation-only branch updates; current PR head must be refreshed and read back before further action | COMMITTED_PENDING_HEAD_REFRESH |

## Evidence acceptance rules

- Every CI result must include workflow run ID, exact tested SHA, job-level conclusion, and skipped jobs.
- Every source claim must include repository, path, and immutable commit SHA.
- Runtime claims require environment, timestamp, identity/scope, request/action, observable result, persistence/read-back, and negative/recovery behavior.
- Screenshots, dashboard tiles, PR descriptions, branch names, and green workflow summaries are not sufficient operational proof by themselves.
- If evidence is stale or contradictory, mark it STALE or DISPUTED; do not silently update conclusions.
