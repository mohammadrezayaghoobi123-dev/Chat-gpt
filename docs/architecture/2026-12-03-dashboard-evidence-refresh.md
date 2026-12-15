# Dashboard Evidence Refresh — 2026-12-03

> **Historical evidence notice — 2026-12-06:** This document records an earlier repository and architecture snapshot. External agent-runtime references, including any OpenClaw executor scope or acceptance criteria, are historical provenance only and are superseded by the owner decision excluding external runtimes. They are not current components, dependencies, blockers, or authorization. The current bounded executor boundary is the tenant-scoped Executor Gateway inside Chat-gpt. Do not use this snapshot as current-state evidence without exact-head revalidation.


- **Purpose:** Revalidate the dashboard's cross-repository source references and record contradictions discovered during hostile review.
- **Method:** Read-only GitHub source, tree, test, workflow, and run inspection.
- **Write boundary:** Dashboard changes are isolated to this Chat-gpt branch. A separate Hub PR #54 changes only its CI workflow to pin the Backend candidate; Backend source is not modified in this evidence pass. All `main` branches remain unchanged.
- **Production / Staging authorization:** NONE.

## 1. Immutable repository references

| Repository | Main commit inspected | Evidence |
|---|---|---|
| `Chat-gpt` | `c17d5385a62d2d1ea3be7ff7577b52be7ffafb8b` | Current dashboard baseline and integration-boundary audit |
| `Master_Brain` | `489d086d38f46165084c7b6c5bf918be83f9fa0a` | Backend runtime source, README, and integration tests |
| `Master-Brain-MCP-Hub` | `07c0a5c392a50fbd1b4adde93be033f406e76243` | Hub source, integration test, and pinned Backend integration workflow |

Relevant exact blobs:

- Backend runtime: `infra/src/index.js` — `98e2dbcd320a5280904988041971eac77b6a6a5e`
- Backend runtime integration tests: `infra/test/runtime.integration.test.js` — `76b48f557c9ecaa04c85a00192fb17b33d84e52b`
- Hub-to-Backend integration workflow: `.github/workflows/backend-contract-integration.yml` — `c812a50fc3211674defdbf9e55e4f109970bd199`
- Hub integration test: `tests/brain-backend.integration.test.ts` — `f16b1b4b314907ef681300040e3034626dca28ca`

The Hub integration workflow pins the Backend checkout to `489d086d38f46165084c7b6c5bf918be83f9fa0a`; this is an immutable source-level integration target, not proof of a deployed service.

## 2. CI evidence — do not collapse independent results

| Repository / workflow | Run | Result | Safe conclusion |
|---|---:|---|---|
| Chat-gpt Dashboard CI | `47151281878` | SUCCESS | Dashboard syntax and contract tests passed on PR head `2b59d06f5e57c88110f79e87f80955111beac1b4` |
| Chat-gpt Full History Secret Scan | `47151281847` | SUCCESS | Configured history scan completed; not a general security certification |
| Master_Brain Runtime Build and Contract CI | `46892196352` | SUCCESS | 34/34 tests passed on parent `a2ac64f2`; the Backend source and integration-test blob SHAs are identical in current main `489d086` |
| Master_Brain Quality Gate | `46991722261` | SUCCESS | The configured Quality Gate passed |
| Master_Brain legacy `.github/workflows/ci.yml` | `46991719737` | FAILURE | Workflow run failed; GitHub API exposed zero jobs, so the cause is UNKNOWN |
| Master-Brain-MCP-Hub CI | `46992408282` | SUCCESS | Hub CI passed on the inspected main commit |

A successful Quality Gate does not erase the separate failed CI workflow. No root cause is assigned without job-level evidence.

## 3. Backend Idempotency-Key contradiction

The current Backend source at `infra/src/index.js` handles `POST /api/brain/entries` as follows:

- The source explicitly describes `Idempotency-Key` as an optional extension (lines 246–249).
- When supplied, the key is validated and receiver-side replay/conflict handling is applied.
- When absent, the request proceeds through the normal insert path without creating an idempotency receipt.
- The no-header receiver test executed successfully in Runtime Build and Contract CI run `46892196352` (34/34 tests); its source and test blobs are unchanged in current main.

The receiver-level test `infra/test/runtime.integration.test.js` includes a test named `canonical BrainEntry POST accepts the frozen contract without an Idempotency-Key header` (starting at line 222).

Runtime Build and Contract CI run `46892196352` executed this test on parent commit `a2ac64f2b6d602059f7a3b2c9f31c7a4e6bc8104`: 34 tests passed, zero failed, and the PostgreSQL contract job completed successfully. The current main commit `489d086d38f46165084c7b6c5bf918be83f9fa0a` is one docs-only commit ahead; the compare result contains only `infra/README.md`, and the `infra/src/index.js` and `infra/test/runtime.integration.test.js` blob SHAs are identical across both commits. Therefore the successful runtime-test evidence applies to the unchanged source and test blobs in current main.

However, a later section of `infra/README.md` says the canonical Brain API requires a valid idempotency key. That statement conflicts with both the current route implementation and the executed no-header integration test.

**Disposition:** source and test behavior support an optional header; the README inconsistency remains an owner-side documentation defect. No change was made to the Backend repository.

## 4. Task Admission, Lease, and OpenClaw boundary

The inspected `Master_Brain` and `Master-Brain-MCP-Hub` main trees did not expose a path-named Task Admission, Lease, Ledger, TenantDirectory, or OpenClaw executor implementation. This inventory observation is not a claim that no equivalent symbol can exist anywhere else.

The existing cross-repository boundary audit records source-level Worker/Ledger code in `Chat-gpt`, but no verified deployed Ledger/TenantDirectory namespace or end-to-end OpenClaw Task/Lease binding. Therefore:

- Task Admission runtime authority: **NOT ESTABLISHED / NOT AUTHORIZED**
- Receiver-side Lease Fencing: **NOT ESTABLISHED / NOT AUTHORIZED**
- Tenant authorization and cross-system identity: **NOT ESTABLISHED**
- Privileged OpenClaw executor binding: **NOT ESTABLISHED / NOT AUTHORIZED**

Do not activate these paths or infer runtime authority from source exports, design documents, or passing dashboard tests.

## 5. Dashboard acceptance boundary

- Repository provenance is now represented explicitly in the overview.
- The evidence panel is a dated snapshot, not live telemetry.
- Browser-level keyboard, screen-reader, and cross-viewport acceptance remains pending because this branch has no approved preview deployment.
- No service adapters, secrets, Staging mutations, Production mutations, merges, or deployments are authorized by this refresh.
- Internal hostile checks are recorded as internal verification only; no independent human reviewer is assumed.

## 6. Next atomic actions

1. Reconcile the Backend README statement in the owning repository through its normal isolated change process.
2. Diagnose the failed legacy Backend CI workflow from an available run/check log; retain UNKNOWN until attributable evidence exists.
3. Complete browser accessibility and viewport acceptance against a non-production preview without changing Production.
4. Locate and verify the actual Task/Lease receiver seam and OpenClaw executor binding before designing any live adapter.
5. Keep PR #561 Draft until all required dashboard acceptance gates have evidence.

## 7. Previous PR #561 verification — exact head `c82b8a87027e470a90ae85c21318344657d9d5ee`

| Control | Run | Result | Bounded conclusion |
|---|---:|---|---|
| Dashboard CI (pull request) | `47156982907` | SUCCESS | JavaScript syntax and 20/20 dashboard contract tests passed |
| Dashboard CI (push) | `47156967388` | SUCCESS | 20/20 dashboard contract tests passed |
| Full History Secret Scan | `47156982863` | SUCCESS | Gitleaks scanned 6,305 commits (~20.16 MB); no leaks found |
| Merge-resolution coverage | Included in `47156982863` | COMPLETE | 189 covered, 188 eligible, 0 unsupported, 0 unscanned |

**Critical limitation — allowlist necessity remains UNKNOWN:** the scan log explicitly reports `NECESSITY_NOT_RUN` because the independent full-coordinate oracle and reviewed 16-scan legacy allowlist matrix are not implemented. A successful baseline scan does not prove that every historical allowlist exception is necessary or safe. Do not describe the allowlist as fully justified or the security review as complete.

The PR remained Draft at this historical checkpoint. Browser-level accessibility and viewport acceptance, live service binding, Task Admission, receiver-side Lease Fencing, tenant authorization, and OpenClaw executor binding remained unverified. No Production or Staging authority was granted.

## 8. OpenClaw repository and extension disambiguation

The account's `mohammadrezayaghoobi123-dev/openclaw` repository is a fork of `openclaw/openclaw`, with inspected main commit `2f5bb506ef61ab6e327df88133bfc68d95e0c90a` (last updated 2026-11-18). The fork relationship is confirmed by GitHub repository metadata; it is not itself proof of a Master_Brain integration.

Relevant bundled extension evidence:

- `extensions/gbrain/README.md` blob `291c6a350038425a8dc3e99be02fe13bb5887e7f` explicitly connects OpenClaw to the separate `garrytan/gbrain` project. This is a name collision, not a connector to `mohammadrezayaghoobi123-dev/Master_Brain`.
- `extensions/llm-task/README.md` blob `f5e1f8711adbf7af0f875d243cf58835b933b1cf` describes an optional generic JSON-only LLM task tool; it does not implement Task Admission or Ledger-owned leases.
- `extensions/openclaw-id-access/openclaw.plugin.json` blob `b6338d250df6f3f6d9bc6a7a56f72392e70e80eb` and `index.ts` blob `d092933ab647a211baab5f3a5e35fb69bf29238f` describe the OpenClaw remote-access Control UI, not a Master_Brain tenant identity issuer or executor authorization system.

**Disposition:** No Master_Brain-specific Task Admission, receiver-side Lease Fencing, or privileged OpenClaw executor binding was found in the inspected fork/extension entry points. Treat all three as **NOT ESTABLISHED / NOT AUTHORIZED**. Do not enable the GBrain extension as a substitute connector and do not infer identity or lease authority from the generic extensions.

## 9. Updated integration boundary

- `Master_Brain` Backend owns canonical BrainEntry persistence; `Master-Brain-MCP-Hub` is the MCP edge and pins the Backend at its current main commit.
- `Chat-gpt` remains the dashboard/orchestration candidate and does not inherit Backend or Hub data authority.
- The OpenClaw fork is an upstream-derived executor platform candidate, not an authenticated Master_Brain executor integration.
- The identity, Task Admission, Lease Fencing, tenant authorization, and result-receipt contracts remain proposals only. No live service binding, credentials, staging mutation, or production operation is authorized.

## 10. Cross-repository candidate integration — 2026-12-03

This section supplements the immutable `main` snapshot above. Candidate PRs are shown separately and must not be mistaken for merged main refs.

### Backend PR #2 candidate

- PR: https://github.com/mohammadrezayaghoobi123-dev/Master_Brain/pull/2
- Exact candidate HEAD at this checkpoint: `2c9b95a6ec2ad6af97acbe68315bb9e97603db46`
- State: OPEN / DRAFT; 82 commits ahead / 0 behind at verification.
- Runtime Build and Contract CI PR run `47172601826`: SUCCESS; 43 tests, 0 failures, 0 skipped.
- Runtime Build and Contract CI push run `47172590448`: SUCCESS.
- Quality Gate `47172601910`: SUCCESS.
- PR Quality `47172601764`: SUCCESS.
- Root CI `47172601741`: FAIL-CLOSED; production checklist 0 complete / 120 open.
- Organization Policy `47172601919`: FAIL-CLOSED only at production readiness and aggregate gate; all non-release checks passed.
- The release checklist was not weakened, edited, or marked complete to obtain green CI.

### Hub PR #54 candidate integration

- PR: https://github.com/mohammadrezayaghoobi123-dev/Master-Brain-MCP-Hub/pull/54
- Exact Hub HEAD at this checkpoint: `086c551a2e062410b8bb411d9900c47719b2d2ef`
- Immutable Backend candidate pin at this checkpoint: `2c9b95a6ec2ad6af97acbe68315bb9e97603db46`
- State: OPEN / DRAFT; 2 commits ahead / 0 behind at verification.
- Push integration `47174150940`: SUCCESS.
- PR integration `47174161027`: SUCCESS.
- Hub CI `47174161072`: SUCCESS on Node 22.14, 24 and 26; npm audit passed.
- The real Hub `BrainClient` test passed 1/1, zero failures, zero skips. It used ephemeral PostgreSQL 16 and exercised authenticated access, concurrent and sequential replay, optional Idempotency-Key behavior, conflict rejection, post-commit response loss, Backend restart, durable receipt replay, reads, and cleanup.
- The workflow's Backend checkout step is explicitly named candidate snapshot; it verifies the exact immutable SHA before running the test.

### Disputed search capability

The Hub's search Zod schema, MCP tool definition, TypeScript result type, and API contract advertise `semantic` mode. The Backend candidate explicitly returns HTTP 501 `SEMANTIC_SEARCH_UNAVAILABLE`; its implemented modes are `keyword` and `hybrid`. The real integration test exercises `hybrid`, not semantic. Therefore semantic search is **DISPUTED / NOT ESTABLISHED** end-to-end. No runtime or frozen API contract change was made; owner approval is required before changing this capability contract.

### OpenClaw boundary revalidation

The fork's inspected main extensions remain distinct products:
- `gbrain` connects to `garrytan/gbrain`, not this Master_Brain Backend.
- `llm-task` is a generic JSON-only model tool, not Task Admission or Lease authority.
- `openclaw-id-access` is the OpenClaw Control UI remote-access page using Gateway-owned `openclawId.*` methods, not Master Brain tenant identity.

No Master Brain-specific Task Admission, receiver-side Lease Fencing, tenant authorization, or privileged executor binding is established. OpenClaw remains untrusted and unprivileged.

### Most recent completed Dashboard verification — exact head `f27a98413f1435df43320b7aa8a6164eb97a513c`

- Dashboard CI push run `47175584636`: SUCCESS, 22/22 tests.
- Dashboard CI PR run `47175598526`: SUCCESS, 22/22 tests.
- Full History Secret Scan `47175598570`: SUCCESS, 6,319 commits scanned (~20.18 MB), no leaks.
- Merge-resolution coverage: 189 covered, 188 eligible, zero unsupported, zero unscanned.
- Allowlist necessity remains UNKNOWN / NOT RUN because the independent full-coordinate oracle and reviewed 16-scan legacy matrix are not implemented.
- This verification covers the exact head above. Subsequent documentation-only evidence refresh commits require their own exact-head CI before being described as verified.

### Safety and disposition

- All Backend, Hub, Dashboard, and OpenClaw `main` refs remain unchanged.
- Backend PR #2, Hub PR #54, and Dashboard PR #561 remain OPEN / DRAFT.
- No merge, Staging mutation, Production operation, credential grant, or privileged OpenClaw binding is authorized.
- Human independent review is not a prerequisite; internal hostile verification is used and is not represented as external independent assurance.

## 11. Exact-head source revalidation and semantic contract review — 2026-12-03

### Backend candidate revalidation

- Backend PR #2 current exact candidate HEAD: `9b0442920d9e69edb90797e44ed0763891f8b220`; 83 commits ahead / 0 behind the immutable Backend `main` ref at last comparison.
- Runtime source remains at blob `d3cb6c62398e2998b2566454b4be8880dbbe5573`; auth source `c0ebe53e86a45e0479a37bc375878becb7d1d6d9`; schema `8aeb9cc9ff6828e42633b4afbfe73cbe3434be85`; runtime integration test `73b8d66e9b011e754af327c1a1a967d2804fa3b7`.
- Exact-head push Runtime CI `47177253794` and PR Runtime CI `47177265117` succeeded. Quality Gate `47177265200` and PR Quality Checks `47177265261` succeeded. Root PR CI `47177265148` remains fail-closed at Production checklist 0/120.
- The hostile source review confirms shared workload-token auth without principal/tenant context, caller-supplied `source.user_id`, no tenant predicates/RLS, and no Task/Lease/Executor result authority.
- Backend `PROJECT_STATE.md` explicitly describes optional idempotency behavior; Backend `README.md` contains no Idempotency-Key statement. Any previous claim of a README contradiction was unsupported and is withdrawn.

### Hub semantic-search contract review

- Hub PR #55: https://github.com/mohammadrezayaghoobi123-dev/Master-Brain-MCP-Hub/pull/55
- Review commit: `ebb2992d5419062a5556c5cdab63c9b4d99fe088`; documentation-only, 1 commit ahead / 0 behind Hub `main`.
- Exact Hub blobs: search schema/tool `eb7ca15ba2868535c2212f510f3f5cbd3235ad2f`; client `847199aa1f0c623749227e5ecb1c4b2132e5d6f2`; result type `dcd83a4526a37f081abe235dacd2ec8076f92338`; API contract `dc6013c1bd578cfd9a93aaac0c9664792c590377`; README `ff87cd81242b0fb04db7fbee13b24c60721118ec`.
- Backend candidate route explicitly returns 501 `SEMANTIC_SEARCH_UNAVAILABLE` for `mode=semantic`, and its runtime integration test asserts this response.
- Finding: semantic search is `DISPUTED / NOT ESTABLISHED`. The real Hub integration's hybrid mode test does not establish semantic retrieval.
- The report presents three options: narrow the Hub capability contract, implement actual semantic retrieval in Backend, or temporarily fail fast in Hub. No option is selected without owner approval; no runtime/API contract changes were made.

### Current candidate and release boundary

- Dashboard PR #561 is updated on its isolated branch with this evidence; it remains OPEN / DRAFT pending exact-head CI.
- Backend PR #2, Hub PR #54, Hub PR #55 and Dashboard PR #561 remain unmerged.
- All main refs remain separate immutable baselines; no main branch or Production resource was changed by this evidence refresh.
- Tenant identity/isolation, Task Admission, receiver-side Lease Generation Fencing, stale-executor rejection, and privileged OpenClaw binding remain NOT ESTABLISHED / NOT AUTHORIZED.
- Production checklist remains 0/120 complete. No merge, deployment, credential grant, or privileged execution is authorized.

### Hub PR #55 CI scope clarification

- Hub PR #55 quality CI `47178443351` succeeded on Node 22.14, 24 and 26 with npm audit.
- Hub PR #55 integration run `47178442594` passed 1/1 real `BrainClient` test, but its log proves it checked out Backend `main` `489d086d38f46165084c7b6c5bf918be83f9fa0a`, not Backend PR #2 candidate.
- Therefore PR #55 CI is not evidence of compatibility with the current Backend candidate. Candidate integration evidence remains Hub PR #54's separate workflow pinned to Backend candidate `2c9b95a6ec2ad6af97acbe68315bb9e97603db46`.
- Neither integration run establishes semantic search. Backend candidate explicitly returns 501 and tests that rejection.

## 12. Exact latest candidate integration refresh — 2026-12-03

### Backend PR #2 candidate and Hub PR #54 pin

- Backend PR #2 exact HEAD: `9b0442920d9e69edb90797e44ed0763891f8b220`.
- Compare from the previously pinned Backend candidate `2c9b95a6ec2ad6af97acbe68315bb9e97603db46` to `9b0442920d9e69edb90797e44ed0763891f8b220`: exactly one commit ahead, one documentation-only file change in `docs/architecture/2026-12-03-task-admission-lease-hostile-review.md`; no Runtime, API, schema, migration, or test source changes.
- Hostile review found Hub PR #54's integration workflow still pinned the earlier Backend commit. The workflow was updated on the isolated Hub PR #54 branch only; exact Hub commit `74d5a7f5c91b2847c571a73a5b12d0e86b42a609`.
- The exact workflow diff is one immutable SHA replacement in `.github/workflows/backend-contract-integration.yml`: Backend pin `2c9b95a6ec2ad6af97acbe68315bb9e97603db46` → `9b0442920d9e69edb90797e44ed0763891f8b220`. The checkout step still verifies `git rev-parse HEAD` equals `BACKEND_COMMIT`; permissions remain `contents: read`, checkout credentials are not persisted, and PostgreSQL is ephemeral.

### Exact-head Hub verification

| Workflow | Run | Result | Evidence |
|---|---:|---|---|
| Hub CI PR | `47181285849` | SUCCESS | Node 22.14, 24 and 26 quality jobs; npm audit passed |
| Hub → Backend candidate integration PR | `47181286188` | SUCCESS | Exact immutable Backend SHA checkout verified; PostgreSQL 16 initialized; real `BrainClient` integration 1/1, 0 failures, 0 skipped |
| Hub → Backend candidate integration push | `47181277865` | IN PROGRESS at last poll | Push duplicate run; PR-event integration is terminal SUCCESS |

The integration job log explicitly shows checkout of Backend HEAD `9b0442920d9e69edb90797e44ed0763891f8b220`, successful exact-SHA assertion, PostgreSQL schema initialization, and `tests/brain-backend.integration.test.ts` passing 1/1. This closes the stale-candidate pin gap for the PR-event integration test.

### Remaining limitations

- The integration proves Hub client compatibility with the current Backend PR candidate for the tested BrainEntry contract only. It does not prove tenant isolation, semantic retrieval, Task Admission, receiver-side Lease Fencing, OpenClaw executor authority, or Production behavior.
- Semantic search remains `DISPUTED / NOT ESTABLISHED`; no owner decision or contract change was made.
- Backend PR #2 remains OPEN / DRAFT; Production checklist remains 0/120 complete / 120 open.
- Hub PR #54, Hub PR #55, and Dashboard PR #561 remain OPEN / DRAFT. No `main` branch, Staging, Production, secrets, credentials, or persistent data were changed.
