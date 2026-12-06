# Platform Task Admission — Hostile Baseline Evidence

> **Historical evidence notice (2026-12-06):** This file records a prior source/PR snapshot. The owner has removed OpenClaw from the current architecture, integration requirements, acceptance criteria, and dependency graph. Any OpenClaw references below are retained only for historical audit provenance and are not current components, blockers, or authorization.


- **Inspection date:** 2026-12-05
- **Repository:** `mohammadrezayaghoobi123-dev/Chat-gpt`
- **Disposition:** NOT READY — no canonical runtime candidate selected
- **Owner decisions:** Platform-global Scheduler authority approved; independent Platform Admission Signer (architecture B) approved
- **Production / deployment / migration authorization:** NONE
- **Method:** GitHub metadata, exact-ref source reads, changed-file inventories, commit comparison, PR review inventory, exact-head workflow lookup
- **Secret handling:** No secret values requested, read, copied, or printed

## 1. Exact candidate inventory

| Repository | PR | Base SHA | Head SHA | State | Draft | Mergeable |
|---|---:|---|---|---|---|---|
| Chat-gpt | #557 | `c17d5385a62d2d1ea3be7ff7577b52be7ffafb8b` | `b32a6f4a0385a75dc323265b1957dd6fb82b4559` | open | yes | true |
| Chat-gpt | #426 | `919b19ca3d3887352cdef06b03c668ead04fbce7` | `7763485ade7818ce747e7438d7a9d685a043da55` | open | yes | false |
| Chat-gpt | #584 | `c17d5385a62d2d1ea3be7ff7577b52be7ffafb8b` | branch advanced during this work | open | yes | refreshed below |
| Master_Brain | #2 | `489d086d38f46165084c7b6c5bf918be83f9fa0a` | `fa99a5e662d8c6d903296af4ee670beb4131df6a` | open | yes | true |
| Master_Brain | #19 | `fa99a5e662d8c6d903296af4ee670beb4131df6a` | `5befeb7d08cc9c268e8025b8ff49d2c649268453` | open | yes | true |
| MCP Hub | #54 | `07c0a5c392a50fbd1b4adde93be033f406e76243` | `7ec71e1538de83d657a9ef645892ec45c33a55f2` | open | yes | true |
| MCP Hub | #55 | `07c0a5c392a50fbd1b4adde93be033f406e76243` | `82d6c64aeccdf892e1d52b852bfdacf22c027f75` | open | yes | true |
| OpenClaw | #4 | `2f5bb506ef61ab6e327df88133bfc68d95e0c90a` | `6a27c358fd6ccffdaa274b0760eb99085835b588` | open | yes | true |
| OpenClaw | #5 | `6a27c358fd6ccffdaa274b0760eb99085835b588` | `7043062c4542f13678d69e2a11ebf3d9bc5343a7` | open | yes | true |

All inspected PRs above are candidates, not merged release artifacts. PR #19 depends on Backend PR #2. Hub PR #54 pins Backend PR #19. OpenClaw PR #5 depends on OpenClaw PR #4. No single immutable cross-repository release candidate is established.

## 2. PR #557 versus PR #426 — hostile comparison

- PR #557 changes 39 files; PR #426 changes 31 files.
- They overlap on 11 paths:
  - `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-admission.test.js`
  - `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-idempotency-scope.test.js`
  - `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-readiness.test.js`
  - `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-tenant-scope-migration.test.js`
  - `cloud-engineering-connector/identity/tenant-directory-adapter.js`
  - `cloud-engineering-connector/identity/tenant-directory.js`
  - `cloud-engineering-connector/orchestrator-admission.js`
  - `cloud-engineering-connector/orchestrator-ledger.js`
  - `cloud-engineering-connector/orchestrator-worker-identity.js`
  - `cloud-engineering-connector/package.json`
  - `cloud-engineering-connector/test/orchestrator-admission.test.js`
- Git compare reports **DIVERGED**, 265 commits ahead / 76 behind, common merge base `919b19ca3d3887352cdef06b03c668ead04fbce7`.
- PR #426 targets stale base SHA `919b19ca...`; current Chat-gpt main for PR #557/#584 is `c17d5385...`.
- Formal GitHub review submissions: 0 on both PRs at inspection.
- Exact-head CI and Full History Secret Scan succeeded for both candidate heads:
  - #557: CI `47102891169` SUCCESS; Full History Secret Scan `47102891035` SUCCESS.
  - #426: CI `45388813956` SUCCESS; Full History Secret Scan `45388813975` SUCCESS.
- Green CI does not reconcile the divergent implementations or authorize either PR for merge.

### Finding PTA-BL-01 — Neither branch implements approved architecture B end-to-end

**PR #557:**
- `orchestrator-admission.js` blob `c2a1231cd15e71f8e3bd651806da19939ec4204f` contains Ed25519 Grant construction and verification primitives.
- `identity/tenant-directory.js` blob `1f4f4ed3b8c646c4d149d7a2aba6ec8bb9e52bf4` calls `createTaskAdmissionGrant` from TenantDirectory. This makes TenantDirectory the Task Admission Grant issuer in this branch.
- `admission-signer/worker.js` blob `885414c51c9d99f87acb921489213fd68003256a` is the separate Execution Start signer. Its `/internal/v1/tenant-keys` and `/internal/v1/sign` protocol signs tenant execution permits; it is not the independent Platform Task Admission issuer.
- The production Worker entry file `worker.js` blob `8911b4fc7df279ecbea7689506e0f814b2414dff` does not expose a production Task Admission grant issuance call path in the inspected source.
- Ledger `orchestrator-ledger.js` blob `537122bb12ab120d66810e469ff8319ea6ed23fe` verifies the Grant and consumes Task/Receipt/Claim Candidate/Outbox state locally in a SQLite transaction. This is a useful consumer boundary, not proof of production Grant issuance.

**PR #426:**
- It adds `orchestrator-scheduler-admission.js` blob `5911f6b990ecfdb6fac4e232712ac96fa722008e` and `orchestrator-scheduler-worker.js` blob `d645a50ebfbf744a8445a422653ef8cd17724790`.
- `wrangler.scheduler.toml` blob `2c3c650b7846fa981d22eff9985e4bf188bbcfc4` defines a separate Scheduler Worker entrypoint with no public fetch handler; its Workflow schedule is deliberately not configured in that file. This is a salvageable isolation pattern, but it is not runtime activation evidence.
- Scheduler proof currently uses `createScheduledWorkerAssertion` and `LEDGER_WORKER_ASSERTION_KEYS`; this is an HMAC design, not the independently verifiable asymmetric Scheduler proof required by the approved specification.
- `identity/tenant-directory.js` blob `2935e1eb2fdb8cdd3f7d5d5ebb23cedb21c95c34` imports and calls `createTaskAdmissionGrant` directly. Thus TenantDirectory remains the Grant issuer, not a separate Platform Admission Signer.
- PR #426 base is stale and its branch is divergent; do not merge or cherry-pick wholesale.

**Disposition:** Both branches are rejected as canonical whole-branch integration candidates. Salvage may occur only by individually reviewed components on a fresh isolated branch after tests prove the approved B trust chain.

### Finding PTA-BL-02 — Required trust-chain implementation is absent

The approved chain is:

1. Dedicated Scheduler-only Worker, with no public fetch/route/webhook entrypoint, receives only platform-scheduled Workflow invocations.
2. Scheduler signs a canonical, scope-bound assertion using its dedicated Ed25519 private key; only its public key is registered with the Signer.
3. TenantDirectory independently signs a current, operation-scoped policy decision receipt using its Directory key domain.
4. Independent Platform Admission Signer verifies both proofs, key status, expiry, replay, and exact request binding, then issues the short-lived Grant.
5. OrchestratorLedger verifies and consumes the Grant JTI in the same SQLite transaction as Task, Admission Receipt, Claim Candidate, and Outbox writes.

A Service Binding is private transport, not proof of caller identity. Cloudflare Access context does not propagate through Service Binding HTTP or RPC calls. The Signer must verify the signed assertion regardless of transport.

## 3. Cross-repository blockers

### Backend
- Backend PR #2 is the governance/release-gate candidate; its own PR body records fail-closed root CI/organization gates and a Production checklist still at 0/120.
- Backend PR #19 adds privacy-preserving auth/rate-limit audit events and is stacked on #2.
- Backend tenancy decision is owner-approved as multi-tenant hybrid logical isolation with datastore-enforced defense in depth, but implementation is NOT ESTABLISHED. The actual datastore/runtime paths must be inspected before choosing RLS or other database controls.

### MCP Hub
- PR #54 proves only the tested Hub↔Backend BrainEntry contract against pinned Backend PR #19; it does not prove tenant isolation, semantic retrieval, Task Admission, or OpenClaw execution.
- PR #55 records a material mismatch: Hub advertises semantic search while Backend returns HTTP 501 `SEMANTIC_SEARCH_UNAVAILABLE`. Product decision remains unresolved. Do not silently downgrade semantic requests or claim semantic capability.

### OpenClaw
- PR #4 is a large upstream sync (13,052 changed files; +633,507 / -246,178) and records missing exact-head hosted CI evidence.
- PR #5 is stacked on #4 and adds test-only retry-policy coverage; it cannot be accepted until its upstream base is independently verified.
- No local OpenClaw installation or gateway is changed by this audit.

## 4. Source/runtime separation

The repository inventory confirms the repositories exist and the connected GitHub app has write permission to the user-owned repositories, while the Activi-AI mirror is read-only. This is repository permission metadata only. It does not prove deployed Worker versions, live Durable Object namespace parity, secrets/bindings, Backend service state, Hub installation, or local OpenClaw runtime state.

No secret values were accessed. No repository default branch, Cloudflare resource, migration, deployment, local installation, or Production state was changed.

## 5. Required next engineering actions

1. Preserve PR #557 and #426 as historical candidate branches; do not merge either wholesale.
2. Start a fresh isolated Chat-gpt implementation branch from the verified main SHA and port only the reviewed Ledger atomic-consumption behavior plus the isolated Scheduler Worker pattern.
3. Write failing contract tests first for production Grant issuance, Scheduler Ed25519 provenance, Directory receipt verification, issuance idempotency/recovery, key lifecycle, and zero-partial-write consumption.
4. Implement a separate `platform-admission-signer` Worker and its key/issuance registries; do not modify the Execution Start signer key domain.
5. Wire Scheduler → TenantDirectory → Signer → Ledger with stable IDs, bounded retries, and explicit acknowledgement/reconciliation.
6. In parallel, prepare separately isolated work packages for Backend tenant isolation and Hub contract integrity; keep semantic-search product behavior blocked pending owner decision.
7. Do not start OpenClaw executor authorization changes until executor tenancy and observation requirements are explicitly selected.
8. Require exact-SHA CI, Full History Secret Scan, independent hostile review, and cross-repository immutable integration tests before declaring a candidate accepted.

## 6. External platform constraints used in this review

- Cloudflare Service Bindings provide private Worker-to-Worker transport but do not propagate Cloudflare Access context; downstream authentication must be explicit.
- Cloudflare Workflow schedule events expose platform-generated schedule metadata when a Workflow is created by a schedule; an API-triggered invocation must not be treated as a scheduled event.
- Official references:
  - https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/
  - https://developers.cloudflare.com/workers/configuration/cloudflare-access/
  - https://developers.cloudflare.com/workflows/build/events-and-parameters/
  - https://developers.cloudflare.com/workers/configuration/cron-triggers/


## 7. Follow-up implementation slice — PR #596

- PR: https://github.com/mohammadrezayaghoobi123-dev/Chat-gpt/pull/596
- Head: `9a792869bb039944626b476188b482a7982c4682`; base: `fix/ledger-task-admission-atomic-v15-20261203@b32a6f4a0385a75dc323265b1957dd6fb82b4559`.
- Test-first red run `47496784520` proved the current Grant constructor accepted issuance without both proofs.
- Exact-head Connector CI `47497738913` SUCCESS, including full tests, syntax, and Wrangler configuration checks.
- Full History Secret Scan `47497738915` was still in progress at the last check.
- The code now verifies the final Grant issuer, signed Scheduler and Directory proof envelopes, canonical request digest, proof digests, policy resource digest, and distinct key material; Ledger recomputes the request digest.
- The first exact-head green run includes 31 test files and 262 tests in the Vitest suite; the final run summary is to be preserved from CI logs when scan completes.
- Remaining gaps: no independent Signer Worker or service binding, no production Scheduler Assertion issuer, no production Directory Receipt issuer, no durable issuance/JTI replay registry, no key status/rotation/revocation registry, no exact production key custody, and no runtime deployment evidence.
- PR #596 is Draft and stacked on PR #557's unmerged branch. It is not a mainline integration or release-ready artifact.
