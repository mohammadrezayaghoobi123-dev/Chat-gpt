# Brain Backend Runtime Reproducibility and Health Disclosure Audit

- **Date:** 2026-12-18
- **Status:** Static source audit; runtime behavior NOT EXECUTED
- **Parent:** BrainEntry API v1 reconciliation PR #733, parent SHA `172080cf79b73a7b075924c6b9eb076a179dd77c`
- **Scope:** Dependency declaration completeness and unauthenticated health error disclosure in the inspected Brain Backend source.
- **Repository boundary:** Read-only inspection of `Activi-AI/Master_Brain`; no write access or source changes there.
- **No operational changes:** No install, execution, secret change, database change, Cloudflare change, deployment, merge, or production modification.

## 1. Executive finding

Two additional source-level risks were confirmed:

1. **Runtime dependency manifest is incomplete relative to direct imports.** The inspected `infra/package.json` declares only `express` and `pg`, while `infra/src/index.js` directly imports `cors`, `express-rate-limit`, `pino`, `pino-http`, and `swagger-ui-express`; its non-production logger also requires the `pino-pretty` transport. No npm, pnpm, Yarn, or Bun lockfile was found at the inspected `infra/` paths. A clean, isolated install from this manifest is therefore not shown to be reproducible and is expected to fail at module resolution unless dependencies are supplied by an undocumented external environment.

2. **Unauthenticated health endpoint returns raw database error text.** The inspected `GET /health` route is explicitly outside auth middleware and, on database failure, returns `err.message` in the JSON response. This may disclose internal database/connection details to any caller able to reach the endpoint. Actual exposure depends on deployment reachability and database error content, neither of which was tested.

These are static source findings, not proof that the service is currently deployed, reachable, or exploitable.

## 2. Evidence ledger

| Evidence | Observed source | Finding |
|---|---|---|
| Backend package manifest | `infra/package.json`, blob `3a8a11f2f2eae2dba18561c40b1458bfc0909df7` | Direct dependency list contains only `express` and `pg`; scripts are `start: node src/index.js` and `dev: node --watch src/index.js`. |
| Backend runtime | `infra/src/index.js`, blob `a71179201b7f37dc997f26fd5522e0dcdf378f95` | Direct `require()` calls include `cors`, `express-rate-limit`, `pino`, `pino-http`, and `swagger-ui-express`; logger transport references `pino-pretty`. |
| Backend health route | Same runtime blob | `/health` is registered without auth middleware; catch branch responds with `db.error: err.message`. |
| Backend schema | `infra/init.sql`, blob `5986259ca4c9078406868814a381504b4fc96fa2` | Existing persistence schema remains the legacy shared `memory` table; this audit makes no schema or tenant-isolation claim beyond that source snapshot. |
| Lockfile checks | `infra/package-lock.json`, `infra/npm-shrinkwrap.json`, `infra/pnpm-lock.yaml`, `infra/yarn.lock`, `infra/bun.lock`, `infra/bun.lockb` | Each requested path returned GitHub NOT_FOUND in the inspected repository view. This is not an exhaustive proof that no lockfile exists elsewhere in the repository or in an external build environment. |
| Hub package manifest | `Master-Brain-MCP-Hub/package.json`, blob `b5a8ce6f44423065a806680dca0aaa0759d86e6e` | Hub declares its own dependencies; this does not supply missing dependencies to the separate Backend package unless a documented workspace/install boundary exists. |

## 3. Severity and impact

### Finding A — incomplete direct dependency declaration

- **Severity:** High for reproducible build/startup; runtime impact remains unverified.
- **Failure mode:** A clean package install from `infra/package.json` does not install modules imported by `src/index.js`. Node may terminate during module loading before the service begins listening.
- **Blast radius:** Backend startup, CI reproducibility, local recovery, container rebuilds, and incident restoration.
- **Counter-evidence still possible:** A parent workspace, image layer, global module path, or external deployment manifest may inject these packages. None was established in this audit.
- **Required proof:** Clean isolated install using only declared manifests, followed by start/test smoke on a disposable environment. Do not infer success from a developer machine with preinstalled modules.

### Finding B — health error disclosure

- **Severity:** Medium pending reachability and error-content assessment.
- **Failure mode:** A database connection/query failure is serialized into an unauthenticated health response as `err.message`.
- **Potential disclosure:** Hostnames, database names, network paths, TLS/authentication failure details, or other driver-specific diagnostics, depending on the error.
- **Counter-evidence still possible:** Network controls may restrict endpoint access; database driver messages may be generic in the deployed environment. Neither was verified.
- **Required proof:** Fault-injected health test with representative database errors; assert response contains only a stable safe status/code and correlation ID, while detailed diagnostics remain access-controlled and secret-redacted.

## 4. Atomic remediation requirements

### A. Dependency closure

1. Declare every directly imported runtime dependency in `infra/package.json`.
2. Declare `pino-pretty` in the appropriate dependency class if the non-production logger transport is retained.
3. Generate and commit exactly one lockfile using the repository's chosen package manager.
4. Pin Node and package-manager versions in the build contract.
5. Add CI that performs a clean install in an empty environment and executes a module-load/startup smoke test.
6. Verify no undeclared global or parent-workspace dependency is required.

Acceptance is tied to the exact source SHA and includes clean-install logs, dependency-tree evidence, and passing CI. Do not add guessed version numbers in a remediation without resolving the package manager and compatibility matrix.

### B. Health response hardening

1. Keep the public health endpoint minimal and separate liveness from readiness.
2. Never return raw `err.message`, stack traces, SQL diagnostics, connection strings, or secret-bearing fields.
3. Return a stable generic failure code and opaque request/correlation ID.
4. Keep detailed diagnostic logging access-controlled and redact credentials and connection metadata.
5. Add tests for database timeout, authentication failure, DNS failure, and unavailable database.
6. Verify through a staging fault-injection smoke test before any production consideration.

## 5. Interaction with existing PRs

- PR #732 specifies fail-closed authentication containment; it does not implement it.
- PR #733 specifies BrainEntry API v1 reconciliation; it does not implement provider routes or Hub migration.
- This audit adds two distinct source-level concerns: dependency closure and health error disclosure.
- These findings do not resolve the shared-service-principal versus identity-federation decision, tenant membership authority, or row-level data isolation.

## 6. Disposition

- **Direct dependency completeness:** FAIL by static manifest/import comparison.
- **Clean install reproducibility:** UNKNOWN; not executed.
- **Lockfile at inspected infra paths:** NOT FOUND.
- **Health endpoint raw error disclosure:** CONFIRMED in checked-in source.
- **Public reachability / exploitability:** UNKNOWN.
- **Source implementation:** NOT CHANGED.
- **Tests / staging / runtime:** NOT RUN / UNKNOWN.
- **Merge / deployment / production:** NOT PERFORMED.

This document is an evidence-backed audit artifact only. It must not be represented as a repair of the source Backend.
