# Cloudflare Runtime Binding Parity Audit — 2026-12-02

## Verdict

**RELEASE BLOCKER — SOURCE/CONFIGURATION DOES NOT MATCH THE OBSERVED LIVE WORKER BINDINGS.**

This is a read-only evidence record. It does not authorize or perform a deployment, binding mutation, secret change, database migration, or rollback.

## Evidence snapshot

- Repository: `mohammadrezayaghoobi123-dev/Chat-gpt`
- Audited source ref: `main`
- Audited source commit: `2b420e7f6fa07ce4d4729c926ee232572b2bcdf3`
- Source configuration: `cloud-engineering-connector/wrangler.toml`
- Source runtime: `cloud-engineering-connector/worker.js`
- Cloudflare observations: read-only account API queries on 2026-12-02
- No secret values were requested or read.

## Source-side requirements

The current `wrangler.toml` declares:

- KV binding: `OAUTH_KV`
- Durable Object binding/class: `KNOWLEDGE_STORE` / `KnowledgeStore` (migration `v1`)
- Durable Object binding/class: `ORCHESTRATOR_LEDGER` / `OrchestratorLedger` (migration `v2`)
- Durable Object binding/class: `TENANT_DIRECTORY` / `TenantDirectory` (migration `v3`)
- `MCP_RATE_LIMITER`

The current `worker.js` imports the tenant-context and TenantDirectory adapter modules and resolves the adapter using `env.TENANT_DIRECTORY` in the project-action path.

## Observed Production Worker

Worker: `chat-gpt111`

- Latest deployment record: `2026-11-03T14:29:40.273955Z`
- Deployment allocation: 100% to version `b4667a11-aa74-49ca-8d29-2f7b62608de0`
- Observed compatibility date: `2026-10-23`
- Observed bindings include `MCP_RATE_LIMITER` and configured secret-text binding names.
- The observed binding inventory does **not** include `OAUTH_KV`, `KNOWLEDGE_STORE`, `ORCHESTRATOR_LEDGER`, or `TENANT_DIRECTORY`.

## Observed Staging Worker

Worker: `chat-gpt111-staging`

- Latest deployment record: `2026-11-02T19:15:06.136487Z`
- Deployment allocation: 100% to version `2a3283f0-f443-4d51-885c-e30e4ff7434a`
- Observed compatibility date: `2026-10-23`
- Observed bindings include `MCP_RATE_LIMITER` and a separate `WRITE_CONTROL` Durable Object.
- The observed binding inventory does **not** include `OAUTH_KV`, `KNOWLEDGE_STORE`, `ORCHESTRATOR_LEDGER`, or `TENANT_DIRECTORY`.

## Impact assessment

1. The source declares tenant-aware runtime dependencies that are absent from both observed deployed binding inventories.
2. The current Worker project-action path dereferences `env.TENANT_DIRECTORY`; until parity is established, that path cannot be considered deployment-ready.
3. The current main source and the observed deployed Workers are not proven to be the same artifact. Deployment timestamps and version IDs establish the live deployment snapshot, but do not by themselves establish source commit provenance.
4. The absence of bindings is a configuration/runtime parity failure; it is not evidence that the underlying Durable Object migrations have safely run in either environment.
5. The existing Production and Staging deployments must not be overwritten as a shortcut. Namespace creation, migration ordering, secret custody, and rollback compatibility need an explicit release plan.

## Required remediation sequence

1. Freeze deployment and binding changes until the exact source-to-version provenance is recorded.
2. Produce an immutable release candidate from the current main SHA and verify its Wrangler configuration and generated deployment metadata.
3. Reconcile resource identities for KV and all three Durable Object namespaces in Staging. Do not assume that a namespace name or class declaration proves that its migration has been applied.
4. Validate required secrets by presence/permission metadata only; never export secret values into logs or audit documents.
5. Deploy only to Staging through the protected release path after migration and rollback checks.
6. Run bounded positive and negative smoke tests for readiness, OAuth/KV, tenant membership/policy resolution, Ledger access, and read-only/public-read-only behavior.
7. Record exact version IDs, binding inventories, migration markers, and smoke evidence.
8. Only after Staging evidence is complete, separately authorize and plan Production rollout with a retained rollback target.

## Hostile review and falsification conditions

- **Counter-hypothesis:** the live Worker may use a different code path that does not require the missing bindings. This does not resolve the mismatch because current `worker.js` explicitly references `env.TENANT_DIRECTORY`; a bounded runtime probe of the exact route would be needed to establish whether the path is reachable and how it fails.
- **Counter-hypothesis:** the API binding inventory may omit a resource. The read-only Worker settings response returned a complete `bindings` array for each queried Worker. Re-query the exact script settings endpoint if the inventory changes.
- **Falsification:** the finding is falsified only if a fresh live settings snapshot for the exact active deployment shows all required bindings with the intended namespace IDs and the deployed artifact is proven to correspond to the audited source SHA.
- **Unknown:** whether the deployed versions contain all current-main runtime code, whether DO migrations were applied, and whether the live tenant-admission path succeeds remain **UNKNOWN / NOT VERIFIED**.

## Safety boundary

- Read-only Cloudflare API inspection only.
- No secret values read.
- No binding, route, Worker, KV, Durable Object, database, or environment mutation.
- No Staging or Production deployment.
- No claim of successful runtime smoke testing.
