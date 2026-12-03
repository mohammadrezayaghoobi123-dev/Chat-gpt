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

The 2026-12-03 evidence refresh records a Backend README contradiction about the optional BrainEntry Idempotency-Key, a successful 34/34 Runtime Build and Contract CI run on the unchanged Backend source/test blobs, and a failed legacy Backend CI workflow whose API response exposed no job-level details. The source/test evidence supports the optional header; the README conflict and legacy CI failure remain unresolved. The separate Backend Quality Gate and Hub CI successes do not override the failed workflow.

Latest PR #561 verification at `c82b8a87027e470a90ae85c21318344657d9d5ee`: Dashboard CI run `47156982907` and push CI run `47156967388` passed 20/20 tests each. Full History Secret Scan run `47156982863` completed successfully: Gitleaks scanned 6,305 commits (about 20.16 MB) and reported no leaks; merge-resolution coverage was complete for 189 commits (188 eligible, zero unsupported, zero unscanned). Important limitation: allowlist-necessity proof was NOT RUN because the independent full-coordinate oracle and reviewed 16-scan legacy allowlist matrix are not implemented. Its state remains UNKNOWN; a successful baseline scan is not proof that every historical allowlist exception is necessary. See [Dashboard Evidence Refresh](../docs/architecture/2026-12-03-dashboard-evidence-refresh.md) for exact refs and run IDs.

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
