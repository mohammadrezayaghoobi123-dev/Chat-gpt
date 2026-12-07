# Atomic Integration v2 — Baseline Evidence Snapshot

> **Historical evidence notice (2026-12-07):** This file records a prior source/PR snapshot. Owner decision MB-DEC-009 preserves OpenClaw as an optional, deferred runtime adapter; no active runtime or reliable access is established. OpenClaw references below remain historical source evidence and do not imply an active connection, credential, dependency on the critical path, or authorization to activate.


- **Observation date:** 2026-12-05
- **Purpose:** Pin the repository references and selected source artifacts used to draft the Atomic Integration v2 design.
- **Method:** GitHub read-only API and file retrieval. No secrets, token values, private keys, or Cloudflare secret values were requested or read.
- **Interpretation:** Source presence is not runtime proof. This snapshot is not a full PR census and does not authorize deployment.

## Repository refs

| Repository | Default branch | Exact ref inspected | Last repository metadata update observed |
|---|---|---|---|
| `mohammadrezayaghoobi123-dev/Chat-gpt` | `main` | `c17d5385a62d2d1ea3be7ff7577b52be7ffafb8b` | 2026-12-02T22:18:29Z commit |
| `mohammadrezayaghoobi123-dev/Master_Brain` | `main` | `489d086d38f46165084c7b6c5bf918be83f9fa0a` | 2026-12-02T00:48:42Z repository metadata |
| `mohammadrezayaghoobi123-dev/Master-Brain-MCP-Hub` | `main` | `07c0a5c392a50fbd1b4adde93be033f406e76243` | 2026-11-08T23:11:14Z repository metadata |
| `mohammadrezayaghoobi123-dev/openclaw` | `main` | `2f5bb506ef61ab6e327df88133bfc68d95e0c90a` | 2026-11-18T11:49:07Z repository metadata |

These are exact refs returned during this observation. They must be refreshed before a later integration candidate is assembled.

## Chat-gpt source evidence

| Path | Blob SHA | What was verified |
|---|---|---|
| `docs/architecture/2026-12-03-cross-repository-integration-boundary-audit.md` | `09854a9870b27c3ef637aea6f50e60bd0767f42f` | Existing four-system boundary and unresolved runtime/identity gaps |
| `docs/audits/2026-12-02-cloudflare-runtime-binding-parity.md` | retrieved at main ref | Dated source/configuration versus live binding mismatch |
| `cloud-engineering-connector/orchestrator-ledger.js` | `35662c3f39440e5bf3bcde0e7066100b5babc25d` | Ledger task/lease/outbox implementation and candidate selection path |
| `cloud-engineering-connector/identity/tenant-directory.js` | `2551e635a9189702dd5dfadabef62e783ee15571` | Tenant membership/policy schema and version/epoch implementation |
| `cloud-engineering-connector/identity/tenant-context.js` | `e37f6db402505f028f367f15294b72d4ccc876f9` | Authenticated principal and verified tenant-context boundary |
| `cloud-engineering-connector/orchestrator-reconciliation-evidence.js` | `8976dff681fe200653de04c7f30349eab28bfba5` | Reconciliation evidence verifier |
| `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-query-plan.test.js` | retrieved at main ref | EXPLAIN QUERY PLAN index/order assertions for candidate and bounded backfill queries |
| `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-outbox-atomic-receipt.test.js` | `7dacdb01e5d9e15d30d9d8f8184c161346af88b7` | Event-bound Outbox receipt and local atomicity tests |
| `cloud-engineering-connector/package.json` | `cfe6270b65598c65080c9f05ea2c74e2a25e7e17` | Node/Vitest test scripts, audit and Wrangler checks |
| `.github/workflows/connector-ci.yml` | `da98ffd9e747b8400294166527b0681b0230c010` | Connector CI workflow |
| `.github/workflows/secret-history-scan.yml` | `931a5844c65ec386f33b2b75521a853e02518115` | PR/main/scheduled full-history scan workflow |

The source contains candidate-index and query-plan regression coverage. This does not establish that the current live Cloudflare deployment has the required Ledger/TenantDirectory namespaces or that the deployed artifact matches this source SHA.

## Master_Brain Backend evidence

| Path | Blob SHA | What was verified |
|---|---|---|
| `infra/src/index.js` | `98e2dbcd320a5280904988041971eac77b6a6a5e` | Express API, shared Bearer middleware, BrainEntry validation and API routes |
| `infra/src/auth.js` | `c0ebe53e86a45e0479a37bc375878becb7d1d6d9` | Shared-token authentication middleware |
| `infra/migrations/002_brain_entries_contract.sql` | `dc71907fbc5ceb18b025489339eb225f25b37032` | BrainEntry and idempotency tables; no tenant ownership column in this migration |
| `infra/package.json` | `0411ae0150bc98ec8fa4da1e41cbe75afc9fd75f` | Node test command: `npm test` |

**Finding:** The observed BrainEntry table and shared-token middleware do not prove tenant-isolated BrainEntry ownership. `source.user_id` and `source.project` remain metadata, not trusted authorization.

## Master-Brain-MCP-Hub evidence

| Path | Blob SHA | What was verified |
|---|---|---|
| `README.md` | `ff87cd81242b0fb04db7fbee13b24c60721118ec` | Hub is an MCP edge; Auto-Memory is explicit through `brain_observe` |
| `src/brain/client.ts` | `847199aa1f0c623749227e5ecb1c4b2132e5d6f2` | Typed HTTP client, canonical request digest/idempotency and strict response validation |
| `CONTRACTS/api_contract.md` | `dc6013c1bd578cfd9a93aaac0c9664792c590377` | Documented Backend endpoints and shared Bearer contract |
| `tests/brain-backend.integration.test.ts` | `f16b1b4b314907ef681300040e3034626dca28ca` | Opt-in integration harness fails CI when required integration configuration is missing |
| `package.json` | `e70ca2473cd703f90957bf5ae9450d3540380226` | Typecheck, build, lint and Vitest scripts |

**Finding:** The Hub is not a second canonical memory database and cannot passively observe all stdio conversation content. The integration test requires explicit CI configuration to run; absent configuration must not be interpreted as a passing end-to-end test.

## OpenClaw evidence

| Path | Blob SHA | What was verified |
|---|---|---|
| `README.md` | retrieved at exact main ref | Gateway is a local control plane; runtime is independently operated |
| `docs/gateway/authentication.md` | `66cb7b497f5fe0866d43de936c3159e4c2ed70dc` | Model-provider authentication is distinct from Gateway connection authentication |
| `docs/gateway/protocol/auth.md` | `09174f2a937577f02d9aec02ef51e0e521d8b618` | Gateway handshake auth, device identity, pairing and scoped tokens |
| `docs/gateway/config-tools/tool-policy.md` | `c024bdef04d31aa6a585d4ee3aeeaaa302d22eff` | Tool availability and execution authorization are separate policy layers |
| `docs/gateway/configuration.md` | `b3c1b0cb575cafe8f6ede71f163d049f733cee7f` | Strict configuration schema and safe configuration behavior |

The recursive OpenClaw tree response was truncated because the repository is large. This was a targeted documentation inspection, not a full OpenClaw source audit. No Chat-gpt task/lease executor adapter was verified at this snapshot.

## Current classifications

| Claim | Classification |
|---|---|
| Chat-gpt TenantDirectory and Ledger source implementations exist | PROVISIONALLY SUPPORTED |
| Chat-gpt query-plan and Outbox tests exist | PROVISIONALLY SUPPORTED; fresh execution not performed in this documentation-only step |
| Backend BrainEntry receiver idempotency exists in source/schema | PROVISIONALLY SUPPORTED |
| Backend BrainEntry tenant isolation is enforced | NOT ESTABLISHED |
| MCP Hub is a typed Backend client | PROVISIONALLY SUPPORTED |
| MCP Hub passively observes all conversation traffic | REJECTED by documented stdio boundary |
| OpenClaw Gateway has its own authentication and tool policy | PROVISIONALLY SUPPORTED by exact docs |
| OpenClaw identity is bound to Chat-gpt TenantDirectory/Lease | UNKNOWN / NOT ESTABLISHED |
| Live Cloudflare Ledger/TenantDirectory binding parity | UNKNOWN pending fresh read-only runtime inspection |
| Production readiness | NOT APPROVED |

## Safety and completeness

- No secret values or credential material were requested or read.
- No repository other than Chat-gpt was modified.
- No branch, PR, issue, review, workflow, or setting in the external repositories was changed.
- No Cloudflare resource, binding, route, namespace, secret, variable, or deployment was changed.
- No test suite was executed in this documentation-only step; workflow evidence must be collected against exact candidate SHAs later.
- OpenClaw source inspection is partial due to the truncated recursive tree response.


## Owner architecture decision record

### ADR-001 — Brain Backend tenancy

- **Decision date:** 2026-12-05
- **Decision authority:** Project owner decision recorded in the Atomic Integration v2 conversation and applied to PR #584.
- **Selected model:** Multi-Tenant Brain Backend.
- **Isolation profile:** Hybrid logical isolation with mandatory server-side tenant authorization and database-enforced defense in depth.
- **Physical topology:** Shared infrastructure is acceptable initially only if all logical isolation controls are proven. Database-per-Tenant is a future risk-driven option, not an initial requirement.
- **Historical authority snapshot:** TenantDirectory owned membership and policy; Brain Backend owned BrainEntry and receiver idempotency; MCP Hub was a typed client; OrchestratorLedger owned Task/Lease/Outbox. Any executor-runtime reference in this snapshot is superseded by the 2026-12-06 owner scope decision and is not part of the current dependency graph.
- **Critical caveat:** This is a target architecture decision, not an implementation finding. The baseline Backend evidence records shared Bearer middleware and no demonstrated tenant ownership enforcement. Therefore, Backend tenant isolation remains **NOT ESTABLISHED**.
- **Required proof:** exact-ref positive and negative integration tests; cross-tenant CRUD/search/export/replay denial; forged/missing/stale/revoked tenant context rejection; cache/index/vector isolation where applicable; idempotency conflict and concurrency tests; mutation tests; hostile review; exact commit and test-run provenance.
- **Conditional database controls:** verify the actual datastore and deployment/session model before choosing RLS or an equivalent database constraint. PostgreSQL/RLS must not be assumed from the architecture decision.
- **Blocked operations:** no schema migration, live tenant-data mutation, Cloudflare change, deployment, merge, or Production operation is authorized.

### Classification delta

| Claim | Decision / evidence status |
|---|---|
| Owner selected Multi-Tenant as target Backend model | ACCEPTED |
| Existing Backend enforces tenant isolation | NOT ESTABLISHED |
| Database engine supports a particular RLS implementation | UNKNOWN pending current-source/runtime verification |
| Cross-tenant isolation tests pass | UNKNOWN; not run in this documentation amendment |
| Production readiness | NOT APPROVED |
