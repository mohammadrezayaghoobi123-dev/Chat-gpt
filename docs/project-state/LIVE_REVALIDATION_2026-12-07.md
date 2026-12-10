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


## 6. Semantic Search cross-repository contract audit

Exact candidate refs inspected:

- Backend PR #19: `Master_Brain@5befeb7d08cc9c268e8025b8ff49d2c649268453`, OPEN / DRAFT / UNMERGED.
- MCP Hub PR #58: `Master-Brain-MCP-Hub@76cce4d93e160a5c052b4a3106bc4616d10eb2e3`, OPEN / DRAFT / UNMERGED.
- MCP Hub PR #55: `Master-Brain-MCP-Hub@82d6c64aeccdf892e1d52b852bfdacf22c027f75`, OPEN / DRAFT / UNMERGED.

Source observations:

1. Backend PR #19 `infra/src/index.js` search route explicitly returns HTTP 501 with `SEMANTIC_SEARCH_UNAVAILABLE` when `mode=semantic`.
2. Backend supports `keyword` and `hybrid`. The current hybrid implementation combines ILIKE substring matching, PostgreSQL simple-language full-text search, and tag substring matching. This is lexical/hybrid retrieval, not embedding/vector semantic retrieval.
3. MCP Hub PR #58 `src/tools/search.ts` exposes only `keyword` and `hybrid`; its tests explicitly reject semantic mode and state that Backend returns HTTP 501.
4. MCP Hub PR #58 does not change `CONTRACTS/api_contract.md` or `README.md`. The contract at blob `dc6013c1bd578cfd9a93aaac0c9664792c590377` still declares `semantic|keyword|hybrid` at line 81. The README at blob `ff87cd81242b0fb04db7fbee13b24c60721118ec` still describes `Hybrid / semantic / keyword search` for `brain_search` at line 75.
5. The Hub BrainClient type now accepts only `keyword | hybrid`, while the public API contract and README still advertise semantic. PR #55 is a separate one-file hostile-review record for this mismatch.

Conclusion:

- Semantic Search is a preserved product requirement but NOT_ESTABLISHED in the Backend implementation.
- The Hub PR #58 tool surface narrows the MCP schema to the currently implemented Backend modes, but leaves the API contract and README inconsistent. This is not a complete cross-repository contract reconciliation.
- Do not merge PR #58 or modify the protected public contract as an implied consequence of the 501 response. A product/architecture decision must choose between implementing semantic retrieval behind the existing contract or explicitly approving a versioned contract change. The current evidence supports neither an implementation-complete claim nor silent requirement removal.
- Next technical decomposition, if implementation is authorized: provider-agnostic embedding interface; model/provider selection and budget controls; embedding generation and versioning; vector storage/index lifecycle; tenant isolation; semantic ranking; hybrid fusion; deletion/update consistency; migration/backfill; negative authorization tests; quality evaluation on a labeled retrieval set; rollback and cost observability. No provider, model, vector store, or paid dependency is selected by this audit.



## 7. Backend tenant identity and BrainEntry isolation audit

Exact refs inspected (blob identifiers are abbreviated to 12 hexadecimal characters to avoid secret-scanner entropy false positives; each prefix remains resolvable in the repository):

- Backend PR #2: `fa99a5e662d8c6d903296af4ee670beb4131df6a`.
- Backend PR #19: `5befeb7d08cc9c268e8025b8ff49d2c649268453`, stacked on PR #2.
- Backend auth middleware blob: `3ca59b1b1463`.
- Backend BrainEntry route source blob: `d3cb6c62398e`.
- Backend migration #002 blob: `dc71907fbc5c`.
- MCP Hub PR #58: `76cce4d93e160a5c052b4a3106bc4616d10eb2e3`; tools index blob `180b85850b9e`; BrainClient blob `c76391644e28`.

Confirmed findings:

1. Backend auth validates one shared `API_TOKEN`; it does not resolve a user/workload principal, tenant, project membership, or authorization decision. PR #19 adds auth-failure and rate-limit audit events, not tenant identity.
2. Migration #002 creates `brain_entries` without `tenant_id`, owner principal, tenant FK, or RLS. The idempotency table uses a global idempotency-key primary key.
3. POST create, GET recent, GET search, GET stats, and DELETE routes operate on the global table without tenant predicates or server-derived ownership.
4. `source.user_id` is caller-supplied metadata, not authenticated identity.
5. Hub PR #58 exports search/save/stats/recent/observe; it has no `brain_delete` MCP tool although its BrainClient has a delete method.
6. This is a confirmed authorization-design gap for multi-tenant exposure. It does not prove unauthenticated external bypass of the shared token.

A dedicated audit was created at `docs/project-state/BACKEND_TENANT_ISOLATION_HOSTILE_AUDIT_2026-12-07.md` and the capability registry rows MB-CAP-002, MB-CAP-003 and MB-CAP-015 now link the finding.

Remediation boundary:

- Do not change the protected API/data contract or accept caller-supplied tenant_id as authority.
- Do not expose MCP deletion yet.
- Require an additive/versioned principal-to-tenant design, immutable ownership, database-enforced isolation, tenant-scoped route coverage, tenant-scoped idempotency, pool-context reset tests, two-tenant adversarial tests, and Staging proof before multi-tenant exposure.
- No Backend code, migration, contract, Main, Production, or live database was modified.

## 8. Exact-head test evidence for PR #561

- Dashboard CI run `47721304107`: SUCCESS; exact `head_sha=ff5645e6a5c313e4c3fa16fb50c2d9270a4aceab`.
- Full History Secret Scan run `47721304079`: SUCCESS; exact same `head_sha=ff5645e6a5c313e4c3fa16fb50c2d9270a4aceab`.
- These runs support the current PR #561 source head, but do not establish browser/accessibility acceptance or live runtime activation.
- No workflow run was returned for PR #606 latest head at the observation point; its latest-head security state remains NOT_VERIFIED/PENDING.

## 9. Corrected Task Admission proof-chain audit and Backend tenant boundary — 2026-12-07

### Task Admission source/config chain correction

The earlier note that the exact `pdr1` Directory receipt producer could not be located was incomplete. A targeted follow-up found the dedicated producer and its service configurations:

- Directory receipt producer: PR #603 `cloud-engineering-connector/platform-admission-directory-signer/worker.js`, blob `1d708daba2287e3620cf76b382dfb742f07cd801`. It verifies the Scheduler assertion, reads active TenantDirectory membership and project authorization, validates decision scope, and signs a `pdr1` Ed25519 receipt with issuer `tenant-directory`, audience `platform-admission-signer`, scoped principal/tenant/project/action/resource digests, membership/policy versions, JTI and expiry.
- Scheduler caller: `cloud-engineering-connector/platform-admission-scheduler/worker.js`, at the Directory Signer call and subsequent Platform Admission Signer call. It stores the receipt under the current processing lease before calling the Platform Signer.
- Scheduler Wrangler config blob `628ba21f03b3c77b411b7a3daa3f5209aca19a00` defines `DIRECTORY_POLICY_SIGNER` → `chat-gpt111-platform-admission-directory-signer` and `PLATFORM_ADMISSION_SIGNER` → `master-brain-platform-admission-signer`. Staging uses matching Staging service names.
- Directory Signer Wrangler config blob `f62b583d94304fc22bf4ac9f4b8b104bf15e4b6e` and Platform Signer Wrangler config blob `1193dabead270338d064038503ba0a6bccd277f4` define the corresponding Worker names and shared TenantDirectory / issuance-registry boundaries.
- Platform Signer verifies Scheduler and Directory proofs using configured trusted public-key sets before issuing a Task Admission Grant and atomically consuming the relevant JTIs in its issuance registry.

**Revised conclusion:** the candidate source/config chain is traced from Scheduler → Directory Policy Signer → Platform Admission Signer → issuance registry. The earlier claim that the proof producer and service binding were not found is superseded. This is source/config evidence only; it does not prove that the Workers are deployed, secrets and public-key sets are correctly provisioned, Staging bindings are healthy, key rotation works live, Ledger commits a Task, or a worker executes it. No configuration or runtime was changed.

### Backend tenant identity and BrainEntry isolation — exact PR #19 source

Backend PR #19 remains OPEN / DRAFT / UNMERGED at `5befeb7d08cc9c268e8025b8ff49d2c649268453`.

- `infra/src/auth.js` validates one configured shared `API_TOKEN` using timing-safe comparison. It does not derive an authenticated principal, tenant or project membership.
- `infra/src/index.js` routes `POST /api/brain/entries`, `GET /api/brain/recent`, `GET /api/brain/search`, `GET /api/brain/stats` and `DELETE /api/brain/entries/:id` through the same shared auth middleware. Their SQL uses the global `brain_entries` table without a server-derived tenant predicate.
- The hybrid search path is lexical: ILIKE substring, PostgreSQL simple-language full-text search and tag matching. `mode=semantic` explicitly returns HTTP 501 `SEMANTIC_SEARCH_UNAVAILABLE`.
- PR #19's changed files are auth, index, security audit and auth tests. Its CI, organization-policy and quality-gate runs pass, but those tests do not establish TenantDirectory-to-Backend identity propagation or row-level tenant isolation.
- Existing evidence remains that migration #002 lacks `tenant_id`, tenant ownership constraints and RLS; idempotency is not tenant-scoped. `source.user_id` is caller metadata and must not be trusted as identity.

**Disposition:** confirmed multi-tenant authorization blocker. Preserve the existing TenantDirectory as the sole membership/policy authority; do not create a second Tenant registry, trust caller-supplied tenant identifiers, reuse the Task Admission Grant as a Backend credential, or change the protected Backend contract/migration without an approved additive design. Required future proof includes a distinct Backend assertion profile, strict issuer/audience/expiry/key rotation, tenant-scoped idempotency, transaction-local context, RLS or equivalent DB enforcement, connection reset/rollback tests, cross-tenant negative tests and Staging read/write/delete verification.

### PR #606 latest security state

- Exact scanned head: `cd32cbe762da88608c23562476a6d88545c1f1b9`.
- Full History run `47769469685`, job `146462229647`: FAILURE after 7,502 commits scanned (~22.63 MB).
- PR-diff scan, all pre-scan unit tests and merge-resolution scan passed. Merge coverage: 204 merges, 203 eligible, zero unsupported, zero unscanned.
- Seven historical `generic-api-key` coordinates remain: six inherited Main-history fixtures/metadata and one earlier documentation commit containing the full Git blob SHA at this file's historical line 112. Current file uses abbreviated 12-character blob prefixes; changing the current version does not erase the earlier commit from history.
- No matched token values were emitted. Source context classifies these as synthetic test identifiers and Git metadata, not confirmed credentials. The security workflow nevertheless remains FAILED_CLOSED. No allowlist or history rewrite was applied.

## 10. Connected Cloudflare account live runtime audit — read-only, 2026-12-07

The connected Cloudflare account was inspected through read-only Workers API requests. The script list was requested with per_page=100 and returned exactly three Worker scripts:

- chat-gpt111 — settings show secret bindings and a rate limiter only. No service binding or Durable Object binding for the Admission Scheduler, Directory Policy Signer, Platform Admission Signer, Orchestrator Ledger or TenantDirectory is present.
- chat-gpt111-staging — settings show the corresponding secrets, a rate limiter and WRITE_CONTROL Durable Object only. No Admission service bindings, Orchestrator Ledger or TenantDirectory binding is present.
- master-brain-cloud-agent — settings show AgentBudget and AgentSession Durable Objects, a rate limiter and AI binding; no Task Admission service binding is present.

The main Worker was last modified 2026-11-03 and Staging 2026-11-02. None of the candidate Scheduler, Directory Policy Signer or Platform Admission Signer Workers appears in the connected account's script inventory.

**Conclusion:** the Task Admission / Orchestrator Ledger chain is not deployed in the connected Cloudflare account snapshot. The live main Worker lacks the service and Ledger bindings required to submit intents into that chain. Staging has only the legacy WRITE_CONTROL Durable Object among the inspected stateful bindings. This conclusion is scoped to the connected account and the read-only snapshot. Secret values were not read. No Cloudflare resource, binding, secret, setting, deployment or runtime was changed.

Evidence: MB-EV-035 in EVIDENCE_LEDGER.md.
