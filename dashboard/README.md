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

The evidence snapshot separates immutable `main` refs from open candidate PR refs. Backend `main` remains `489d086d...`; its earlier source/test baseline passed 34/34 tests. Backend PR #2 candidate `2c9b95a6ec2ad6af97acbe68315bb9e97603db46` passed exact-head Runtime Build and Contract CI with 43/43 tests, Quality Gate and PR Quality; Root CI and Organization Policy remain fail-closed because the Production checklist is 0 complete / 120 open. The Backend README Idempotency-Key statement still contradicts the route implementation and receiver tests.

Hub PR #54 pins that exact Backend candidate. Its push integration run `47174150940` and PR integration run `47174161027` passed the real Hub `BrainClient` integration against ephemeral PostgreSQL 16 (1 test, 0 failures, 0 skips); Hub quality matrix run `47174161072` passed on Node 22.14, 24 and 26 with npm audit. The test covers concurrent replay, key conflict, optional header behavior, post-commit response loss, process restart, and durable receipt replay.

A cross-repository capability mismatch remains disputed: the Hub advertises `semantic` search but Backend returns HTTP 501 `SEMANTIC_SEARCH_UNAVAILABLE`; hybrid search is tested, semantic is not established. No frozen contract or runtime change was made.

Latest completed PR #561 verification at `f27a98413f1435df43320b7aa8a6164eb97a513c`: Dashboard CI push run `47175584636` and PR run `47175598526` passed 22/22 tests each. Full History Secret Scan run `47175598570` completed successfully: Gitleaks scanned 6,319 commits (~20.18 MB) and reported no leaks; merge-resolution coverage was complete for 189 commits (188 eligible, zero unsupported, zero unscanned). Important limitation: allowlist-necessity proof remains UNKNOWN / NOT RUN because the independent full-coordinate oracle and reviewed 16-scan legacy allowlist matrix are not implemented. A successful baseline scan is not proof that every historical allowlist exception is necessary. See [Dashboard Evidence Refresh](../docs/architecture/2026-12-03-dashboard-evidence-refresh.md) for exact refs and run IDs.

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
