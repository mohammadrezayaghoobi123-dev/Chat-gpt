# Live Revalidation Record — 2026-12-07

- Record ID: MB-LIVE-REVALIDATION-001
- Status: Evidence-only checkpoint; not an integration or release approval
- Repository: `mohammadrezayaghoobi123-dev/Chat-gpt`
- Production authorization: NONE
- Main mutation: NONE

## 1. Exact live refs observed

| Item | Exact ref / state |
|---|---|
| Chat-gpt main | `c17d5385a62d2d1ea3be7ff7577b52be7ffafb8b` |
| PR #606 | OPEN / DRAFT / UNMERGED; branch `audit/master-brain-capability-registry-v1-20261207`; head `a22e08e15ba2bcd922e14d0e4561574c2cdfda29`; base main `c17d5385a62d2d1ea3be7ff7577b52be7ffafb8b`; 9 changed files |
| PR #603 | OPEN / DRAFT / UNMERGED; head `8e1776aac0cf2fc9649f43b51614e304b355bfe2`; base branch `feature/admission-queue-capacity-atomic-20261205` at `30f67e0d8fc0e48d398fa46fbc3b6a5e70e78b27`; 53 changed files |
| PR #561 | OPEN / DRAFT / UNMERGED; head `ff5645e6a5c313e4c3fa16fb50c2d9270a4aceab`; PR metadata reports base SHA `a74f12f7103406afead5cb3bde10dbcc791efc61`; 22 changed files |
| PR #584 | OPEN / DRAFT / UNMERGED; head `606e0676466a033df4ca62a87e282c5a979b184e`; base main `c17d5385a62d2d1ea3be7ff7577b52be7ffafb8b`; 12 changed files |

## 2. OpenClaw preservation audit

Owner decision MB-DEC-009 remains the governing scope decision:

- OpenClaw is a preserved optional local/external runtime adapter.
- Delivery priority is deferred; operational availability remains NOT_ESTABLISHED.
- Master Brain core operation must not depend on OpenClaw.
- The internal Executor Gateway and Orchestrator Ledger retain Task, Lease, admission, fencing, settlement, and audit authority.
- No restoration of setup/watchdog assets is automatically authorized; each restoration requires separate need, threat, platform, and test assessment.

Exact source evidence:

1. Comparing Chat-gpt main `c17d5385...` to PR #603 head `8e1776aa...` reports 615 commits ahead / 0 behind and 99 changed files.
2. That compare reports 12 OpenClaw-related files as REMOVED:
   - `.devcontainer/bootstrap-openclaw.sh`
   - `.devcontainer/devcontainer.json`
   - `.devcontainer/install-openclaw.sh`
   - `.devcontainer/keep-openclaw-alive.sh`
   - `.devcontainer/start-openclaw-gateway.sh`
   - `openclaw/OPENCLAW_ARCHITECTURE.md`
   - `openclaw/bootstrap/AGENTS.md`
   - `openclaw/bootstrap/MEMORY.md`
   - `openclaw/bootstrap/SOUL.md`
   - `openclaw/bootstrap/USER.md`
   - `openclaw/bootstrap/memory/.gitkeep`
   - `openclaw/bootstrap/skills/README.md`
3. PR #561 current dashboard source and tests preserve an `openclaw-runtime-adapter` module, mark it optional and `not-established`, and set `externalAgentRuntime: optional-deferred`. The current dashboard tests explicitly assert those values.
4. Comparing PR #603 head `8e1776aa...` to PR #561 head `ff5645e6...` reports 191 commits ahead / 0 behind. However, PR #561 metadata still reports the older base SHA `a74f12f7...`, and its PR description contains stale head/base data and an older statement that external runtimes are excluded. This metadata/body discrepancy must be reconciled before relying on PR descriptions as evidence.
5. PR #584's current design document explicitly preserves MB-DEC-009 and says OpenClaw is optional/deferred; its PR description still says OpenClaw was removed and requires a new owner decision. Treat the design document and PR description as contradictory records until the PR body is corrected or explicitly superseded.

Conclusion: the optional capability is represented in the current Dashboard model/tests and the current PR #584 design text, but PR #603 removes the prior architecture/bootstrap/watchdog assets. This is a material source-removal finding, not proof that the adapter is permanently excluded and not an instruction to restore every deleted file. Keep the capability in the registry as PRESERVED_OPTIONAL / DEFERRED / NOT_ESTABLISHED. A separate atomic adapter implementation proposal is required before restoration or activation.

## 3. PR #606 security result — exact current head

- Exact head scanned: `a22e08e15ba2bcd922e14d0e4561574c2cdfda29`.
- Full History Secret Scan run: `47723117910`.
- Result: FAILURE; 7,411 commits scanned; six baseline findings.
- Merge-resolution scan: complete; 204 merges covered, 203 eligible, 0 unsupported, 0 unscanned.
- All preceding orchestration and merge-resolution steps passed. The failing step was the full-history baseline scan.
- The six findings are confined to two historical source commits and these coordinates:
  - `b571508615f5527871083100ec08c68d764e88fe`, `security/tests/test_gitleaks_allowlist_integrity.py`, lines 259–261 (three matches).
  - `da274eb8ed472c543465205384df0572f37f6c0f`, `cloud-engineering-connector/test/platform-admission-scheduler.test.js`, lines 118, 160, and 181 (three matches).
- The scanner emitted coordinate metadata only; no matched secret material was included in the logs. The run failed closed before downstream action.
- This is not a clean scan. Do not mark PR #606 security-clean. The prior checkpoint's run ID `47722772591` is superseded by this later exact-head run.

## 4. Registry and checkpoint drift

- PR #606 currently changes 9 files, while its PR body still says exactly 8 files in the verification narrative.
- The registry's candidate table still records earlier PR heads for #603 and #561; those entries must be refreshed to the exact current refs before an integration decision.
- The execution checkpoint contains historical snapshots with earlier PR #606 heads and earlier scan run IDs. These remain provenance records but must not be presented as the current head/status.
- The live PR #561 and #584 descriptions conflict with their current source/design evidence on OpenClaw scope.
- The current exact PR #606 head is `a22e08e15ba2bcd922e14d0e4561574c2cdfda29`; this record is committed on the same audit branch and does not change Main.

## 5. Next safe actions

1. Reconcile PR #561 and #584 descriptions with their exact current source/design records; verify the #561 base-ref discrepancy and refresh all pinned SHAs.
2. Complete a source/test audit of OpenClaw references across PR #603, #561, and #584. Keep runtime activation deferred.
3. Refresh the capability registry's candidate snapshot and execution checkpoint with exact live refs, changed-file counts, and workflow run IDs.
4. Continue semantic-search audit across Backend PR #19 and MCP Hub PR #58; preserve the advertised requirement and record the 501/lexical-hybrid gap without changing protected contracts.
5. Keep PRs Draft/Open, do not merge, do not mutate Main/Production, and do not claim operational readiness.
