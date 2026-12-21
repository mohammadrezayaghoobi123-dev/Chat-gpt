# Staging Topology Conformance Gate — 2026-12-21

## Purpose and scope

This gate separates two claims that must never be conflated:

1. **Source-graph conformance:** the canonical five-Worker graph matches the five checked-in Wrangler configurations for Root/default and Staging.
2. **Live Staging conformance:** the connected Cloudflare account's read-only inventory contains the Workers, Durable Object classes, and service bindings required by that graph.

The scope is limited to `mohammadrezayaghoobi123-dev/Chat-gpt`, under `cloud-engineering-connector`. It is not yet a cross-repository Master Brain topology gate.

## Executable interface

Run from `cloud-engineering-connector`:

```powershell
npm run check:topology
node --test test/topology-conformance.test.js
```

The command emits a JSON report. Exit code `0` means the topology evidence has no blockers. Exit code `2` means the gate correctly found a release-blocking topology gap. Exit code `1` or another unexpected non-zero code indicates an execution or input error; it must not be interpreted as a topology result.

The command is read-only. It does not call Cloudflare, provision resources, modify Wrangler configuration, deploy, migrate, or access secrets. Live observations are an explicitly dated snapshot in `topology_conformance_manifest_2026-12-21.json`; the gate enforces a one-calendar-day freshness window (with one day of UTC/local-date boundary tolerance) and blocks stale or malformed dates. Refresh that evidence through a separate authorized read-only inventory before treating it as current. The manual-only `connector-staging-release.yml` workflow now runs this gate after the exact-SHA/explicit-Staging confirmation and before the credentialed Cloudflare preflight; the current exit code `2` therefore stops the release path before any deploy step.

## Exact baseline and result

- Source baseline inspected: commit prefix `61a51746836f`.
- Live inventory observation: `2026-12-21`.
- Source graph: **CONFORMANT** — all five Worker configurations match the canonical Root/default and Staging graph.
- Live Staging topology: **BLOCKED**.

The current snapshot records:

| Evidence class | Result |
|---|---:|
| Expected Staging Workers | 5 |
| Observed Staging Workers | 1 |
| Missing Staging Workers | 4 |
| Expected Durable Object classes | 7 |
| Observed required classes | 1 (`WriteControl`) |
| Missing Durable Object classes | 6 |
| Expected service edges | 4 |
| Confirmed missing service edges | 2 |
| Service edges unobservable because the Scheduler Worker is absent | 2 |

The four missing Workers are:

- `chat-gpt111-admission-signer-staging`
- `master-brain-platform-admission-signer-staging`
- `chat-gpt111-staging-platform-admission-directory-signer`
- `chat-gpt111-staging-platform-admission-scheduler`

The six missing Durable Object classes are:

- `AdmissionIntentQueue`
- `AdmissionIssuanceRegistry`
- `KnowledgeStore`
- `OrchestratorLedger`
- `TenantDirectory`
- `TenantRegistry`

The two service edges confirmed absent from the observed Connector Staging Worker are its `ADMISSION_SIGNER` and `PLATFORM_ADMISSION_SCHEDULER` bindings. The Scheduler's two outgoing signer edges remain **unobservable**, not presumed absent, because the Scheduler Worker itself was not present in the inventory.

The connected account was identified by the user as the intended authoritative Staging account, but account identity was not independently verified. This remains a separate blocker.

## Safety and interpretation

- `sourceGraphConformant=true` does **not** mean Workers are deployed or reachable.
- `topologyConformant=false` and `deploymentAuthorized=false` are the expected current outcomes.
- The snapshot covers only resources visible through the connected account at observation time. It does not prove organization-wide absence.
- A green topology result would not by itself prove runtime reachability, data isolation, issuer/key custody, terminalization correctness, rollback authority, or Production readiness.
- Root/default and Main/Production remain outside the live remediation scope.
- Do not resolve these blockers by changing bindings or provisioning resources until namespace ownership, migration compatibility, staging isolation, service authorization, and rollback authority have separate evidence and approval.

## Test coverage

The tests exercise the real five Wrangler files and verify:

1. Exact Root/default and Staging source-graph agreement with the canonical manifest.
2. The live gate remains blocked with the current observed gaps.
3. A changed canonical Worker name is detected as source drift.
4. The CLI emits machine-readable JSON and returns the explicit blocking exit code.

The TOML reader intentionally handles only the simple declaration forms used by the inspected Wrangler files. If Wrangler configuration syntax or layout changes, update the parser and tests together; do not silently infer omitted fields.


## Implementation verification — local isolated worktree

- TDD red was observed: the new source-graph and release-gate tests failed against the unimplemented evaluator / missing workflow step for the expected reasons; after implementation, the focused topology suite passed **5/5** and the Staging workflow contract suite passed **12/12**.
- Full Node test suite: `npm run test:node` passed **343/343**.
- JavaScript syntax checks passed for the evaluator, CLI, and both changed test files; the package and manifest JSON parsed successfully.
- `npm run check:topology` returned the intentional blocking exit code **2** with `sourceGraphConformant=true`, `topologyConformant=false`, and `deploymentAuthorized=false`.
- Full `npm test` did not complete: after the Node suite passed, it stopped because `vitest` was not installed in the isolated worktree. `npm ci --no-audit --no-fund` exceeded the 120-second local execution limit. No claim is made that the Vitest suites or Wrangler dry-run checks passed locally.
- No merge, push, deployment, live Cloudflare mutation, migration, secret/key operation, Main/Production change, or Actor Write occurred during this work.
