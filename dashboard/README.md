# Master Brain Atomic Dashboard

A dependency-free, responsive, read-only architecture console.

## Scope

This first dashboard slice provides five navigable views:

1. Command Center
2. Atomic Architecture
3. Intelligence Layer
4. Proof & Audit
5. Engineering Operations

The UI is an evidence-pinned read model, not an operational control plane. The central proof/reconciliation graphic is a target-architecture marker; it does not assert that a live Trusted Reconciliation Authority is deployed. It does not call service APIs, execute agents, write memory, mutate GitHub, change Cloudflare resources, or deploy.

## Evidence model

The initial snapshot is pinned to Chat-gpt@c17d5385a62d2d1ea3be7ff7577b52be7ffafb8b and the cross-repository boundary audit dated 2026-12-03. Statuses are deliberately conservative:

- implemented-source: source implementation exists; this is not runtime acceptance.
- source-test-supported: source and focused tests support the behavior; this is not proof of deployed runtime behavior.
- not-established: required evidence or a cross-system contract is missing.
- not-present: the referenced live inventory did not contain the required runtime component.
- unknown: available evidence cannot establish the state.
- not-authorized: an operation is explicitly outside the approved release boundary.

The overview exposes the exact immutable source revisions for Chat-gpt, Master_Brain, and Master-Brain-MCP-Hub. The snapshot does not claim live telemetry; repository refs and unresolved findings are shown separately from runtime health.

The evidence snapshot separates immutable `main` refs from open candidate PR refs. Backend `main` remains `489d086d...`. Backend PR #2 candidate `9b0442920d9e69edb90797e44ed0763891f8b220` is 83 commits ahead / 0 behind at latest comparison. Its documentation-only hostile-review refresh pins the current source blobs and confirms the optional `Idempotency-Key` behavior in `PROJECT_STATE.md`; the Backend README contains no Idempotency-Key claim, so the earlier Dashboard sentence alleging a README contradiction was stale and is corrected here. Exact-head Runtime Build and Contract CI push run `47177253794` and PR run `47177265117` both succeeded; Quality Gate `47177265200` and PR Quality Checks `47177265261` succeeded. Root PR CI `47177265148` remains fail-closed because the Production checklist is 0 complete / 120 open.

Hub PR #54 originally pinned Backend commit `2c9b95a6ec2ad6af97acbe68315bb9e97603db46`. A later exact-head refresh supersedes that pin: Hub PR #54 now pins current Backend PR #2 HEAD `9b0442920d9e69edb90797e44ed0763891f8b220` from Hub commit `74d5a7f5c91b2847c571a73a5b12d0e86b42a609`. The updated PR integration run `47181286188` passed the real Hub `BrainClient` test 1/1, 0 failures, 0 skips against that exact Backend SHA using ephemeral PostgreSQL 16; the job log confirms the checked-out Backend HEAD and immutable-SHA assertion. Hub CI run `47181285849` passed the Node 22.14, 24 and 26 quality matrix and npm audit. The older runs `47174150940`, `47174161027`, and `47174161072` remain historical evidence for the earlier pin only.

A cross-repository capability mismatch remains disputed: the Hub advertises `semantic` search but Backend returns HTTP 501 `SEMANTIC_SEARCH_UNAVAILABLE`; hybrid search is tested, semantic is not established. No frozen contract or runtime change was made.

Latest completed PR #561 verification at `82be0a6f21cb3ac3e80167c4a5b2f051929f991b`: Dashboard CI run `47179066915` passed 22/22 tests. Full History Secret Scan run `47179067026` completed successfully: Gitleaks scanned 6,326 commits (~20.19 MB) and reported no leaks; merge-resolution coverage was complete for 189 commits (188 eligible, zero unsupported, zero unscanned). Important limitation: allowlist-necessity proof remains UNKNOWN / NOT RUN because the independent full-coordinate oracle and reviewed 16-scan legacy allowlist matrix are not implemented. A successful baseline scan is not proof that every historical allowlist exception is necessary. Subsequent documentation-only commits require fresh exact-head CI and secret scan. See [Dashboard Evidence Refresh](../docs/architecture/2026-12-03-dashboard-evidence-refresh.md) for exact refs and run IDs.

## Local preview and verification

Requires Node.js 22 or newer.

From this directory, run:

```sh
npm run check
npm test
python -m http.server 4173
```

Open `http://localhost:4173` in a browser. The preview is static and requires no API credentials or third-party font service.

GitHub Actions runs the same syntax and contract checks on changes to this dashboard. A passing CI run verifies the static dashboard contract only; it does not establish live service connectivity, staging acceptance, or production readiness. CI does not launch a real browser or perform screen-reader and cross-viewport acceptance; browser-level review remains a release-readiness gate.

## Next integration gates

Do not connect live services until the versioned identity and ownership model is approved. The current design proposals are documented in [Identity and Ownership Contract Draft v0.1](../docs/architecture/MASTER_BRAIN_IDENTITY_OWNERSHIP_CONTRACT_DRAFT_V0.md) and [Task Admission and OpenClaw Lease Fencing Contract Draft v0.1](../docs/architecture/MASTER_BRAIN_TASK_ADMISSION_OPENCLAW_LEASE_CONTRACT_DRAFT_V0.md); both are explicitly not approved and grant no authority. Before any activation proposal, run the recorded internal hostile-verification passes and attach exact source/test/runtime evidence. No independent human reviewer is assumed by this workflow. Then define read-only, versioned adapters for each service boundary, add contract tests, and pin the evidence freshness and provenance for every displayed status.

Production authorization remains NONE.

The evidence inventory also records the account's `openclaw` repository as a fork of upstream `openclaw/openclaw`. Its bundled `gbrain` extension connects to the separate `garrytan/gbrain` project, not this repository's `Master_Brain` Backend. The bundled `llm-task` tool is a generic JSON-only model task tool, and `openclaw-id-access` is the OpenClaw remote-access UI; none establishes Master_Brain tenant authorization, Task Admission, Lease Fencing, or a privileged executor binding.

### Evidence refresh — exact candidate heads verified 2026-12-03

- Backend PR #2 exact HEAD: `9b0442920d9e69edb90797e44ed0763891f8b220`; documentation-only hostile review pins source blobs for auth, tenant scoping, schema and runtime tests. Push Runtime CI `47177253794` and PR Runtime CI `47177265117` succeeded; Quality Gate `47177265200` and PR Quality `47177265261` succeeded. Root PR CI `47177265148` remains fail-closed at 0/120 Production checklist.
- Backend `PROJECT_STATE.md` blob `2a8c58c4bb49a8f0d8e53c9951adad7f24d12616` explicitly states `Idempotency-Key` is optional and callers must reconcile ambiguous no-key writes. Backend `README.md` blob `188329ca0f41dc4ea2ffdaa562234f64de91130a` contains no Idempotency-Key statement. The previous claim that README contradicted the route was unsupported and has been removed.
- Hub PR #55: https://github.com/mohammadrezayaghoobi123-dev/Master-Brain-MCP-Hub/pull/55; documentation-only source-pinned hostile review, commit `ebb2992d5419062a5556c5cdab63c9b4d99fe088`. It records the Hub's advertised semantic mode versus Backend's tested 501 rejection and presents three resolution options. No option was selected without owner approval.
- Hub PR #54 remains the candidate integration workflow and does not resolve semantic search. Hub PR #55 is a separate documentation-only Draft; both remain unmerged.
- Semantic search remains `DISPUTED / NOT ESTABLISHED`; hybrid integration does not prove semantic retrieval.
