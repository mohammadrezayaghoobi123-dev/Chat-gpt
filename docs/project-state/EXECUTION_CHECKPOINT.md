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
- PR #603, #561 and #584 candidate branches have been reconciled with MB-DEC-009: OpenClaw is optional/deferred, no active runtime is established, and the core path does not depend on it.
- Confirmed Backend main PROJECT_STATE.md is a placeholder and capabilities.yml contains only two active capability definitions.
- Documentation-only commits have been made on the isolated PR #606 branch. No Main mutation, protected runtime/API contract change, secret/configuration change, Production action, live-resource change, merge, or deployment has been performed.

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
- No application code has been changed to implement or activate the OpenClaw adapter. PR #561 adds only a read-only dashboard card/status for the optional adapter; no runtime, credentials, bootstrap or watchdog asset is activated.

## Full-history security scan and hostile triage — 2026-12-07

- Initial Full History Secret Scan run `47714360396` on commit `880522e7f9fb32794d6d853b7d0096924c61adda` failed closed with six historical findings.
- Exact-head PR #606 scan `47722772591`, job `146314122348`, on head `85d142c92fe43bb6ebadeec17322563704cfef11` failed closed with the same six inherited findings after 7,410 commits. Merge-resolution coverage completed: 204 merges, 203 eligible, zero unsupported/unscanned.
- Three findings point to synthetic scheduler idempotency identifiers in `cloud-engineering-connector/test/platform-admission-scheduler.test.js` at lines 118, 160 and 181.
- Three findings point to pinned historical commit-SHA/path metadata in `security/tests/test_gitleaks_allowlist_integrity.py` at lines 259–261.
- The two source commits `da274eb8...` and `b5715086...` are ancestors of base main `c17d5385...` (GitHub compare shows main is respectively 319 and 481 commits ahead). Base main has the same 32-entry `.gitleaks.toml` and validator expectation; therefore the failed baseline predates PR #606 and is not introduced by its documentation changes.
- The six historical matches are test/metadata candidates from source context; the exact matched token is redacted. PR #606 remains based on Main's 32-entry baseline and no allowlist change was made on that docs-only branch. Separately, PR #603/#561/#584 candidate branches now use 38 exact, commit/path/line/full-line-pinned entries with validator tests; their full-history scans pass with no leaks. Main itself remains unchanged. Do not report PR #606 as security-clean until its latest run completes.
- Merge-resolution scan completed: 202 merges covered, 201 eligible, zero unscanned. This does not override the failed full-history baseline.

## Current authorized documentation changes

- Added `docs/project-state/OPENCLAW_OPTIONAL_RUNTIME_DECISION.md`, decision MB-DEC-009.
- Updated `docs/project-state/DECISION_LEDGER.md` to record MB-DEC-009.
- PR #606 contains documentation-only changes on its existing branch. Separate branch-only changes reconcile PR #603 authority/security docs, PR #561 dashboard/contract/tests, and PR #584 integration design/evidence. No changes were made to Main, Production, protected live contracts, secrets or deployments.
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

- **PR #603** head `8e1776aac0cf2fc9649f43b51614e304b355bfe2`: cross-repository authority/security docs preserve OpenClaw as optional/deferred; no active runtime, no bootstrap restoration and no Ledger authority. Connector CI `47720609105`, free security scans `47720609262`, Gitleaks Allowlist Integrity `47720609092`, CTP evidence `47720609008`, and Lost BTC `47720609027` passed. Full History `47720608998` passed: 7,395 commits, no leaks; 203 merges, 202 eligible, zero unscanned.
- **PR #561** head `ff5645e6a5c313e4c3fa16fb50c2d9270a4aceab`: dashboard shows an optional/deferred OpenClaw adapter card with status NOT_ESTABLISHED and profile `no-active-openclaw`; README, task contract, identity draft and tests were reconciled. Dashboard CI `47721304107` passed. Full History `47721304079` passed: 7,400 commits, no leaks; 204 merges, 203 eligible, zero unscanned. It is a merge descendant of PR #603 head; compare showed zero behind.
- **PR #584** head `606e0676466a033df4ca62a87e282c5a979b184e`: design/plan/evidence notices preserve MB-DEC-009. Gitleaks Allowlist Integrity `47721640282` and Full History `47721640167` passed: 7,400 commits, no leaks; 204 merges, 203 eligible, zero unscanned.
- **PR #606** head `85d142c92fe43bb6ebadeec17322563704cfef11`: remains documentation-only, open and Draft; latest Full History run `47722772591` failed six inherited Main-baseline findings after 7,410 commits; merge coverage 204/203/0.
- Integration dependency snapshot: PR #599 (base Main) → PR #600 (base #599) → PR #603 (base #600) → PR #561 (base #603). PR #584 and PR #606 remain independent branches based on Main. All PRs remain OPEN/DRAFT/UNMERGED. No OpenClaw runtime, credentials, bootstrap/watchdog assets, Main, Production or live resources were changed. No activation or merge authorized.
## Active workstream

Stage 0 — capability preservation, cross-repository contract reconciliation, and cross-session continuity.

## Open blockers

1. Main and PR #606 still carry the six inherited Gitleaks findings on the pre-repair 32-entry baseline; PR #603/#561/#584 candidate branches have exact-head full-history scans passing with the 38-entry policy. PR #606's latest exact-head scan failed on 7,410 commits; any subsequent documentation commit starts a new pending scan.
2. OpenClaw remains operationally NOT_ESTABLISHED and deferred; optional adapter scope is now reconciled across PR #603/#561/#584. Do not activate until identity, Lease, result verification and recovery gates pass.
3. Semantic search is not implemented: Backend `semantic` returns 501; `hybrid` is lexical/full-text/tag matching. Hub PR #58 narrows only part of its client surface while README/API contract still advertise semantic.
4. Backend `capabilities.yml` still defines only two repository capabilities and `PROJECT_STATE.md` remains a placeholder; neither is a full product registry.
5. Auto-Memory requires explicit `brain_observe` invocation and Anthropic API credentials; durable dedup depends on SQLite, while development fallback and per-session counters are process-local.
6. Backend Brain routes still use shared Bearer authentication with no authenticated user/tenant mapping or tenant-scoped query enforcement; Hub does not expose a `brain_delete` MCP tool.
7. Strategic Intelligence and multi-model routing remain NOT_ESTABLISHED: the separate Cloud Agent hardcodes one model; Backend OpenRouter folder is README-only. Four AMP/callcenter/recruiting/solar agent assets are static templates, not the requested domain islands; current eval YAML is callcenter-specific, not a contradiction engine.
8. PR #603 has Task admission and Gateway control-plane APIs, but no runtime worker loop connected to the Gateway; `VERIFYING` is blocked until an artifact-manifest verifier is configured.
9. Capability baseline requires decomposition into atomic implementation and acceptance units; no complete end-to-end operational journey is established.

## Next safe action

Next: verify the next exact-head scan after this checkpoint; then finalize the three-repository capability/dependency matrix and atomic implementation sequence. Semantic Search provider/embedding choice and Backend tenant-identity authority remain design gates before protected-contract implementation. Keep PR #606 and all candidate PRs Draft/Open; do not merge or alter protected API/data contracts. Do not modify Main, Production, live resources, or deploy.


## Decision and continuity verification — 2026-12-07

- Owner decision MB-DEC-009 is committed in `OPENCLAW_OPTIONAL_RUNTIME_DECISION.md`, `DECISION_LEDGER.md`, `PROJECT_STATE.md`, the capability registry, and regression register.
- `CHAT_CONTINUITY_PROTOCOL.md` now requires recovery of the OpenClaw optional-runtime decision record.
- PR #606 remains OPEN / DRAFT / unmerged; base SHA is `c17d5385a62d2d1ea3be7ff7577b52be7ffafb8b`.
- Last verified PR head before this checkpoint commit: `25b7e2ee18db306d86239e7d9e0672f1226d74e2`; nine changed files, all documentation. The continuity protocol canonical-record list includes `OPENCLAW_OPTIONAL_RUNTIME_DECISION.md`.
- No application code, protected contract, Main, Production, secret, or live resource was changed. The decision record, decision ledger, capability registry, regression register, project state, evidence ledger, and continuity protocol were read back from the PR branch.
- PR #606's latest exact-head Full History run `47722772591` failed six inherited Main-baseline findings; merge-resolution coverage was complete at 204/203/0. Candidate PRs #603/#561/#584 have exact-head full-history scans passing with no leaks and complete merge-resolution coverage. No allowlist change was made on PR #606 or Main.


## Cross-repository contract audit — 2026-12-07

- Backend main `489d086d38f46165084c7c6b5bf918be83f9fa0a`: `capabilities.yml` contains only `policy_enforcement` and `template_provision`; `PROJECT_STATE.md` is an unfilled template. These are not a canonical Master Brain product capability registry.
- Backend PR #2 head `fa99a5e662d8c6d903296af4ee670beb4131df6a` and PR #19 head `5befeb7d08cc9c268e8025b8ff49d2c649268453` remain OPEN / DRAFT / unmerged. PR #19 adds privacy-preserving failed-authentication and rate-limit audit events; it does not add end-user or tenant-scoped authentication. Backend protected routes still use one configured shared Bearer token.
- Backend PR #19 `infra/src/index.js` lines 364–420: semantic mode returns HTTP 501; keyword uses ILIKE; hybrid combines ILIKE, PostgreSQL full-text `to_tsvector`/ `plainto_tsquery`, and tag substring matching. No embedding/vector semantic retrieval is established.
- MCP Hub PR #58 head `76cce4d93e160a5c052b4a3106bc4616d10eb2e3` remains OPEN / DRAFT / unmerged. Its `brain_search` tool schema and SearchResult type expose keyword/hybrid, but BrainClient.search still accepts semantic; README and `CONTRACTS/api_contract.md` still advertise semantic. PR #55 records the owner-decision boundary. Do not merge or modify the protected contract without owner approval.
- Hub PR #58's pinned Backend integration run demonstrates compatibility with the candidate Backend branch, not deployed connectivity or semantic retrieval.


## Live continuation checkpoint — 2026-12-07

- PR #606 head immediately before this checkpoint refresh: `92a563cb0792e129d0a33d2732d223ffa01f8b6b`. This checkpoint update itself advances the branch; always fetch live PR metadata for the current head SHA.
- PR #606 remains OPEN / DRAFT / UNMERGED, based on Main `c17d5385a62d2d1ea3be7ff7577b52be7ffafb8b`; changed-file count is now 10, all documentation.
- Added and read back `docs/project-state/LIVE_REVALIDATION_2026-12-07.md` (blob `f62b060802053898a8f349529739150cd13ee53d`). It records live PR refs, OpenClaw source removals, stale PR metadata/body discrepancies, the exact-head Full History result on the preceding SHA, and the semantic-search cross-repository contract mismatch.
- Full History Secret Scan run `47723117910` on prior exact head `a22e08e15ba2bcd922e14d0e4561574c2cdfda29` failed closed with six historical baseline findings after 7,411 commits. Merge-resolution coverage was complete (204 merges, 203 eligible, 0 unsupported, 0 unscanned). Findings are pinned to historical test/metadata coordinates; logs did not expose matched secret material.
- A Full History run `47759280958` was observed IN_PROGRESS on intermediate commit `d48efd4babc83f5a109878f6496f54a703f51b5b`. No workflow run was returned for the latest head `92a563cb0792e129d0a33d2732d223ffa01f8b6b` at the time of this checkpoint. Do not treat either as a PASS for the latest head.
- Semantic Search remains PRESERVED / NOT_ESTABLISHED: Backend PR #19 returns 501 for semantic; Hub PR #58 exposes keyword/hybrid only while README and API contract still advertise semantic. No protected contract was changed.
- OpenClaw remains PRESERVED_OPTIONAL / DEFERRED / NOT_ESTABLISHED. PR #603 removes 12 prior OpenClaw architecture/bootstrap/devcontainer files; PR #561 current dashboard model/tests preserve the optional adapter. Restoration is not automatic and requires an atomic, tested proposal.
- No Main, Production, protected runtime contract, secret, live resource, deployment, or merge was changed or authorized.
- Next: revalidate latest exact-head workflow evidence; reconcile PR #561/#584 descriptions and refs; refresh registry candidate SHAs; continue Backend/MCP Hub tenant isolation and missing-tool audit; then define atomic implementation units. Keep all PRs Draft/Open.



- Workflow lookup for the pre-checkpoint head `92a563cb0792e129d0a33d2732d223ffa01f8b6b` returned no PR-triggered run at observation time. No exact-head scan result is claimed for the commit that writes this checkpoint; fetch live PR metadata and workflow runs before any security/readiness conclusion.


## Atomic continuation update — 2026-12-07

- PR #606 head immediately before this checkpoint update: `3694e1ada1f02acead5eba2e3343153489c00f60`. This checkpoint write advances the same audit branch; always fetch live PR metadata for the current head.
- PR #561, #584 and #603 descriptions were reconciled with owner decision MB-DEC-009. Exact PR heads remain #561 `ff5645e6a5c313e4c3fa16fb50c2d9270a4aceab`, #584 `606e0676466a033df4ca62a87e282c5a979b184e`, and #603 `8e1776aac0cf2fc9649f43b51614e304b355bfe2`; all OPEN / DRAFT / UNMERGED.
- PR #561 exact-head Dashboard CI `47721304107` and Full History Secret Scan `47721304079` both completed SUCCESS on exact head `ff5645e6a5c313e4c3fa16fb50c2d9270a4aceab`.
- PR #561 base metadata still reports historical SHA `a74f12f7103406afead5cb3bde10dbcc791efc61`; Git graph comparison of PR #603 current head `8e1776aa...` to PR #561 head `ff5645e6...` reports 191 ahead / 0 behind, confirming current #603 head is an ancestor. Keep the metadata discrepancy visible; do not treat it as a current-head base pin.
- Added `docs/project-state/BACKEND_TENANT_ISOLATION_HOSTILE_AUDIT_2026-12-07.md`. Backend PR #19 remains one shared API token, with no server-derived tenant identity, no tenant_id/RLS in migration #002, and unscoped BrainEntry create/recent/search/stats/delete routes. Hub has a BrainClient delete method but no exported brain_delete tool.
- Updated registry MB-CAP-002, MB-CAP-003, MB-CAP-015 to link the Backend isolation finding. This is a multi-tenant release blocker; no protected contract, Backend source, database, or migration was changed.
- PR #606 currently carries 11 documentation files after the new hostile audit and registry/checkpoint updates. Its latest-head workflow/security status must be re-fetched; no PASS is claimed until an exact-head run exists.
- Main and Production remain unchanged. No merge, deployment, staging mutation, secret provisioning, or live database migration occurred.



- Exact-head security revalidation observed before this checkpoint correction: Full History Secret Scan run `47760256363`, head `43c9fe4f12ea86353f9d5dc43caaf9f0ee8c01e2`, event `pull_request`, status `in_progress` at 2026-12-07 05:59 UTC. This is not a PASS and will not cover the new checkpoint commit; fetch the new head's workflow state after this write.


## Latest exact-head revalidation — 2026-12-07

- PR #606 was revalidated at head `31902cace86b09d53b7f7b73cb3994d7e7f9e47b`, base Main `c17d5385a62d2d1ea3be7ff7577b52be7ffafb8b`; GitHub reports OPEN / DRAFT / UNMERGED and exactly 11 changed files, all documentation.
- Full History Secret Scan run `47760289906`, job `146433042605`, tested this exact head and FAILED_CLOSED. Gitleaks scanned 7,421 commits (~22.41 MB) and reported seven generic-api-key matches.
- Six findings are inherited historical matches: three scheduler-test identifiers at `cloud-engineering-connector/test/platform-admission-scheduler.test.js` lines 118, 160, 181 (commit `da274eb8ed472c543465205384df0572f37f6c0f`); three historical SHA/path metadata lines 259–261 in `security/tests/test_gitleaks_allowlist_integrity.py` (commit `b571508615f5527871083100ec08c68d764e88fe`).
- One additional finding is introduced by this branch's documentation history: a 40-character Git blob SHA in `docs/project-state/LIVE_REVALIDATION_2026-12-07.md` line 112, commit `3694e1ada1f02acead5eba2e3343153489c00f60`. It is source metadata, not evidence of a credential; nevertheless, it remains a scanner finding and must be handled through a narrow, exact, auditable exception or by preserving the immutable reference through a scanner-safe representation.
- Merge-resolution scan completed: 204 merges, 203 eligible, zero unsupported and zero unscanned. This does not override the failed full-history baseline.
- Workflow steps 1–11 completed successfully; step 12 (scan every fetched ref and reachable commit) failed due to the seven findings. The workflow's test steps passed; the overall security scan did not.
- No secret material was exposed in the logs. The exact matches are represented only by commit/path/line coordinates. No security allowlist, Main, Production, protected contract, secret, live resource, or deployment was changed in this revalidation.
- Read-back and PR metadata checks are evidence of documentation integrity only; they do not establish runtime capability or release readiness.

## Next safe action

Treat the latest exact-head Full History result as FAILED_CLOSED: run `47761534004` on head `8c51fa58a3592368a1b48a121414c9b319159a44` scanned 7,435 commits (~22.44 MB), found seven generic-api-key matches, and stopped at the baseline gate. The PR-diff scan and all 204 merge-resolution scans (203 eligible) completed successfully, but do not override the failed history baseline. Do not add broad suppressions or claim a clean scan. Continue identity feasibility work only as documentation; no tenant auth/schema/RLS implementation until a real issuer, tenant granularity and legacy ownership policy are evidenced and approved.


## Backend tenant identity and RLS design decomposition — 2026-12-07

- Inspected Backend PR #19 candidate source: `infra/src/auth.js`, `infra/src/index.js`, and `infra/migrations/002_brain_entries_contract.sql`.
- Confirmed the authentication middleware validates one shared Bearer token and does not resolve a principal or tenant. `source.user_id` remains caller-supplied metadata.
- Confirmed the BrainEntry route layer mixes a transaction for create with direct `pool.query()` calls for recent/search/stats/delete. Search count/result and parallel stats queries would not share a transaction-local tenant context.
- Confirmed migration #002 has no tenant ownership or RLS and the idempotency key is globally unique.
- Added `docs/project-state/BACKEND_TENANT_IDENTITY_AND_RLS_DESIGN_PROPOSAL_2026-12-07.md` on this PR branch. It defines two candidate trusted identity mechanisms, explicit owner decisions, transaction-local context requirements, RLS/runtime-role constraints, legacy-row quarantine, tenant-scoped idempotency, route coverage, adversarial tests and stop conditions.
- Hostile review identified a critical limitation: a custom PostgreSQL GUC such as `app.tenant_id` is settable by the application DB role, so GUC-backed RLS is defense-in-depth against omitted predicates, not an independent boundary against arbitrary SQL execution or application/DB-credential compromise. Stronger threat models may require tenant-specific DB roles or a non-forgeable database-side identity assertion. The proposal also requires destroying a pooled connection if rollback fails.
- The design is PROPOSAL ONLY. No mechanism, tenant granularity, issuer, legacy-row disposition, API contract change, source implementation, migration, database operation, credential, MCP delete tool, Main, Staging or Production action is approved or performed.
- Registry MB-CAP-002 now links the design proposal. The PR change set is now expected to contain 12 documentation files; fetch live PR metadata for the exact head.
- The last observed scan failure remains run `47760289906` on the prior head `31902cace86b09d53b7f7b73cb3994d7e7f9e47b` (seven findings). The latest design/registry/checkpoint commits require a fresh exact-head scan; do not carry the old result forward or claim PASS.
- Next: verify current PR head and scan; continue with a separate hostile review of identity-issuer feasibility and the legacy-data inventory before any code changes.


## Cross-repository tenant issuer feasibility — 2026-12-07

- Backend PR #19 candidate tree inventory: 212 paths, recursive tree not truncated. No tenant directory, tenant registry, identity issuer, membership resolver, JWT/JWKS verifier or principal mapping module was present. The only paths matching tenant/identity/auth/membership/principal/directory were `infra/src/auth.js` and `infra/test/auth.test.js`.
- Backend `infra/.env.example` contains one `BRAIN_API_TOKEN`; `infra/src/auth.js` validates that one configured Bearer token and does not create principal/tenant context.
- MCP Hub PR #58 candidate tree inventory: 57 paths, recursive tree not truncated; no tenant/identity/auth/membership/principal/directory path was present. Hub `.env.example` defines one `BRAIN_API_KEY` and explicitly says it must equal Backend API_TOKEN; `src/brain/client.ts` forwards that process-wide key as Bearer authorization.
- GitHub code search for `TenantDirectory` and tenant identity/membership terms returned no matches in the inspected repositories. This does not exclude an external identity provider outside these repositories.
- Conclusion: no trusted tenant issuer is evidenced in the inspected Backend and MCP Hub trees. Current integration is one shared service credential. Do not invent a TenantDirectory adapter or infer identity from MCP tool arguments/source.user_id. T0 remains blocked pending exact external issuer evidence or an owner-approved issuer design.
- Updated the tenant identity/RLS proposal with this bounded inventory and implementation consequence. It remains PROPOSAL ONLY; no Backend/HUB code, contract, migration, credential, Main, Staging or Production change.


## Existing TenantDirectory integration refinement — 2026-12-07

The prior Backend/MCP Hub inventory correctly found no tenant identity issuer or directory implementation inside those two repositories, but a broader scan of Chat-gpt Main revealed an existing platform TenantDirectory. This changes the preferred architecture: reuse it; do not create a duplicate tenant registry.

Pinned source evidence at Chat-gpt Main `c17d5385a62d2d1ea3be7ff7577b52be7ffafb8b`:
- TenantDirectory implementation blob `2551e635a9189702dd5dfadabef62e783ee15571`; membership records, status/version, project policy, policy scope epochs, default-deny and append-only audit.
- Tenant context/authentication helper blob `e37f6db402505f028f367f15294b72d4ccc876f9`; it can derive an opaque human principal from trusted OIDC issuer+subject claims, but those claims must come from an injected trusted authenticator.
- Worker blob `8911b4fc7df279ecbea7689506e0f814b2414dff`; current request path authenticates one `MCP_AUTH_TOKEN` and maps it to `service:shared-mcp-bearer`. `create_change_pr` then resolves membership and exact project policy in TenantDirectory before GitHub writes.
- OAuth provider scaffold blob `a05ae52df029e3d4e6644a4c21e1470086248ec7`; `/authorize` default handler returns 503 ("Interactive sign-in is not configured yet"). The Worker entrypoint does not import/call `createOAuthProvider`; no call site was found by repository code search.
- TenantDirectory admin assertion blob `a97a1504b6bed1d1a6fbc1548d5ba0462ee1bc3f` is a short-lived HMAC assertion only for privileged Directory provisioning; it is not a user identity or Backend runtime grant.
- Wrangler source config blob `29017471a2589d8dfae43318df1dc39418c57d9a` declares TenantDirectory bindings in production and Staging config; this is not live deployment proof.
- TenantDirectory policy decisions are plain structured objects, not signed grants. Backend PR #19 does not consume them. MCP Hub PR #58 continues to use one process-wide `BRAIN_API_KEY` equal to Backend `BRAIN_API_TOKEN`.

Refined architecture conclusion:
- TenantDirectory exists and is already used by the Cloud Engineering Connector for one project-write operation under a shared service principal.
- It is not currently an end-to-end human identity provider and is not integrated into Backend BrainEntry authorization or MCP Hub request identity.
- The missing capability is the authenticated identity and request-bound authorization bridge across Worker → Backend/Hub, not the tenant directory itself.
- Preferred proposal: complete trusted OIDC authentication; reuse TenantDirectory membership/policy; have a trusted Worker/gateway issue a short-lived request-bound asymmetric assertion for Backend; propagate request-scoped identity through Hub/gateway; then enforce tenant scope in Backend DB. The Directory's HMAC admin-provisioning keys must not be reused.
- No source code, API contract, migration, key, binding, deployment, Main, Staging or Production was changed. Proposal remains unapproved.

## Latest security scan adjudication — 2026-12-07

- Full History run `47761534004`, job `146436896388`, exact head `8c51fa58a3592368a1b48a121414c9b319159a44`: FAILED_CLOSED, 7 findings across 7,435 scanned commits (~22.44 MB).
- Coordinate-level source review confirmed the three scheduler values in `da274eb8...` are synthetic idempotency test identifiers and the three references in `b5715086...` are test-manifest metadata for those identifiers. The seventh finding at `LIVE_REVALIDATION_2026-12-07.md:112` is a 40-character Git blob SHA embedded in descriptive source-reference text. These are currently classified as probable false positives/source metadata, not proven credential leaks; scanner baseline remains failed.
- PR-diff scan passed and merge-resolution scan completed 204/204 (203 eligible; zero unsupported/unscanned). The six inherited matches have exact narrow allowlist entries in the separate PR #603 candidate's `.gitleaks.toml`, but those entries are not in PR #606's base/branch config (PR #606 base is Main `c17d5385...`). Do not copy/duplicate them or claim they apply to #606. PR #606 also contains the one documentation-line finding in its own history.
- No allowlist change or history rewrite is authorized here. Resolve the security-policy dependency deliberately; keep PR #606 Draft/Open/Unmerged and do not claim clean history.


## OAuth/OIDC claim correction — hostile review, 2026-12-07

A hostile review found wording that could conflate the existing Cloudflare OAuth 2.1 provider wrapper with an OIDC identity verifier. Corrected the Backend tenant proposal.

Pinned evidence at Chat-gpt Main `c17d5385a62d2d1ea3be7ff7577b52be7ffafb8b`:
- `cloud-engineering-connector/identity/oauth-provider.js` blob `a05ae52df029e3d4e6644a4c21e1470086248ec7` constructs an OAuth 2.1 authorization-server wrapper using `@cloudflare/workers-oauth-provider`.
- Its default `/authorize` handler returns HTTP 503; its source comment explicitly states that upstream OIDC sign-in is not implemented.
- `cloud-engineering-connector/worker.js` does not import or call `createOAuthProvider`; no repository call site was found.
- `tenant-context.js` supports an OIDC issuer+subject-shaped principal only when supplied by an injected trusted authenticator. This is a context contract, not an OIDC verifier.
- Current Worker authentication remains one shared `MCP_AUTH_TOKEN` mapped to `service:shared-mcp-bearer`.

Corrected architecture statement: an actual upstream identity authority and verifier must be selected and implemented; the existing OAuth wrapper is not that authority. Do not describe OIDC authentication as already scaffolded or present. No code, issuer, key, API contract, migration or deployment was changed.


## Conditional Cloudflare Access identity candidate — 2026-12-07

Source review identifies Cloudflare Access as a technically plausible but unselected edge identity candidate:
- Cloudflare signs `Cf-Access-Jwt-Assertion` application JWTs and publishes JWKs at the account's `/cdn-cgi/access/certs`; validation must enforce fixed issuer, audience, expiry/not-before and trusted `kid` selection. Signing keys rotate every six weeks; the previous key remains valid for seven days.
- Workers' `ctx.access` is available only on a directly Access-authenticated invocation and is not propagated through Service Binding HTTP or RPC. Repository search found no current Access JWT or `ctx.access` integration.
- Cloudflare requires identity validation at the application boundary and separate application authorization. Service tokens should be per workload, not used as end-user identity. Managed OAuth for MCP clients is Beta.
- Free Zero Trust is advertised for fewer than 50 users, but onboarding docs still require payment details even for Free. Given the project's no-card constraint, a new Zero Trust organization is not assumed feasible; an existing eligible organization must be verified before selecting this route.
- Conditional architecture: Access-authenticated ingress → trusted gateway validates Access identity → map immutable issuer+subject to TenantDirectory → gateway signs short-lived request-bound asymmetric assertion → Backend verifies assertion and applies DB tenant isolation. Do not rely on `ctx.access` propagation across service bindings.
- No Cloudflare account lookup, source implementation, Access policy, secret, API contract, migration, or deployment was performed. Candidate remains NOT_OWNER_APPROVED / NOT_CONFIGURED / NO_DEPLOYMENT_PROOF.

Primary docs reviewed: Cloudflare JWT validation, Workers Access context, identity-gated edge guidance, secure MCP server docs, Zero Trust pricing and onboarding (links recorded in the tenant identity proposal).

## Upstream OIDC provider candidate assessment — 2026-12-07

- Re-read Chat-gpt Main at SHA `c17d5385a62d2d1ea3be7ff7577b52be7ffafb8b` and exact source blobs for `identity/tenant-directory.js`, `identity/tenant-context.js`, `identity/oauth-provider.js`, `identity/tenant-directory-assertion.js`, `worker.js`, `wrangler.toml` and the OAuth provider tests.
- Confirmed architectural split: TenantDirectory is already the canonical tenant membership/policy authority for the Worker; it must not be duplicated in an external IdP or Backend. The upstream IdP should authenticate a stable human principal only. TenantDirectory then resolves the selected tenant and policy; a separate asymmetric, request-bound assertion is still required for Backend.
- Logto Cloud Free is the leading no-card candidate for evaluation because its official pricing explicitly states $0/no credit card, 50K MAU, 50K tokens, three applications and one M2M app. Its Free tier excludes provider-side Organizations, RBAC and custom claims; those are not required if TenantDirectory remains authoritative. No Logto account, tenant or application was created, and live signup/issuer availability is unverified.
- ZITADEL Cloud Free is a technical alternative with 100 DAU, unlimited users/organizations and service users/agents; the detailed pricing page does not explicitly state no-card signup. Keycloak is an open-source self-hosted fallback only if a durable, public host and its operations are separately established. Cloudflare Access remains deprioritized because Free Zero Trust onboarding asks for payment details.
- Hostile integration review: `resolvePrincipal` derives its principal from issuer+subject but currently requires a verified email; this must be resolved as an explicit admission rule, not used as the identity key. `oauth-provider.js` still returns 503 at `/authorize`, is not wired into the Worker, and its presence is not proof of an OIDC relying-party flow. `wrangler.toml`'s `OAUTH_KV` binding does not establish an active provider.
- Added conditional candidate analysis to `BACKEND_TENANT_IDENTITY_AND_RLS_DESIGN_PROPOSAL_2026-12-07.md` Section 2.5, evidence MB-EV-028, and registry MB-CAP-015. Proposal only; no provider selection or owner approval.
- PR #606 prior exact head `ff6dfba3cfbbe5195025e9218f2ebd343781bb4c`, run `47765878397`: PR diff scan, all pre-scan tests, Git object inventory and merge-resolution scan passed; merge coverage 204/204 (203 eligible; zero unsupported/unscanned). Full-history Gitleaks scan FAILED_CLOSED with the same seven historical `generic-api-key` coordinates. The Git object inventory counted 7,750 reachable commits; Gitleaks reported 7,458 commits scanned (~22.48 MB). Do not equate the scanner's commit count with the full Git inventory or call this a clean scan.
- PR #607 exact head `fb22845871521ef7972dd5b4e32ac7459291e0f7`, run `47764961985`: pinned OSS CLI install, PR diff scan, pre-scan tests and merge-resolution coverage passed; full-history baseline FAILED_CLOSED on the same seven coordinates. PR #607 remains OPEN / DRAFT / UNMERGED.
- All changes in this checkpoint are documentation-only on the existing PR #606 branch. No source/runtime code, Main, Production, protected API/data contract, secrets, live account, database, migration or deployment was changed. No merge is authorized.

## OAuth upstream bridge feasibility — hostile refinement, 2026-12-07

- Read Chat-gpt Main package manifest and lockfile: `@cloudflare/workers-oauth-provider` is pinned to version `1.4.0`; `wrangler.toml` declares `OAUTH_KV` in Main and Staging source configuration.
- Read the provider's official authorization-server and upstream-sign-in documentation. The library is explicitly an OAuth authorization-server framework, not an identity provider. The application owns `/authorize`, parses the MCP client request, obtains user authentication and consent, then completes authorization.
- Version 1.4.0 includes `beginConsent`, `approveConsent`, `beginUpstream` and `finishUpstream` helpers. Official docs describe browser-bound consent/state, single-use transactions and ten-minute expiry. This gives the project a concrete upstream OAuth redirect/callback primitive for Logto rather than requiring a wholly custom MCP OAuth server.
- Hostile limitation: these helpers do not validate Logto OIDC ID tokens. The application must exchange the upstream code and independently validate the ID-token signature, algorithm, issuer, audience, nonce, expiry/time bounds and JWKS key rotation. Do not copy the provider's GitHub example's user-ID trust pattern as OIDC proof.
- Current `identity/oauth-provider.js` still uses an unavailable handler returning 503 for `/authorize`; the Worker entrypoint does not import or call `createOAuthProvider`. Existing tests cover OAuth metadata and fail-closed bearer/KV behavior, not upstream OIDC, consent/callback, ID-token verification, refresh/revocation or TenantDirectory mapping. Source binding declaration does not prove a live OAuth flow.
- Refined proposal Section 2.5, MB-EV-028 and MB-CAP-015 accordingly. Status remains: upstream OAuth bridge primitives present in dependency; OIDC verifier and integration NOT_IMPLEMENTED; provider NOT_SELECTED; no live account or credentials created.
- Official references: https://github.com/cloudflare/workers-oauth-provider/blob/main/docs/authorization-server.md and https://github.com/cloudflare/workers-oauth-provider/blob/main/docs/upstream-sign-in.md. No source/runtime code, API contract, secret, Main, Production, live resource or deployment was changed.

## Logto Free application-type boundary — hostile correction, 2026-12-07

- Rechecked the official Logto pricing matrix and application-type documentation. The Free tier includes three ordinary applications, but excludes registered OIDC/OAuth Third-party apps (paid per app). Logto defines those third-party apps as external services/partners not owned by the tenant operator.
- The Master Brain Worker is our own service; the only plausible no-card path is to register it as a first-party Traditional Web application within the three-app allowance. Logto's first-party Traditional Web guide documents a server-side confidential OIDC client. This is technically plausible from public docs but has not been confirmed in a live Free console; no account or app was created.
- Proposal Section 2.5, MB-EV-028 and MB-CAP-015 now distinguish the paid third-party application type from the candidate first-party Worker application. Stop if the live console requires a paid third-party app type, a payment method, or an upgrade.
- Sources: https://logto.io/pricing/ ; https://docs.logto.io/integrate-logto/third-party-applications ; https://docs.logto.io/quick-starts/traditional-web . No account, secret, source/runtime code, API contract, Main, Production, database, migration or deployment was changed.

## Backend assertion trust boundary — source-grounded refinement, 2026-12-07

- Re-read exact Main source blobs: `identity/tenant-directory-assertion.js` `a97a1504b6bed1d1a6fbc1548d5ba0462ee1bc3f`; `identity/tenant-context.js` `e37f6db402505f028f367f15294b72d4ccc876f9`; `identity/tenant-directory-adapter.js` `a0efff296235b6b52ab6fcd568f1f0858744b84b`; `worker.js` `8911b4fc7df279ecbea7689506e0f814b2414dff`.
- The existing Directory assertion is HMAC-SHA-256, with a shared key set, fixed `tenant-directory-admin` issuer / `tenant-directory` audience / `tenant-directory-provisioner` subject, 60-second lifetime and only three privileged provisioning operations. It is not a Backend runtime grant and must not be reused or broadened.
- Current Worker still maps `MCP_AUTH_TOKEN` to `service:shared-mcp-bearer`; TenantDirectory membership and policy checks are called on the `create_change_pr` path only. Directory policy decisions are structured objects, not signed cross-service grants.
- `resolvePrincipal` derives the immutable human principal from issuer+subject, but the current OIDC-shaped adapter contract also requires a valid, verified email on every authentication. This is a product admission-policy constraint, not an OIDC identity-key requirement; decide whether verified email belongs only at enrollment/invitation or on every login before changing code.
- Added proposal Section 2.6 and evidence MB-EV-029: a separate asymmetric Worker→Backend assertion must bind exact issuer/audience, principal, tenant/membership and policy versions, operation, HTTP method, canonical path, body digest, issued/expiry times, key ID and unique JTI. Backend must atomically consume JTI; a signature alone does not prevent replay. Use a separate key pair from the Directory admin HMAC.
- Cloudflare Workers' current Web Crypto documentation lists Ed25519 sign/verify, key generation and import/export support. This establishes runtime API capability only; exact compatibility-date tests, cross-runtime interoperability, key custody and Backend verifier are not implemented. Source: https://developers.cloudflare.com/workers/runtime-apis/web-crypto/.
- Exact-head Full History Secret Scan run `47766842437` on PR #606 head `e03504ea4ec305d38ddb42461f081264cb9ff926` completed FAILURE. PR diff scan, all pre-scan unit tests and merge-resolution scan passed; merge coverage 204/204 (203 eligible; zero unsupported/unscanned). Full-history Gitleaks scanned 7,470 commits (~22.52 MB) and failed closed on seven historical `generic-api-key` coordinates: one 40-character Git blob SHA in `docs/project-state/LIVE_REVALIDATION_2026-12-07.md:112`; three synthetic allowlist-integrity test fixture lines 259–261; and three synthetic scheduler test identifiers at lines 118, 160 and 181. No secret values were copied into the report. These remain historical scanner matches, not a clean baseline; assess exact source context and maintain only source-pinned, justified exceptions if independently proven non-secret. Do not rewrite history or add broad allowlists.
- PR #606 remains OPEN / DRAFT / UNMERGED, 12 documentation files, base Main `c17d5385a62d2d1ea3be7ff7577b52be7ffafb8b`. Evidence Ledger now has 29 contiguous rows. Documentation-only updates; no source/runtime code, API contract, secret, Main, Production, live account, DB, migration, merge or deployment changed.

## Gitleaks finding source classification — 2026-12-07

- Re-opened all seven exact historical source coordinates from Full History run `47766842437`; none contains a credential value in its source context. Three matches are `idempotencyKey` literals in scheduler unit tests (`scheduler-idem-0001`, `scheduler-fetch-idem-0001`, `scheduler-forged-idem-0001`). Three matches are test-manifest rows containing the Git commit SHA and human-readable descriptions of those same synthetic fixtures. The seventh is the 40-character Git blob SHA `3ca59b1b1463ec99c383810a7016deeefae43e69` in `LIVE_REVALIDATION_2026-12-07.md:112`, explicitly labeled as a Backend auth middleware blob identifier.
- PR #603 current candidate head `8e1776aac0cf2fc9649f43b51614e304b355bfe2` contains `.gitleaks.toml` with 38 total allowlists. Its `EXPECTED_LINE_EXCEPTIONS` manifest includes six exact source-pinned entries for the three scheduler test lines and three allowlist-manifest lines; the allowlist-integrity test validates exact commit/path/line/literal. It does not include the separate `LIVE_REVALIDATION` blob-SHA metadata coordinate.
- PR #603 Full History run `47720608998` succeeded on its own exact head, but this is branch-local evidence: it does not prove PR #606's distinct branch history is clean or that its seventh coordinate is covered. The PR #603 config is not in Main and the PR #606 scan still failed closed on seven coordinates.
- Classification: source-level false positives / non-credential metadata, not confirmed secret exposure. Security scanner remains correctly fail-closed until the exact policy/branch dependency is resolved. No new allowlist or history rewrite was added because neither was authorized; do not broaden patterns or suppress the seventh finding without a separate exact-source review and policy approval.
- Evidence row MB-EV-030 records all seven source classifications. Evidence Ledger now has 30 contiguous rows, zero blank-line table breaks.

## Existing Ed25519 signer reuse assessment — PR #603 candidate, 2026-12-07

- Read PR #603 candidate sources at exact head `8e1776aac0cf2fc9649f43b51614e304b355bfe2`: `orchestrator-admission.js` blob `81c7abb2005225697ce649cb4f43f9535d43bcce`; `platform-admission-signer/worker.js` blob `f0e28a28c9f49cd73ccc4862b8534b6622e9e3a5`; `orchestrator-worker-identity.js` blob `5d01fb66f876ed44940a5cad737775c0a8183b85`; `orchestrator-ledger.js` blob `47b94988bd86515ea5f1caf6bf4db6739a689078`.
- The candidate already implements Ed25519 Task Admission Grants with canonical JSON, pinned `Ed25519`, strict JWKs, issuer/audience, principal/tenant/project/task/action/resource and request digests, membership/policy versions, JTI, key ID and expiry. `platform-admission-signer` verifies separate Scheduler and Directory proofs before issuing, tracks keyset versions/fingerprints, supports active/verify_only/revoked key states, 30-day maximum key grace, and atomically consumes grant/scheduler/directory JTIs in an issuance registry.
- The separate `orchestrator-worker-identity.js` contract is HMAC-SHA-256 (60-second lifetime), not Ed25519; it is scoped to Worker→Orchestrator Ledger operations, and Ledger consumes its JTI transactionally. Do not conflate this with the Ed25519 Task Admission Grant.
- Reuse decision: do not create a second signing stack yet. First compare extending `platform-admission-signer` with a distinct Backend assertion profile versus a dedicated issuer using the same proven Ed25519/key-lifecycle patterns. Existing Task Admission issuer/audience (`platform-admission-signer` / `orchestrator-ledger`), task-specific claims and token must not be accepted by Backend or broadened. The issuance registry's proof-consumption behavior does not prove one-time HTTP assertion consumption by Backend.
- PR #603 remains OPEN / DRAFT / UNMERGED; all of this is candidate-branch source evidence, not Main or deployed runtime evidence. Proposal Section 2.6 and Evidence MB-EV-031 record the reuse boundary. No source, secret, API contract, DB, migration, Main, Production or deployment changed.

## Hostile integration check: Ed25519 signer caller/proof chain — 2026-12-07

- Re-read PR #603 candidate `cloud-engineering-connector/worker.js` blob `4669acddee86127895b6db1bbdaf1dfbf1a8a2d7`; exact search returned zero occurrences of `directoryReceipt`, `PLATFORM_ADMISSION_SIGNER`, `/internal/v1/issue`, `ADMISSION_SIGNER`, `issueTaskAdmission` or `PLATFORM_ADMISSION_DIRECTORY_PUBLIC_KEYS`.
- The candidate `platform-admission-signer` source expects a signed `directoryReceipt` (issuer `tenant-directory`, audience `platform-admission-signer`) and separate Scheduler proof. The exact producer and caller of this `pdr1` proof were not identified in the inspected source set.
- TenantDirectory source calls a separate `ADMISSION_SIGNER` service for tenant-specific execution Start Permits (`/internal/v1/tenant-keys`, `/internal/v1/sign`). This does not prove that the Directory issues the `pdr1` proof required by the Task Admission signer.
- Historical conclusion at this checkpoint was incomplete and is superseded by the source/config trace recorded below and in MB-EV-033: the `pdr1` producer, Scheduler caller and service bindings were subsequently located. The source/config chain is traced, but live deployment, key provisioning/rotation, Staging E2E and Ledger commit remain NOT_ESTABLISHED.
- Proposal Section 2.6 and MB-EV-031 now record this blocker. No source, secret, service binding, API contract, Main, Production, database, migration or deployment changed.

## Logto / MCP dual OAuth boundary — 2026-12-07

- Clarified the two separate protocol relationships in proposal Section 2.5 and Evidence MB-EV-028: the Worker is a first-party OIDC client/relying party to Logto for human authentication; external MCP clients are OAuth clients of the Worker's own MCP authorization server. Logto's paid Third-party app add-on applies when Logto itself acts as IdP for an external partner app; it does not automatically apply to external MCP clients authenticating to the Worker.
- The Worker must still implement its own MCP OAuth client metadata/registration, consent and token issuance through `@cloudflare/workers-oauth-provider`; Logto only authenticates the human upstream. No Logto console, app, account or credential has been created or inspected.

## Existing MCP CIMD source configuration — 2026-12-07

- Re-read Main `identity/oauth-provider.js` blob `a05ae52df029e3d4e6644a4c21e1470086248ec7`, `wrangler.toml` blob `29017471a2589d8dfae43318df1dc39418c57d9a`, and `package.json` blob `cfe6270b65598c65080c9f05ea2c74e2a25e7e17`.
- The OAuth scaffold already enables `clientIdMetadataDocumentEnabled: true`; Wrangler source already includes `global_fetch_strictly_public` and declares `OAUTH_KV` for Main and Staging; the package is pinned to `@cloudflare/workers-oauth-provider@1.4.0`. No `clientRegistrationEndpoint` is set, so DCR is disabled and CIMD is the intended client discovery path.
- Hostile review: CIMD URL fetching requires `global_fetch_strictly_public` for SSRF protection; this source flag exists. Provider v1.4.0's default last-good CIMD metadata fallback can retain a validated client document for up to 24 hours during selected network/server failures. A metadata host must return `410 Gone` to withdraw a document, or the fallback should be shortened/disabled if rapid revocation is preferred.
- This materially reduces the remaining MCP client-discovery gap: client metadata support is scaffolded/configured, but the Worker does not import/call `createOAuthProvider`, `/authorize` still returns 503, and no live CIMD request, upstream Logto callback, ID-token verification, consent or token issuance has been tested. Source configuration does not prove a live flow.
- Proposal Section 2.5 and Evidence MB-EV-028 record the finding. Official docs: https://github.com/cloudflare/workers-oauth-provider/releases ; https://github.com/cloudflare/workers-oauth-provider/blob/main/docs/authorization-server.md ; https://developers.cloudflare.com/agents/model-context-protocol/protocol/authorization/.

## Atomic continuation checkpoint — 2026-12-07

- Current PR #606 head before this checkpoint update: `950be35fa5b02610651d701a98c59f874570a9d2`; PR remains OPEN / DRAFT / UNMERGED, base Main `c17d5385a62d2d1ea3be7ff7577b52be7ffafb8b`, 12 documentation files. No Main, Production, API contract, secret, DB, migration, live account, deployment or OpenClaw runtime was changed.
- PR #606 Full History run `47769469685`, job `146462229647`, on head `cd32cbe762da88608c23562476a6d88545c1f1b9`: FAILURE. PR diff and all pre-scan unit tests passed; merge-resolution coverage complete (204 merges, 203 eligible, zero unsupported/unscanned). Gitleaks scanned 7,502 commits and found the same seven historical `generic-api-key` coordinates. Six are inherited from Main history; the seventh is in the earlier documentation commit `3694e1ad...`, line 112 of `LIVE_REVALIDATION_2026-12-07.md`. The current file now uses 12-character blob prefixes, but the historical commit remains in the branch history. No allowlist or history rewrite was performed.
- **Correction to earlier hostile integration note:** the exact Task Admission `pdr1` producer was subsequently located at PR #603 `cloud-engineering-connector/platform-admission-directory-signer/worker.js` blob `1d708daba2287e3620cf76b382dfb742f07cd801`. It verifies the Scheduler assertion, reads TenantDirectory membership and project policy, then signs a receipt with issuer `tenant-directory`, audience `platform-admission-signer`, scoped principal/tenant/project/action/resource and membership/policy claims, JTI and expiry.
- Scheduler worker calls Directory Policy Signer then Platform Admission Signer. Its own Wrangler config blob `628ba21f03b3c77b411b7a3daa3f5209aca19a00` binds `DIRECTORY_POLICY_SIGNER` and `PLATFORM_ADMISSION_SIGNER`; the corresponding Staging service names match the separate signer Wrangler configs `f62b583d94304fc22bf4ac9f4b8b104bf15e4b6e` and `1193dabead270338d064038503ba0a6bccd277f4`. Therefore the previous statement that the pdr1 producer/caller/binding could not be found is superseded. Source/config chain is traced; live Cloudflare deployment, key material, key rotation state, service health, Staging E2E and Ledger commit remain NOT_ESTABLISHED.
- Backend PR #19 source re-read confirms a separate blocker: shared `API_TOKEN` middleware does not resolve user/tenant identity; BrainEntry recent/search/stats/delete SQL queries operate globally without tenant predicates; migration #002 lacks tenant ownership/RLS. PR #19 changes auth/rate-limit audit behavior but does not close this isolation gap. `source.user_id` remains caller-supplied metadata. No Backend code or schema was changed.
- PR #561 head `ff5645e6a5c313e4c3fa16fb50c2d9270a4aceab` contains PR #603 head `8e1776aac0cf2fc9649f43b51614e304b355bfe2` as an ancestor (191 commits ahead, zero behind); comparing from the old recorded base `a74f12f...` yields four additional inherited commits. Do not treat the PR API's older base snapshot alone as proof that the latest candidate code is absent; use ancestry comparison for this stacked chain.
- Evidence Ledger rows MB-EV-032 and MB-EV-033 record the current security result and corrected proof-chain trace.
- Next safe work at the time of this historical checkpoint was current-head revalidation; this has now been completed and is recorded in the 2026-12-07 exact-head update below. Continue with the Backend assertion trust-boundary design and cross-repository contract mapping without modifying protected contracts. No merge/deploy/activation.


## Exact-head revalidation and evidence-ledger correction — 2026-12-07

- Live GitHub read confirms PR #606 remains OPEN / DRAFT / UNMERGED on branch `audit/master-brain-capability-registry-v1-20261207`, exact HEAD `5dee1c82fada51e4cd1cb9afe533d4bb2da4b973`, base Main `c17d5385a62d2d1ea3be7ff7577b52be7ffafb8b`, 12 changed documentation files (1,774 additions / 0 deletions). No merge or deployment.
- Exact-head Full History Secret Scan run `47770465518`, job `146465555803`, tested that exact SHA and completed FAILED. PR-diff scan, all pre-scan unit tests, Git-object inventory and full-history orchestration checks passed. Merge-resolution scan completed: 204 merges covered, 203 eligible, zero unsupported, zero unscanned.
- Full-history Gitleaks scanned 7,545 commits (~22.85 MB) and failed closed on the same seven historical `generic-api-key` coordinates: three synthetic scheduler test identifiers at `da274eb8...` / `cloud-engineering-connector/test/platform-admission-scheduler.test.js` lines 118, 160, 181; three commit-SHA manifest metadata entries at `b5715086...` / `security/tests/test_gitleaks_allowlist_integrity.py` lines 259–261; and one Git blob SHA at `3694e1ad...` / `docs/project-state/LIVE_REVALIDATION_2026-12-07.md` line 112. These were source-reviewed as test/source metadata, not proven credentials. This classification does not override the scanner's fail-closed result. No broad allowlist, new exception or history rewrite was applied.
- PR #607 remains OPEN / DRAFT / UNMERGED at `fb22845871521ef7972dd5b4e32ac7459291e0f7`. Its exact-head run `47764961985` successfully installed the pinned OSS Gitleaks CLI, passed PR-diff and pre-scan tests, and completed merge coverage (204 covered / 203 eligible / 0 unsupported / 0 unscanned), but failed the same seven-coordinate full-history baseline. Allowlist Integrity run `47764962114` passed; that separate workflow does not clear the full-history failure. PR #607 remains a scanner execution repair, not a clean-baseline approval.
- Correction to the earlier pdr1 gap: the exact Directory receipt producer, Scheduler caller and Wrangler service bindings are source-traced in MB-EV-033. The older incomplete statement in this checkpoint is retained only as historical provenance and explicitly superseded. Live Cloudflare deployment, private/public key provisioning and rotation, Staging service health/E2E, Ledger commit and actual runtime execution remain NOT_ESTABLISHED.
- Evidence Ledger now records MB-EV-034 for this exact-head scan and PR #607 result. Its evidence rows have been restored to one contiguous Markdown table, with acceptance rules placed after the table.
- Next engineering gate: do not change scanner policy until the seven coordinates receive a deliberate source-bound disposition. In parallel, continue the Backend identity design from the already source-traced TenantDirectory and signer contracts; keep the Backend API/schema and all runtime environments unchanged until issuer authority, assertion audience/scope, request binding, key custody, atomic replay handling and two-tenant database enforcement are specified and tested.
- Scope unchanged: documentation-only branch updates; no application/runtime source, protected API/data contract, secret, Main, Production, live DB, migration, Cloudflare account/configuration, merge or deployment changed.

## Connected Cloudflare runtime checkpoint — 2026-12-07

- A read-only Cloudflare Workers API inventory with per_page=100 returned exactly three scripts in the connected account: chat-gpt111, chat-gpt111-staging and master-brain-cloud-agent.
- Main chat-gpt111 has only secret bindings and a rate limiter; no Admission service binding, Orchestrator Ledger or TenantDirectory Durable Object was present. Staging has secrets, rate limiter and WRITE_CONTROL only; no Scheduler/Directory Signer/Platform Signer service bindings, Ledger or TenantDirectory. Cloud Agent has AgentBudget, AgentSession, rate limiter and AI only.
- Therefore the PR #603 Task Admission chain is not deployed in the connected account snapshot. Source/config/test evidence must not be presented as live execution capability.
- Secret values were not read. No Cloudflare resources, secrets, bindings, settings or deployments were changed. Evidence MB-EV-035 records the read-only snapshot.
- Any future Staging deployment requires explicit authorization and a preflight inventory of secret names, key custody/rotation, Durable Object migrations, service bindings, rollback and no-card account constraints. No Production deployment is authorized.


## Backend assertion trust-domain hostile comparison — 2026-12-07

- Source-traced the PR #603 Task Admission chain at exact candidate head prefix `8e1776aac0cf`: Directory Policy Signer `/internal/v1/authorize` requires a Scheduler assertion and emits task-bound `pdr1`; Scheduler persists that proof and calls Platform Admission Signer `/internal/v1/issue`; the Task Admission grant is fixed to issuer `platform-admission-signer`, audience `orchestrator-ledger`, and a maximum 300-second lifetime.
- Hostile comparison: the existing Durable Object registry consumes Task Admission grant/Scheduler/Directory proof JTIs during issuance. It does not supply Backend's requirement to consume a BrainEntry HTTP assertion JTI in the same PostgreSQL transaction as the protected read/write/delete. Reusing the Task Admission token, keys, issuer, audience or registry would cross trust domains and create an unsafe split transaction boundary.
- Backend PR #19 exact source snapshot: shared `API_TOKEN` auth in `infra/src/auth.js`; BrainEntry create checks out a client and begins a transaction; recent/search/stats/delete use direct `pool.query()`; search count/results are separate queries; migration #002 lacks tenant_id, owner principal, RLS and tenant-scoped idempotency. This independently confirms that all protected routes—not only writes—must be moved into the tenant-context transaction wrapper.
- Added proposal Section 2.7: preserve TenantDirectory as canonical policy authority; reuse Ed25519/canonicalization/key lifecycle patterns only; create a separate Backend assertion profile with dedicated issuer/audience/key purpose, authenticated gateway caller envelope, explicit Brain operation scope, request method/path/body binding and Backend-side atomic JTI consumption. This remains a candidate design, not an owner-approved implementation.
- Evidence MB-EV-036 records exact source blobs and the hostile comparison. Registry MB-CAP-015 now references MB-EV-036.
- Blocking decisions remain tenant granularity, Brain operation policy mapping, delete ownership semantics, legacy-row quarantine/retention, gateway caller authentication, signer service ownership/key custody, revocation freshness, DB compromise threat model and break-glass.
- No code, key, API contract, migration, DB, Main, Production, Cloudflare account/configuration, deployment or merge changed.


## Live Cloudflare deployment reconciliation — 2026-12-07

- Read-only Cloudflare API inventory of the connected account returned exactly three Worker scripts: `chat-gpt111`, `chat-gpt111-staging`, and `master-brain-cloud-agent`. Script settings were inspected; secret values were not read.
- Live `chat-gpt111` settings contain GitHub/MCP secrets and a rate limiter only. They do not contain `OAUTH_KV`, Service Bindings, `KNOWLEDGE_STORE`, `ORCHESTRATOR_LEDGER`, or `TENANT_DIRECTORY`. Live `chat-gpt111-staging` contains corresponding secrets, a rate limiter and `WRITE_CONTROL` Durable Object only; it also lacks `OAUTH_KV`, Admission service bindings, Ledger and TenantDirectory. Live compatibility date for both is `2026-10-23`.
- The source `cloud-engineering-connector/wrangler.toml` blob `29017471a2589d8dfae43318df1dc39418c57d9a` declares `OAUTH_KV`, `KNOWLEDGE_STORE`, `ORCHESTRATOR_LEDGER` and `TENANT_DIRECTORY` for Main and Staging. The connected account's complete inventory has no Scheduler, Directory Policy Signer or Platform Admission Signer Worker. This is confirmed source/deployed configuration drift; the PR #603 Task Admission chain is not deployed in the connected account. This conclusion is account-scoped and does not exclude resources in another account.
- Evidence MB-EV-035 records this live inventory. It materially strengthens the prior status: Task Admission is not merely runtime-unverified; its supporting Workers and bindings are absent from the connected account snapshot. The MCP OAuth KV scaffold is present in source but absent from the live Main/Staging settings.
- PR #606 exact-head Full History run `47771460606`, job `146468701913`, tested head prefix `291a14869fa6` and completed FAILED_CLOSED. PR diff scan passed (30 commits, zero findings); all pre-scan tests passed; Git object inventory: 7,857 commits, 204 merges; merge-resolution coverage complete (204 covered, 203 eligible, zero unsupported/unscanned); Gitleaks scanned 7,563 commits (~22.92 MB) and failed on the same seven historical `generic-api-key` coordinates. No clean full-history baseline.
- Evidence Ledger now contains MB-EV-001 through MB-EV-036 in one contiguous Markdown table, followed by the acceptance rules. MB-EV-036 records the Backend assertion trust-domain hostile comparison.
- No Cloudflare resource, binding, secret, Worker, Main, Production, API contract, Backend source, database, migration, merge or deployment was changed.


## Cross-repository dependency and exact-head CI reconciliation — 2026-12-07

- Main candidate chain: PR #599 (`09466508d025`) → PR #600 (`30f67e0d8fc0`) → PR #603 (`8e1776aac0cf`) → PR #561 (`ff5645e6a5c3`). All remain OPEN/DRAFT/UNMERGED. Direct ancestry comparisons confirm #600 is 20 commits ahead of #599, #603 is 242 ahead of #600, and #561 is 191 ahead of #603 with zero commits behind. The PR #561 base SHA metadata is stale, but the current graph proves the dependency chain.
- Exact-head CI for #599/#600/#603 passed, including their full-history scans and applicable allowlist/security checks. However, each `post-deploy-staging-smoke` job was SKIPPED. #561 Dashboard CI and Full History scan passed; neither proves a deployed dashboard or runtime.
- Backend PR #2 remains OPEN/DRAFT. Its code/org unit-test checks passed, but `Check Production Checklist`, `Production Gate` and organization `production-readiness` failed. Backend PR #19 remains OPEN/DRAFT; applicable CI and org-policy checks passed, but Production Checklist, Production Gate and User Guide checks were skipped. PR #19 only adds auth/rate-limit audit events; it does not close the shared-token tenant isolation gap.
- MCP Hub PR #58 remains OPEN/DRAFT. Its CI passed, and its real PostgreSQL integration job `47668996236` checked out and verified exact Backend PR #19 commit prefix `5befeb7d08cc`, then passed Hub integration including Backend process restart. Closed/unmerged Hub PR #54 has a second successful pinned-candidate integration run `47404379794` against the same Backend commit. This is stronger than a Main-only test, but it does not prove multi-tenant isolation because Backend PR #19 does not implement that control.
- The seven candidate PRs are not a production-ready integrated system: Staging smoke is absent; Backend production gate is failed/skipped; Task Admission workers and OAuth bindings are absent from the connected Cloudflare account (MB-EV-035); BrainEntry tenant identity/RLS remains unimplemented.
- PR #606 latest exact HEAD prefix `5adf9fe60dd2`, Full History run `47771906544`, job `146470113100`, completed FAILED_CLOSED. PR diff scan passed (30 commits, zero findings); pre-scan tests passed; Git object inventory counted 7,864 commits / 204 merges; merge-resolution scan complete (204 covered / 203 eligible / zero unsupported / zero unscanned); full-history Gitleaks scanned 7,570 commits (~22.94 MB) and failed on the same seven historical `generic-api-key` coordinates.
- Evidence MB-EV-037 records the exact cross-repository status matrix and the corrected Hub→Backend PR #19 integration evidence.
- No merge, deployment, Main/Production, Backend source/schema, Hub source, or Cloudflare resource/configuration was changed.


## Backend production checklist evidence reconciliation — 2026-12-07

- The parser in `scripts/ci/check_production_checklist.py` ignores fenced examples and counts real Markdown task items only. On Backend PR #2 exact head `fa99a5e662d8`, it reports **0 complete / 120 open**; the Root Production Checklist and dependent Production Gate fail closed. This is a genuine release-gate failure, but it does not prove that 120 independent product features are absent.
- PR #19's separate `docs/PRODUCTION_CHECKLIST_EVIDENCE_MATRIX.md` is a traceability ledger and explicitly does not tick or waive the checklist. Its current inventory classifies the 120 items as **68 PASS / 25 PARTIAL / 17 OPEN / 3 UNKNOWN / 1 BLOCKED_AUTHORITY / 1 BLOCKED_EXTERNAL / 4 N/A_PENDING_AUTHORITY / 1 N/A**. The matrix remains **NOT APPROVED** for production.
- Exact PR #19 source/test snapshot `5befeb7d08cc` was tested by Runtime Build and Contract CI `47760757475`: **46 passed / 0 failed / 0 skipped**, PostgreSQL 16, dependency audit 0 vulnerabilities, Compose validation, production container build and health smoke passed. The subsequent matrix-only documentation commit `029cafd87d3f` was also tested by Runtime CI `47773338864` with the same 46/46 result. No Runtime source or test changed in that documentation-only commit.
- PR #19 Root CI `47403690974` and push CI `47773338869` passed their CI Gates, but Production Checklist and Production Gate were skipped. Organization Policy `47403690912` passed 46 Python guardrail tests but skipped production-readiness. These skips do not override PR #2's failed release gate.
- The updated matrix keeps `REL-045` PARTIAL because IP capture is withheld pending privacy/retention and trusted-proxy authority; `REL-046` is PASS because rate-limit events are emitted with bounded fields. This is a verified incremental security improvement, not a production approval.
- Evidence MB-EV-038 records the exact parser, matrix, runtime and gate boundaries. No checklist item was bulk-marked, no release scope waived, and no source, schema, DB, Main, Production or deployment was changed.


## Architecture overlap audit A1/A2 — 2026-12-07

- Revalidated exact Chat-gpt candidate refs: #605 `e1dca717f5568c76504167bc40fd6d6db39fe2bd`; #608 `a41ff5ddc838ec29b89312198a7066c3091adc9e`; #603 `8e1776aac0cf2fc9649f43b51614e304b355bfe2`; #561 `ff5645e6a5c313e4c3fa16fb50c2d9270a4aceab`.
- Direct compare #605 current head → #608 candidate: 77 ahead / 48 behind, merge base `548ceebd8eaa0e60177f4b72d786597c76517d61`; eight shared changed paths, including `orchestrator-ledger.js` and seven Ledger tests.
- #605 exact-head Connector CI `47787874007`, Full History `47787874002`, and Allowlist Integrity `47787874052` passed; Staging smoke skipped.
- #608 exact-head Connector CI `47778452471` failed: Node 259/259; Vitest 345/349, with four Lease-renewal reservation test failures and worker/tenant-transition assertion errors. Full History `47778452413` passed; Staging smoke skipped. Root cause not yet isolated. #608 is not merge-ready.
- Backend PR #19 code/test snapshot remains `5befeb7d08cc`; current docs head `029cafd87d3f` adds/edits only `docs/PRODUCTION_CHECKLIST_EVIDENCE_MATRIX.md`. PR #20 `fd7470d34f81` is documentation-only and based on the prior PR #19 code/test snapshot.
- Hub #58 source schema/client/types are keyword/hybrid only, while README and API contract still advertise semantic. Backend semantic mode remains HTTP 501. The current registry text claiming the Hub client type still accepts semantic was corrected.
- Backend BrainEntry routes/schema still lack authenticated Tenant principal and database-enforced Tenant ownership; the shared Bearer token is not Tenant identity.
- PR #606 exact head `b264897351aa23d6d20fdb3434de446e2878ebc0` Full History run `47773670043` failed closed on seven historical coordinates. Existing review classifies them as test/source metadata, but the scanner remains failed closed.
- The detailed graph, changed-path overlap, source blobs, counter-evidence and required repair sequence are in `docs/evidence/2026-12-07-architecture-overlap-a1-a2-audit.md`. Evidence entries MB-EV-039 through MB-EV-041 are appended.
- No Main, Production, API contract, runtime source, tests, database, migration, secret, Cloudflare resource, deployment or merge was changed.


## Architecture overlap revalidation 02 — latest parent and Lease-renewal contract — 2026-12-07

- Rechecked Chat-gpt PR #605 latest head `c2593ea5db8e5f8100f4efbe67eacdfbd51d7aff`. Commit fixes recursive `#executionSigningService()` by reading the configured signer binding and auth key settings from the TenantDirectory environment, failing closed when unavailable.
- Exact-head Connector CI `47790269705`, Full History `47790269742`, and Gitleaks Allowlist Integrity `47790269741` all succeeded. Connector `post-deploy-staging-smoke` was SKIPPED.
- PR #608 remains at `a41ff5ddc838ec29b89312198a7066c3091adc9e`, recorded base `971f5b0216756d11b21d512471659a5b764119fa`. Direct compare to current PR #605 head c259: 77 ahead / 56 behind, diverged; merge base `548ceebd8eaa0e60177f4b72d786597c76517d61`.
- Eight shared paths remain, including `orchestrator-ledger.js` and seven Ledger tests.
- Source comparison isolated the main #608 incompatibility: candidate Worker Assertion omits `reserveLeaseRenewal`, the reservation-specific claim-key profile and reservation-ID validation; candidate TenantDirectory adapter omits `leaseRenewalStore.reserveLeaseRenewal`; candidate TenantDirectory omits the reservation schema/guards/handler. Current #605 parent implements all of these.
- PR #608 Connector CI `47778452471`, job `146491310867`: Node 259/259, Vitest 345/349. Three of four failed tests are directly explained by the missing assertion operation/claims; the fourth reports `TENANT_AUTHORIZATION_TRANSITION_REJECTED` and remains separately unresolved. PR #608 Full History `47778452413` passed; Staging smoke was skipped.
- PR #606 exact audit head `626ff784daa57641fa6059a70fc0ddd61b1d550b` Full History scan `47790494261`, job `146531258781`, failed closed on eight historical coordinates. Direct inspection confirms the newly surfaced `CLAIM_KEYS_V2` item is a source identifier, not a credential. Other seven align with the prior metadata/test finding classes. Scanner remains FAILED_CLOSED; no broad allowlist.
- Full source references, shared path table, failure attribution and repair sequence are in `docs/evidence/2026-12-07-architecture-overlap-revalidation-02.md`. Evidence entries MB-EV-042–044 supersede the time-sensitive current-parent values in the earlier A1/A2 snapshot.
- No PR #605/#608 source or tests, Main, Production, API contract, database, migration, secret, Cloudflare resource, deployment or merge was changed.


## Architecture overlap audit A3 — admission, completion evidence and Lease authority — 2026-12-07

- Latest PR #605 head `8cf79c819fac274dbcc10c9c0c3302b89032dd8f`; Connector CI `47791611969` passed (test job passed; Staging smoke skipped), Gitleaks Allowlist Integrity `47791612444` passed, Full History `47791612018` was in progress at snapshot time.
- PR #608 candidate `a41ff5ddc838ec29b89312198a7066c3091adc9e` vs current parent: 77 ahead / 62 behind, diverged; 8 shared changed paths remain.
- Lease renewal contract is complete in current #605 across five source boundaries: Worker assertion with operation + reservation claims, TenantDirectory adapter, immutable reservation persistence/guards/handler, Directory-signed Permit verifier, and Ledger migration v26 plus immutable receipt and atomic consumption.
- PR #608 lacks all five boundaries. Its Worker identity lacks `reserveLeaseRenewal`/reservation claims; adapter lacks `leaseRenewalStore`; TenantDirectory lacks reservation persistence/handler; execution-permit module lacks `verifyLeaseRenewalPermit`; Ledger lacks the schema-v26 receipt and verifier call.
- Platform Admission source integration exists in #608: Scheduler and Directory signatures are checked with separate trusted key material; proofs bind scope, request digest, membership/policy facts and expiry; a distinct admission key signs the Grant; Ledger verifies the Grant during Task admission. This is source-level integration only; live runtime/Staging remains unproven.
- Completion Evidence source integration exists in #608: signed issuer/key attestation and scope/time/digest are verified; reviewer assertion and Tenant membership are checked; Ledger binds the attested digest to the review request. However the inspected path does not fetch the artifact locator and recompute the digest from actual bytes; no independent verifier receipt is established. Mark artifact read-back/independent verification as P0 gap.
- Detailed source references and falsification gates: `docs/evidence/2026-12-07-architecture-overlap-a3-contract-audit.md`.
- No runtime source, tests, schema, API contract, PR #605/#608 branch, Main, Production or deployment changed.


## PR #605 exact-head Full History completion — 2026-12-07

- Confirmed run `47791612018` completed SUCCESS on exact head `8cf79c819fac274dbcc10c9c0c3302b89032dd8f`.
- On the same SHA, Connector CI `47791611969` and Gitleaks Allowlist Integrity `47791612444` also completed SUCCESS.
- The Connector CI `test` job passed; `post-deploy-staging-smoke` remained SKIPPED.
- All three candidate CI/security checks are now green on one immutable parent SHA. Do not equate this with Staging deployment, live signer bindings or end-to-end acceptance.
- Audit branch PR #606 head `e77d46f82f1d64eb3dc96245209dacb28490609b` Full History run `47792138301` remained IN_PROGRESS at this update; earlier run `47790494261` on prior audit head failed closed on eight historical coordinates.



## Architecture overlap audit A4 — migration identity, test delta and runtime authority — 2026-12-07

- Revalidated PR #605 head `8cf79c819fac274dbcc10c9c0c3302b89032dd8f`, PR #608 head `a41ff5ddc838ec29b89312198a7066c3091adc9e`, and PR #606 audit head `eb12409f8be10028c80eb75943c3b56d6ff86416`.
- PR #608 remains 77 ahead / 62 behind current #605 and diverged; it is Open/Draft and GitHub reports mergeable=false, dirty.
- Critical finding: parent and candidate independently use `orchestrator_schema_migrations.version=26` for different schema features. Parent v26 creates Lease-renewal receipts/four guards and checks for them when the marker exists; candidate v26 creates Admission keyset state/column/two guards. A database carrying candidate-v26 marker without Lease objects makes current parent fail closed with `LEDGER_SCHEMA_CORRUPT`. Other orderings may create both objects but record only one shared marker. This is order/prior-state-dependent; no database was run or changed.
- Required next migration work: one canonical monotonic sequence, compatibility recognition of parent-v26 and candidate-v26 shapes, missing-object-only additive creation, marker-after-invariants, no fabricated trust/receipt rows, and migration tests for pre-v26 / parent-v26 / candidate-v26 / partial / fully migrated states.
- Test delta: idempotency scope file stays 3 tests/16 expects (fixture extraction only); Review Submission 18→22 tests / 79→90 expects; Admission 13→18 / 86→105. Added cases cover review anti-enumeration, evidence-before-JTI mutation, immutable digest, TOCTOU snapshot, signer revocation, key grace and keyset rollback.
- Runtime identity: Worker maps MCP bearer to `service:shared-mcp-bearer`; TenantDirectory membership and project policy are checked; no human OIDC authenticator is wired in this path. `task_submit` reports `intent_accepted`, `task_created=false`.
- Scheduler: global Queue Durable Object, 5,000 PENDING/PROCESSING capacity, up to 10 claims per run, once-per-minute cron in config; no per-Tenant quota/fairness evidence. HMAC signs timestamp/nonce/body digest; no consumed-nonce store was found; Queue idempotency controls exact duplicate intent.
- PR #606 latest head `eb12409...` Full History run `47792291277` failed closed on eight historic coordinates; PR-diff scan reported no leaks. No broad suppression is justified.
- Detailed evidence: `docs/evidence/2026-12-07-architecture-overlap-a4-migration-and-runtime-audit.md`; MB-EV-049–052 and MB-REG-015–016.
- No database, migration, runtime source, test, API contract, secret, Cloudflare resource, Main or Production was modified.


## PR #606 latest Full History revalidation — 2026-12-07

- Current PR #606 head: `fdce5e3067f09d9715f34d5098327d6aad6ac52b`.
- Full History run `47794003064`, job `146543067986`: FAILURE; scanned 7,699 commits / about 23.26 MB; eight historical `generic-api-key` coordinates; malformed=0; truncated=0; exit code 2.
- PR-diff scan in the same job reported `no leaks found` on about 91.14 KB. This is not a clean Full History result.
- The eight coordinates match the previously classified source/test/Git metadata classes; no current live credential is established by the available source review.
- Keep the scanner fail-closed. No broad allowlist, history rewrite, or baseline suppression was made.


## Cross-project integration revalidation — 2026-12-10

- Revalidated live GitHub metadata across Chat-gpt, Master_Brain Backend, and Master-Brain-MCP-Hub. Exact refs, PR states, dependency edges, and confirmed blockers are recorded in `docs/evidence/2026-12-10-cross-project-integration-revalidation.md`.
- Current critical integration gap remains Scheduler/Executor PR #603 ↔ TenantRegistry/TenantDirectory PR #618. PR #631 is now an isolated child of the exact #618 head and implements only INT-01A (Directory outbox claim/lease fencing). It does not wire Scheduler/Executor and does not add ACK, terminal receipt, or Registry scope release.
- PR #603 current head: `8e1776aac0cf2fc9649f43b51614e304b355bfe2`; PR #618 current head: `ea6b39dc62f1ee79d7e1428440a2b6dd4296fcd5`. Both remain OPEN / DRAFT. Separate CI evidence is not cross-PR integration proof.
- PR #631 current head: `d4d2e4e05c677edfc99714447d3d2d51ddb257ed`, based on exact #618 head `ea6b39dc62f1ee79d7e1428440a2b6dd4296fcd5`; OPEN / DRAFT / unmerged. Exact-head CI run `48444499841` (run 6662) passed: 45/45 test files, 421/421 tests, npm audit 0 vulnerabilities, JavaScript syntax checks, and Staging/Production Wrangler configuration checks. Deployment smoke was skipped; no deployment occurred.
- INT-01A safety boundary: claim generation is monotonic; exact active claim replay is idempotent; competing claims are rejected; server time controls lease expiry; expired ambiguous delivery is not auto-reclaimed; ACK is not inferred; Registry scope remains held.
- Backend PR #19 current head `029cafd87d3f25e7dcfe06d076059fde7d48bb5a`; MCP Hub PR #58 pins older Backend source `5befeb7d08cc9c268e8025b8ff49d2c649268453`. Backend tenant identity/isolation and semantic-search implementation remain unestablished; Hub contract pin and documentation require reconciliation.
- Security Gate B-02 PR #629 remains an isolated ledger/outbox increment. PR #630 current head `1d6698b326273f0b3b14a56de3fc208901f13ee5` adds only raw-body HMAC verification; CI run `48440954894` passed, but its full-history Gitleaks scan still fails closed on 12 historical findings. Neither PR establishes the complete webhook-to-policy-to-dispatch-to-independent-result reconciliation path.
- Next authorized atomic work item is **INT-01B only**: design and implement a distinct idempotent Directory delivery ACK bound to claim request ID and claim generation, with append-only delivery evidence. ACK must not terminalize the Task or release the Registry scope lock. Terminal receipt, Registry resolution, Scheduler wiring, merge, and deployment remain separate gated tasks.
- No Main, Production, Cloudflare resource, binding, namespace, secret, live migration, or deployment was changed.
