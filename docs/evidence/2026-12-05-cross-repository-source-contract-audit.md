# Cross-Repository Source and Contract Audit

> **Historical evidence notice (2026-12-07):** This file records a prior source/PR snapshot. Owner decision MB-DEC-009 preserves OpenClaw as an optional, deferred runtime adapter; no active runtime or reliable access is established. References below remain historical evidence and do not imply an active connection, critical-path dependency or authorization to activate.


- **Date:** 2026-12-05
- **Disposition:** INTEGRATION INCOMPLETE / NOT RELEASE-READY
- **Scope:** Master_Brain Backend, Master-Brain-MCP-Hub, Chat-gpt Orchestrator, OpenClaw
- **Method:** Exact-ref GitHub source reads, PR metadata, changed-file inventory, exact-head workflow lookup
- **Safety:** No secrets read; no main branch, runtime, local installation, migration, Cloudflare resource, or Production state changed

## 1. Immutable refs used

| Component | Repository / PR | Exact source ref |
|---|---|---|
| Backend runtime | Master_Brain PR #19 | `5befeb7d08cc9c268e8025b8ff49d2c649268453` |
| Backend governance base | Master_Brain PR #2 | `fa99a5e662d8c6d903296af4ee670beb4131df6a` |
| MCP Hub client baseline | Master-Brain-MCP-Hub main | `07c0a5c392a50fbd1b4adde93be033f406e76243` |
| MCP Hub integration | MCP Hub PR #54 | `7ec71e1538de83d657a9ef645892ec45c33a55f2` |
| MCP Hub semantic audit | MCP Hub PR #55 | `82d6c64aeccdf892e1d52b852bfdacf22c027f75` |
| OpenClaw upstream sync candidate | OpenClaw PR #4 | `6a27c358fd6ccffdaa274b0760eb99085835b588` |
| OpenClaw retry-policy tests | OpenClaw PR #5 | `7043062c4542f13678d69e2a11ebf3d9bc5343a7` |

## 2. Backend — multi-tenant isolation is not established

### Source facts

- PR #19 `infra/src/auth.js` blob: `3ca59b1b1463ec99c383810a7016deeefae43e69`.
  - `createAuthMiddleware` validates one configured `API_TOKEN` and accepts a matching Bearer token.
  - The middleware records authentication failure reasons but does not derive an end-user or tenant identity.
- PR #19 `infra/src/index.js` blob: `2af03c436e04f9a522abd81d06e7ad79eeb976b5`.
  - BrainEntry create inserts `type, content, summary, tags, source, metadata`; no tenant ownership column or server-derived tenant predicate appears in the inspected route.
  - Recent/search/statistics queries read the shared `brain_entries` relation without a tenant predicate.
  - Delete executes `DELETE FROM brain_entries WHERE id = $1::uuid`; no tenant ownership predicate appears.
  - Search mode `semantic` returns HTTP 501 with `SEMANTIC_SEARCH_UNAVAILABLE`; keyword and hybrid are implemented with text matching/full-text/tag matching.
- PR #19 `infra/src/security-audit.js` blob: `71ebfe186e58ce44519abf552f7a76396a8da01b`; audit events omit sensitive request fields as designed.
- The Backend PR #19 description records exact-head Runtime Build/Contract CI 46/46, PostgreSQL 16 integration, container build/health smoke, root CI, Quality Gate, and Organization Policy success. The exact-head workflow lookup returned CI run `47403690974`, org-policy run `47403690912`, and Quality Gate run `47403691013`, all SUCCESS.

### Finding BRAIN-TENANT-01 — Critical authority gap

The current shared Bearer token proves possession of a service credential, not which principal or tenant is making a request. The BrainEntry create/read/search/stats/delete paths inspected do not bind data to a verified tenant. Descriptive `source.user_id` and `source.project` values are client-supplied metadata and cannot establish authorization.

**Required repair:** introduce a versioned authenticated identity context derived server-side from an independently verified principal plus TenantDirectory membership/policy receipt. Enforce tenant scope on every read/write/query/delete/export/secondary index/idempotency path. Add database-level defense in depth only after the actual schema/migration and PostgreSQL connection/session model are inspected. No tenant migration or backfill is authorized in this task.

### Additional data boundary

Legacy `/memory/*` and canonical `/api/brain/*` remain distinct data families. No implicit dual-write, ID mapping, or migration is permitted.

## 3. MCP Hub — client contract is stronger than Backend capability

- Main README states the Hub is a typed MCP edge/client and explicit `brain_observe` is required; stdio does not passively expose the full conversation transcript.
- `src/brain/client.ts` blob `847199aa1f0c623749227e5ecb1c4b2132e5d6f2` allows `semantic | keyword | hybrid` and sends the selected mode to Backend.
- `CONTRACTS/api_contract.md` blob `dc6013c1bd578cfd9a93aaac0c9664792c590377` documents the same three modes.
- Backend runtime returns HTTP 501 for semantic mode.

### Finding HUB-SEMANTIC-01 — Advertised capability mismatch

The client/API contract advertises semantic retrieval while the pinned Backend explicitly rejects it. A green Hub↔Backend integration workflow does not close this mismatch if the test contract only proves the supported BrainEntry endpoints.

PR #55 records the mismatch and leaves the product choice unresolved. Do not silently downgrade semantic requests to hybrid/keyword and do not claim semantic retrieval is implemented. Keep the semantic feature blocked until the owner selects a versioned capability narrowing, actual semantic implementation, or explicit unsupported behavior.

### Verified integration boundary

Hub PR #54 exact-head integration run `47404379794` and Hub CI `47404379765` succeeded against the pinned Backend PR #19 SHA. This proves only that tested BrainEntry client/API behavior works against that exact candidate; it does not prove tenant isolation, semantic retrieval, Task Admission, OpenClaw execution, or Production readiness.

## 4. OpenClaw — upstream synchronization and runtime compatibility

- PR #4 is an upstream synchronization candidate with 13,052 changed files and +633,507 / -246,178 lines according to PR metadata. The file-list connector returned a capped 3,000-path sample, not the complete inventory.
- PR #4 head `6a27c358fd6ccffdaa274b0760eb99085835b588` has no workflow runs returned for that exact SHA.
- PR #5 head `7043062c4542f13678d69e2a11ebf3d9bc5343a7` also has no workflow runs returned for that exact SHA and is based on PR #4.
- OpenClaw PR #4 `package.json` blob `7911f1b9b768fe6a15363bf0c37ebf80a0790c79` reports version `2026.12.1`, update-admission protocol 1, update-preflight protocol 1, state schema version 41, and Node engine `>=24.16.0 <25 || >=26.1.0`.
- PR #5 `src/agents/agent-project-settings.test.ts` blob `6b16ea2aeca15aab72ed72c49b5772fa27beecff` is a test-only provider retry policy matrix.

### Finding OPENCLAW-UPSTREAM-01 — Candidate not accepted

No exact-head workflow evidence exists for either PR #4 or PR #5 at this inspection. The base sync changes a very large runtime surface and schema version. The retry test cannot be accepted independently of its unverified base. Keep both blocked until upstream ancestry, full exact-head CI, install/build/update/migration compatibility, and local configuration preservation are verified. No local installation or gateway change is authorized.

## 5. Cross-system release dependency graph

```text
Verified Principal
      |
TenantDirectory identity + policy receipt
      |
Platform Admission Signer (independent)
      |
OrchestratorLedger (Task / Lease / Outbox)
      |
Narrow executor contract
      |
OpenClaw

MCP Hub (typed client) ---> Backend BrainEntry authority
```

The Brain memory plane and execution plane remain separate. A common correlation ID does not merge their data ownership, authorization, credentials, or transaction domains.

## 6. Candidate workflow evidence

| Candidate | Exact-head evidence observed | Meaning |
|---|---|---|
| Backend PR #19 | CI, org-policy, Quality Gate SUCCESS | Candidate-level source checks only; tenant isolation not established |
| Hub PR #54 | Hub CI and pinned Backend integration SUCCESS | Tested BrainEntry contract only |
| Hub PR #55 | Hub CI and pinned integration SUCCESS | Does not implement semantic retrieval; records HTTP 501 mismatch |
| OpenClaw PR #4 | No runs returned | UNKNOWN |
| OpenClaw PR #5 | No runs returned | UNKNOWN |
| Chat-gpt PR #557/#426 | Both CI and full-history scans SUCCESS on exact candidate SHAs | Does not resolve divergent implementation; #596 closes the proof-verifier slice but not the production issuer gap |
| Chat-gpt PR #596 | Exact-head Connector CI and Full History Secret Scan SUCCESS | Proof-verification/Ledger-binding source slice only; no production signer path |

## 7. Required repair order

1. Complete Platform Admission Signer issuance and Ledger consumer contract on the isolated Chat-gpt branch; preserve the existing Execution Start signer domain.
2. Build Backend identity federation and tenant-enforced BrainEntry data isolation with tests covering create/read/search/stats/delete/idempotency and authorization races.
3. Reconcile MCP Hub API schemas, capability negotiation, stable error mapping, and explicit observation semantics against the exact Backend contract.
4. Verify OpenClaw upstream sync and update/migration compatibility before any future task-bound adapter activation. MB-DEC-009 preserves optional/deferred scope; the detailed adapter identity/tenancy contract remains an implementation gate, not permission to activate.
5. Pin all four repositories to immutable SHAs and run cross-repository contract tests. Any missing exact-SHA or runtime evidence remains UNKNOWN and blocks release.

No merge, deployment, live migration, Cloudflare resource mutation, secret provisioning, or Production operation is authorized.
