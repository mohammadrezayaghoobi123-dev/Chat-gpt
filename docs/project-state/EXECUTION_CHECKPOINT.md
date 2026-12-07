# Master Brain Execution Checkpoint

- Document ID: MB-EXEC-001
- Version: 1.0.0-draft
- Snapshot date: 2026-12-07
- Status: Stage 0 in progress

## Last verified checkpoint

- Read current GitHub repository metadata and open PR lists for Chat-gpt, Master_Brain, and Master-Brain-MCP-Hub.
- Confirmed Chat-gpt main SHA: c17d5385a62d2d1ea3be7ff7577b52be7ffafb8b.
- Confirmed Backend main SHA: 489d086d38f46165084c7b6c5bf918be83f9fa0a.
- Confirmed MCP Hub main SHA: 07c0a5c392a50fbd1b4adde93be033f406e76243.
- Confirmed PR #606 exists as a documentation-only draft capability registry branch.
- Confirmed PR #603 deletes OpenClaw architecture and bootstrap assets; PR #561 explicitly excludes external runtimes.
- Confirmed Backend main PROJECT_STATE.md is a placeholder and capabilities.yml contains only two active capability definitions.
- No repository write, merge, Main mutation, Production action, or deployment has been performed by this checkpoint.

## Verification boundary — 2026-12-07

- Registry branch snapshot before this checkpoint update: `82427e74b634ee4f1ea23a2e31dcbce4a9f517bb`.
- PR #606 head/base verified through GitHub API: head `82427e74b634ee4f1ea23a2e31dcbce4a9f517bb`, base main `c17d5385a62d2d1ea3be7ff7577b52be7ffafb8b`.
- PR changed-file API confirms exactly eight documentation files: one capability registry and seven project-state/continuity artifacts.
- All eight files were fetched back from the PR branch and their contents verified.
- Full History Secret Scan run `47714121976` started on head `82427e74b634ee4f1ea23a2e31dcbce4a9f517bb`; at checkpoint time it was IN_PROGRESS. No PASS is claimed.
- Documentation read-back is verified; no runtime tests or end-to-end operational verification are implied.

## Subsequent hostile-review findings

- PR #561 dashboard test blob `e101a920003c1433d5e5559c7802919a168a8299` asserts OpenClaw search returns no module, no OpenClaw module exists, externalAgentRuntime is `excluded`, and the Executor Gateway boundary says no external runtime (test lines 59, 71–79, 83).
- PR #561 rewrites earlier OpenClaw references in evidence/contract documents as historical-only or superseded.
- PR #584 independently repeats the OpenClaw exclusion in its PR description and Atomic Integration v2 design.
- These assertions must now be interpreted against owner decision MB-DEC-009: no active OpenClaw runtime is required in the current deployment profile, but permanent architecture-wide exclusion is not allowed.
- PR #603 deletion of architecture/bootstrap/watchdog files is confirmed in its diff; this does not create an obligation to restore every setup asset. Asset restoration requires separate platform-specific need and tests.
- OpenClaw remains optional and deferred from the critical path. Its operational state is NOT_ESTABLISHED. The internal Executor Gateway and Ledger remain authoritative.
- No application code has been changed to implement or activate the OpenClaw adapter.

## Full-history security scan and hostile triage — 2026-12-07

- Initial Full History Secret Scan run `47714360396` on commit `880522e7f9fb32794d6d853b7d0096924c61adda` failed closed with six historical findings.
- Exact-head rescan run `47716544268`, job `146294073173`, on PR merge ref for head `5e8bf0bae676d2651ac78d9b63032aa04c7a03c4`: FAILED closed; 7,352 commits / approximately 22.27 MB scanned. A later exact-head PR #606 scan run `47718629249` on head `3f6b13774e70746af33ffac6b44e24909c0a5ef0` also failed closed after scanning 7,370 commits, with the same six inherited historical findings.
- Three findings point to synthetic scheduler idempotency identifiers in `cloud-engineering-connector/test/platform-admission-scheduler.test.js` at lines 118, 160 and 181.
- Three findings point to pinned historical commit-SHA/path metadata in `security/tests/test_gitleaks_allowlist_integrity.py` at lines 259–261.
- The two source commits `da274eb8...` and `b5715086...` are ancestors of base main `c17d5385...` (GitHub compare shows main is respectively 319 and 481 commits ahead). Base main has the same 32-entry `.gitleaks.toml` and validator expectation; therefore the failed baseline predates PR #606 and is not introduced by its documentation changes.
- The six findings are provisionally classified as non-credential test/metadata candidates from source context. The workflow intentionally redacts the exact matched token, so exact match identity is not independently proven. Do not call the scan clean, change allowlists, or weaken scanner policy without a separate exact-match proof and hostile review.
- Merge-resolution scan completed: 202 merges covered, 201 eligible, zero unscanned. This does not override the failed full-history baseline.

## Current authorized documentation changes

- Added `docs/project-state/OPENCLAW_OPTIONAL_RUNTIME_DECISION.md`, decision MB-DEC-009.
- Updated `docs/project-state/DECISION_LEDGER.md` to record MB-DEC-009.
- These are documentation-only commits on the existing PR #606 branch. Main, Production, protected contracts, secrets, and deployments remain untouched.
- Decision, continuity, search-capability reconciliation, OpenClaw scope reconciliation, and security-triage evidence were committed on the same PR #606 branch. The branch head before this checkpoint refresh was `9d2dfc56a8e43b126fa56892ce0a932efefe0133`, with base `c17d5385a62d2d1ea3be7ff7577b52be7ffafb8b`; the PR still changes nine documentation files only.


## Auto-Memory and Brain authority audit — 2026-12-07

- Hub PR #58 source exposes `brain_observe`, but ingestion is explicit: MCP stdio cannot passively observe conversation content; a caller/hook must provide request and response. No real client hook or live ingestion journey is proven.
- Importance analysis requires `ANTHROPIC_API_KEY`. SQLite dedup is durable; non-production can fall back to process-local memory with no cross-process/restart dedup. Production requires SQLite and an absolute DB path. Session counters and `auto_memory_config` are process-local.
- Two-phase dedup includes UNKNOWN quarantine and operator resolution in source/tests, but no operational reconciliation has been demonstrated.
- Hub `BrainClient.delete()` exists, but the MCP tool registry and handler switch do not expose `brain_delete`; Backend has a DELETE route. Record as adapter-surface gap pending product-scope confirmation, not as approved removal.
- Backend PR #19 adds auth-failure and rate-limit audit events only. The Brain API still has a shared Bearer token; optional `source.user_id` is caller metadata. Backend `infra/migrations/002_brain_entries_contract.sql` defines `brain_entries` without a `tenant_id` column; search/recent/stats/delete routes do not enforce tenant-scoped filters. No end-user identity mapping, tenant isolation or production credential lifecycle is established.
- These are candidate source findings, not live deployment claims. Do not expose the Brain service as multi-tenant or production-safe until identity, authorization, tenant-filter, negative-isolation and key-lifecycle tests pass.


## Strategic Intelligence and domain-island audit — 2026-12-07

- Chat-gpt main `c17d5385...` contains a separate Cloud Agent (`cloud-agent/src/worker.js`, blob `95b90c0fd962876ff92c8c675575d72f01bf0c4d`) that hardcodes `@cf/zai-org/glm-4.7-flash`. Its README states it is read-only and cannot edit files, run project tests, create PRs, merge or deploy; it is not part of PR #603's Executor Gateway diff.
- Backend `infra/openrouter` contains only a README with a sample OpenRouter call and paid provider/model examples; no executable multi-model router or integrated provider-selection/budget/fallback service is present in that directory.
- Backend `agents` has AMP, callcenter, recruiting and solar folders, with static role/flow/playbook artifacts. This does not establish the requested general, industrial, economics/markets or accounting domain islands.
- Backend `eval/regression_tests.yaml` and `eval/scorecard.yaml` are callcenter consent/pricing/offer checks; they do not implement a general Claim Graph, contradiction/refutation lifecycle, counter-evidence engine or falsification runner.
- No code, contract, deployment or provider configuration was changed during this audit.


## Executor Gateway and runtime-worker audit — 2026-12-07

- Chat-gpt PR #603 `platform-executor-gateway.js` implements authenticated `claim`, `renew`, `release`, `state` and `transition` routes. It binds worker identity to server-side credentials, issues short-lived scope-bound Ledger assertions and delegates Task/Lease authority to the Ledger.
- The PR #603 scheduler persists admission intents, obtains Directory/Signer proofs, creates Tasks in the Ledger and reconciles uncertain admission outcomes. These are control-plane capabilities, not proof of an agent completing work.
- The PR's MCP worker exposes project inspection, file reads, architecture review, `task_submit` and draft-PR creation. No runtime worker loop is present that claims a Task, performs work, renews its Lease while executing, captures artifacts and reports the result through the Gateway.
- The separate Cloud Agent is a single-model, read-only assistant; it does not call the Executor Gateway or Ledger. Do not treat it as the missing runtime adapter.
- The Gateway explicitly rejects `VERIFYING` with `ARTIFACT_VERIFICATION_UNAVAILABLE` until a manifest verifier is configured. Result artifact retrieval/read-back and independent verification are not established.
- **Conclusion:** Task admission, Ledger authority and Gateway/Lease interfaces are source/test-supported; actual runtime Task execution and verified completion remain NOT_ESTABLISHED. No credentials were provisioned and no live environment was changed.


## Optional runtime scope propagated across candidate PRs — 2026-12-07

- **PR #603** head `6478307bb834cdd5ba3eeded0a782cd66db41984`: cross-repository boundary audit, cross-system authority document and security-scanning scope now preserve OpenClaw as optional/deferred; no active runtime, no bootstrap restoration and no Ledger authority. Connector CI `47718927663`, free security scans `47718927958`, and Gitleaks Allowlist Integrity `47718927759` passed; Full History `47718927639` failed on inherited findings.
- **PR #561** head `77d9c4b47eeafbe8f5d61a34fc26da1598cc3d64`: dashboard now displays an optional/deferred OpenClaw adapter card with status NOT_ESTABLISHED and deployment profile `no-active-openclaw`; README, task contract, identity draft and tests were reconciled. Dashboard CI `47719810390` passed; Gitleaks Allowlist Integrity `47719810422` passed; Full History `47719810526` was still running at capture. PR branch is a merge descendant of updated PR #603 head; compare showed 0 behind.
- **PR #584** head `f2d96a79f58dcabf8d7cd66293d2c781c840d85d`: design/plan/evidence notices now preserve MB-DEC-009. Gitleaks Allowlist Integrity passed; Full History `47719697008` scanned 7,388 commits and 203 merge resolutions (202 eligible, zero unscanned) but failed with three residual historical metadata findings. Its three exact Scheduler fixture exceptions reduced the prior six findings to three; do not add more suppressions without exact-token proof.
- All three PRs remain OPEN/DRAFT/UNMERGED. No OpenClaw runtime, credentials, bootstrap/watchdog assets, Main, Production or live resources were changed. No activation or merge authorized.

## Active workstream

Stage 0 — capability preservation, cross-repository contract reconciliation, and cross-session continuity.

## Open blockers

1. Full-history Gitleaks baseline has six inherited historical findings and remains FAILED_CLOSED; exact token identity is not yet independently proven.
2. PR #561/#584 must be reconciled so the current deployment profile may omit OpenClaw without permanently excluding the optional adapter architecture.
3. Semantic search is not implemented: Backend `semantic` returns 501; `hybrid` is lexical/full-text/tag matching. Hub PR #58 narrows only part of its client surface while README/API contract still advertise semantic.
4. Backend `capabilities.yml` still defines only two repository capabilities and `PROJECT_STATE.md` remains a placeholder; neither is a full product registry.
5. Auto-Memory requires explicit `brain_observe` invocation and Anthropic API credentials; durable dedup depends on SQLite, while development fallback and per-session counters are process-local.
6. Backend Brain routes still use shared Bearer authentication with no authenticated user/tenant mapping or tenant-scoped query enforcement; Hub does not expose a `brain_delete` MCP tool.
7. Strategic Intelligence and multi-model routing remain NOT_ESTABLISHED: the separate Cloud Agent hardcodes one model; Backend OpenRouter folder is README-only. Four AMP/callcenter/recruiting/solar agent assets are static templates, not the requested domain islands; current eval YAML is callcenter-specific, not a contradiction engine.
8. PR #603 has Task admission and Gateway control-plane APIs, but no runtime worker loop connected to the Gateway; `VERIFYING` is blocked until an artifact-manifest verifier is configured.
9. Capability baseline requires decomposition into atomic implementation and acceptance units; no complete end-to-end operational journey is established.

## Next safe action

Next: finish exact-head verification for PR #561's Full History scan; reconcile the remaining PR #584 metadata findings only after exact-token proof; then finalize the three-repository capability/dependency matrix and atomic implementation sequence. Keep PR #606 and all candidate PRs Draft/Open; do not merge or alter protected API/data contracts. Do not modify Main, Production, live resources, or deploy.


## Decision and continuity verification — 2026-12-07

- Owner decision MB-DEC-009 is committed in `OPENCLAW_OPTIONAL_RUNTIME_DECISION.md`, `DECISION_LEDGER.md`, `PROJECT_STATE.md`, the capability registry, and regression register.
- `CHAT_CONTINUITY_PROTOCOL.md` now requires recovery of the OpenClaw optional-runtime decision record.
- PR #606 remains OPEN / DRAFT / unmerged; base SHA is `c17d5385a62d2d1ea3be7ff7577b52be7ffafb8b`.
- Last verified PR head before this checkpoint commit: `20840181d4b26682b410c1fece88996b1475f79f`; nine changed files, all documentation. The continuity protocol canonical-record list includes `OPENCLAW_OPTIONAL_RUNTIME_DECISION.md`.
- No application code, protected contract, Main, Production, secret, or live resource was changed. The decision record, decision ledger, capability registry, regression register, project state, evidence ledger, and continuity protocol were read back from the PR branch.
- Full-history Gitleaks remains FAILED_CLOSED with six inherited historical findings on exact-head rescan run `47716544268`; source-context triage is provisional because the matched token is redacted. No scanner suppression or allowlist change was made.


## Cross-repository contract audit — 2026-12-07

- Backend main `489d086d38f46165084c7c6b5bf918be83f9fa0a`: `capabilities.yml` contains only `policy_enforcement` and `template_provision`; `PROJECT_STATE.md` is an unfilled template. These are not a canonical Master Brain product capability registry.
- Backend PR #2 head `fa99a5e662d8c6d903296af4ee670beb4131df6a` and PR #19 head `5befeb7d08cc9c268e8025b8ff49d2c649268453` remain OPEN / DRAFT / unmerged. PR #19 adds privacy-preserving failed-authentication and rate-limit audit events; it does not add end-user or tenant-scoped authentication. Backend protected routes still use one configured shared Bearer token.
- Backend PR #19 `infra/src/index.js` lines 364–420: semantic mode returns HTTP 501; keyword uses ILIKE; hybrid combines ILIKE, PostgreSQL full-text `to_tsvector`/ `plainto_tsquery`, and tag substring matching. No embedding/vector semantic retrieval is established.
- MCP Hub PR #58 head `76cce4d93e160a5c052b4a3106bc4616d10eb2e3` remains OPEN / DRAFT / unmerged. Its `brain_search` tool schema and SearchResult type expose keyword/hybrid, but BrainClient.search still accepts semantic; README and `CONTRACTS/api_contract.md` still advertise semantic. PR #55 records the owner-decision boundary. Do not merge or modify the protected contract without owner approval.
- Hub PR #58's pinned Backend integration run demonstrates compatibility with the candidate Backend branch, not deployed connectivity or semantic retrieval.
