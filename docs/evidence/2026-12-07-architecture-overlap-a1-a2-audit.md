# Architecture and Overlap Audit — A1 Evidence Alignment and A2 Dependency Reconstruction

- Document ID: MB-AUDIT-ARCH-OVERLAP-001
- Version: 1.0.0-draft
- Snapshot date: 2026-12-07
- Status: Source-pinned audit; no merge or deployment authorization
- Scope: Chat-gpt, Master_Brain, Master-Brain-MCP-Hub
- Execution branch: `audit/master-brain-capability-registry-v1-20261207`

## 1. Executive conclusion

The candidate system has a partially integrated control plane, but the current evidence does not establish one coherent, deployable Master Brain product.

The highest-risk integration defect is the relationship between Chat-gpt PR #605 and PR #608:

- PR #605 current head is `e1dca717f5568c76504167bc40fd6d6db39fe2bd`.
- PR #608 current head is `a41ff5ddc838ec29b89312198a7066c3091adc9e`, recorded against an older base snapshot `971f5b0216756d11b21d512471659a5b764119fa`.
- Comparing the current PR #605 head with PR #608 yields **77 commits ahead / 48 behind**, with merge base `548ceebd8eaa0e60177f4b72d786597c76517d61`.
- Eight changed paths overlap, including `orchestrator-ledger.js` and seven Ledger/Lease/Admission tests.
- PR #605 passes its exact-head CI set. The PR #608 pull-request run on its exact head fails four Lease-renewal reservation tests (345/349 Vitest tests pass); its Staging smoke is skipped.

Therefore PR #608 is not an integration-ready successor to PR #605. It must not be merged or mechanically rebased. Its completion-evidence and admission changes need to be reapplied against the exact current parent and verified as one candidate.

Other material findings:

1. Backend BrainEntry access still relies on one shared `API_TOKEN`; it does not establish an authenticated Tenant principal or Tenant-scoped database ownership.
2. Backend semantic search returns HTTP 501. Hub PR #58 has narrowed its runtime schema, client option type, and result type to keyword/hybrid, but Hub README and API contract still advertise semantic search.
3. Backend PR #20 is a design-only semantic-search proposal based on the previous PR #19 commit; the only intervening PR #19 change is a documentation evidence-matrix update.
4. The architecture must preserve OpenClaw as an optional/deferred adapter under MB-DEC-009. The old bootstrap-file removals remain a separate restoration assessment; they are not permission to erase the adapter capability.
5. The current PR #606 Full History Secret Scan still fails closed on seven historical generic-api-key coordinates. Existing source review classifies them as test/source metadata rather than proven live credentials; the scanner failure remains unresolved and must not be suppressed broadly.

## 2. Evidence snapshot

### 2.1 Chat-gpt candidate lineage

| Item | Exact base / parent | Exact head | Live comparison / state |
|---|---|---|---|
| Main | — | `c17d5385a62d2d1ea3be7ff7577b52be7ffafb8b` | Default branch snapshot |
| PR #603 | `30f67e0d8fc0e48d398fa46fbc3b6a5e70e78b27` | `8e1776aac0cf2fc9649f43b51614e304b355bfe2` | 242 ahead / 0 behind |
| PR #561 | Recorded base `a74f12f7103406afead5cb3bde10dbcc791efc61` | `ff5645e6a5c313e4c3fa16fb50c2d9270a4aceab` | Against current PR #603 head: 191 ahead / 0 behind; recorded base metadata is stale |
| PR #605 | `5525cd44979b67fc42a3a74575f8a8181c4cd954` | `e1dca717f5568c76504167bc40fd6d6db39fe2bd` | 73 ahead / 0 behind |
| PR #608 | Recorded base `971f5b0216756d11b21d512471659a5b764119fa` | `a41ff5ddc838ec29b89312198a7066c3091adc9e` | Against current PR #605 head: 77 ahead / 48 behind; merge base `548ceebd8eaa0e60177f4b72d786597c76517d61` |
| PR #584 | Main `c17d5385a62d2d1ea3be7ff7577b52be7ffafb8b` | `606e0676466a033df4ca62a87e282c5a979b184e` | Draft integration design; not implementation or release evidence |
| PR #606 | Main `c17d5385a62d2d1ea3be7ff7577b52be7ffafb8b` | `b264897351aa23d6d20fdb3434de446e2878ebc0` | Documentation-only audit branch; Full History scan failed closed |

All listed PRs remain Open/Draft/unmerged at this snapshot. No Main or Production mutation is part of this audit.

### 2.2 Exact-head CI evidence

| Candidate | Exact-head run(s) | Result | Boundary |
|---|---|---|---|
| PR #605 `e1dca717...` | Connector CI `47787874007`; Full History `47787874002`; Allowlist Integrity `47787874052` | All three succeeded | `post-deploy-staging-smoke` was skipped; no live deployment proof |
| PR #608 `a41ff5dd...` | Connector CI `47778452471`; Full History `47778452413` | Connector CI failed; Full History succeeded | Vitest: 345 passed / 4 failed out of 349; Staging smoke skipped |
| PR #606 `b2648973...` | Full History `47773670043`, job `146475754485` | Failed closed on seven historical `generic-api-key` coordinates | No live credential value was established by the source review; scanner remains failed |
| PR #603 `8e1776aa...` | Connector and applicable security workflows recorded in MB-EV-033/037 | Source/test candidate checks passed | Staging smoke skipped; connected-account deployment inventory does not contain its Admission workers/bindings |
| PR #561 `ff5645e6...` | Dashboard CI `47721304107`; Full History `47721304079` | Both succeeded | Static dashboard evidence only; not live dashboard/runtime acceptance |

The PR #608 failed test job is `146491310867`. The four failing tests are all in `cloudflare-test/tenant-directory-lease-renewal-reservation.test.js`:

1. Persists one immutable reservation and returns the same snapshot on exact retry.
2. Denies a first reservation after membership revocation enters its serialized transition.
3. Preserves reserve-first authorization on exact replay while denying new post-revocation reservations.
4. Rejects reservation-ID substitution and operation-ID reuse with a different reservation.

The log reports `AUTHENTICATED_WORKER_REQUIRED` / “Worker assertion rejected” and `TENANT_AUTHORIZATION_TRANSITION_REJECTED`. The Node test suite passed 259/259; Vitest passed 345/349. This establishes an integration failure on the PR #608 pull-request run. It does **not** by itself identify whether the underlying defect is in the candidate implementation, the combined parent/head test context, or a stale fixture contract. That root cause remains to be isolated.

### 2.3 Backend and Hub candidate lineage

| Repository | Candidate | Exact head | Base / integration observation |
|---|---|---|---|
| Master_Brain | PR #2 | `fa99a5e662d8c6d903296af4ee670beb4131df6a` | Open/Draft, based on Backend main `489d086d38f46165084c7b6c5bf918be83f9fa0a` |
| Master_Brain | PR #19 | `029cafd87d3f25e7dcfe06d076059fde7d48bb5a` | Open/Draft, stacked on PR #2; runtime source/test snapshot `5befeb7d08cc9c268e8025b8ff49d2c649268453` |
| Master_Brain | PR #20 | `fd7470d34f813cdaacf82ed8baa3e17db8508f66` | One documentation-only semantic-search design file; based on old PR #19 head `5befeb7...` |
| MCP Hub | PR #58 | `76cce4d93e160a5c052b4a3106bc4616d10eb2e3` | Open/Draft; integration workflow pins Backend `5befeb7...` |
| MCP Hub | PR #55 | `82d6c64aeccdf892e1d52b852bfdacf22c027f75` | Open/Draft hostile review of semantic-search contract mismatch |

Backend PR #19 advanced from `5befeb7...` to `029cafd...` by modifying only `docs/PRODUCTION_CHECKLIST_EVIDENCE_MATRIX.md` (16 additions / 4 deletions). No runtime source, migration, or test changed in that delta. PR #20 is consequently one commit ahead and one behind the current PR #19 head; its stale parent is a traceability problem, not an observed source-code conflict in that one-file design branch.

The Hub integration workflow at PR #58 explicitly checks out Backend commit `5befeb7...` and verifies that immutable SHA before running real PostgreSQL integration. This is valid source/test compatibility evidence for that Backend snapshot; it does not establish Tenant isolation or a live deployment.

## 3. PR #605 / #608 overlap analysis

Direct comparison between PR #605 current head `e1dca717...` and PR #608 head `a41ff5dd...` identifies eight paths changed on both sides:

| Shared path | PR #605 changes | PR #608 changes |
|---|---:|---:|
| `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-admission.test.js` | 2 | 222 |
| `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-clock-highwater.test.js` | 2 | 2 |
| `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-execution-start.test.js` | 13 | 2 |
| `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-membership-revocation.test.js` | 63 | 4 |
| `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-readiness.test.js` | 17 | 100 |
| `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-review-lease.test.js` | 2 | 4 |
| `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-tenant-scope-migration.test.js` | 16 | 16 |
| `cloud-engineering-connector/orchestrator-ledger.js` | 575 | 226 |

This is semantic overlap at the Ledger authority and its critical tests, not merely overlapping documentation. The current PR #605 branch independently passes CI; the PR #608 pull-request execution fails in the Lease-renewal reservation test group. The stale base and overlapping Ledger code make a blind rebase, merge, or “ours/theirs” conflict resolution unsafe.

### Required disposition for PR #608

1. Keep PR #608 Draft and unmerged.
2. Rebuild the candidate on the exact current PR #605 head `e1dca717...`; preserve all approved #605 behavior rather than dropping the 48 newer commits.
3. Reapply the completion-evidence/admission changes as small, reviewable commits.
4. Reconcile each of the eight shared paths by behavior and invariant, especially Ledger state transitions, revocation serialization, Lease generation/fencing, reservation idempotency, and UNKNOWN recovery.
5. Isolate the four failing Lease-renewal tests. Verify the trusted worker identity and assertion claims used by the renewal reservation path; compare the fixture contract with the production authorization-transition contract. Do not weaken authentication or revocation checks just to turn tests green.
6. Rerun the full connector suite, security scans, and full-history scan on the final candidate SHA. Then require Staging smoke using actual configured service bindings and identities before any release decision.

## 4. Reconstructed dependency and authority graph

The graph below distinguishes the target architecture from operationally proven components.

```text
User / Client
    |
    v
Supreme Command Core and Strategic Intelligence / Cognition
    |             [NOT ESTABLISHED]
    +------------------------------+
    |                              |
    v                              v
Domain Specialists            Evidence / Proof / Refutation
[NOT ESTABLISHED]             [design + partial controls]
    |                              |
    +---------------+--------------+
                    |
                    v
          Brain Memory / Knowledge API
                    |
                    v
           MCP Hub memory adapter
                    |
                    v
       Master_Brain Backend / BrainEntry
       [candidate source; no Tenant isolation]
                    |
                    v
        Read-only evidence Dashboard
        [static snapshot, not live authority]


Separate governed execution plane:

Authenticated principal
        |
        v
TenantDirectory membership / policy
        |
        v
Admission Scheduler
        |
        +--> Directory Policy Signer
        |        |
        |        v
        +--> Platform Admission Signer
                 |
                 v
          Orchestrator Ledger
          [Task / Lease / receipts / UNKNOWN]
                 |
                 v
          Executor Gateway
                 |
                 v
          Runtime Worker / Adapter
          [NOT ESTABLISHED]
                 |
                 v
          Logical Artifact Registry
          + Durable byte storage
          [NOT ESTABLISHED]
                 |
                 v
          Independent verifier
          [NOT ESTABLISHED]
                 |
                 v
          Ledger settlement
```

### 4.1 Single-owner boundaries

| Concern | Canonical owner | Must not be duplicated by |
|---|---|---|
| Membership and platform policy | TenantDirectory | Backend, MCP Hub, Cloud Agent, Dashboard |
| Task state, Lease generation/fencing, admission receipts, Outbox and UNKNOWN reconciliation | Orchestrator Ledger | Executor Gateway, runtime adapter, Dashboard |
| BrainEntry/memory semantics | Master_Brain Backend | MCP Hub or TenantDirectory |
| MCP memory-tool adapter | MCP Hub | Backend or Ledger |
| Physical immutable artifact bytes and read-back | Storage provider | Ledger or Dashboard |
| Logical artifact policy/manifest | Backend, subject to implementation and identity gates | Storage provider or runtime adapter |
| Presentation/read model | Dashboard | Any authority-plane service |
| Optional local/external runtime | Replaceable adapter behind shared contracts | No independent Task/Lease/admission/settlement authority |

A valid Task Admission grant is scoped to the `orchestrator-ledger` audience and is not a BrainEntry authorization assertion. Reuse of the existing Ed25519/key-rotation design patterns is possible, but reuse of Task Admission tokens, keys, or trust audience for Backend memory access is prohibited.

## 5. Backend / MCP Hub source-contract reconciliation

### 5.1 BrainEntry identity and authorization

Backend PR #19 source snapshot:

- `infra/src/auth.js`, blob `3ca59b1b1463ec99c383810a7016deeefae43e69`: authenticates one configured Bearer `API_TOKEN`; it does not resolve a human or Tenant principal.
- `infra/src/index.js`, blob `2af03c436e04f9a522abd81d06e7ad79eeb976b5`: BrainEntry create inserts only `type, content, summary, tags, source, metadata`; recent/search/stats/delete queries do not bind a verified Tenant predicate.
- `infra/migrations/002_brain_entries_contract.sql`, blob `dc71907fbc5ceb18b025489339eb225f25b37032`: `brain_entries` has no `tenant_id`, owner principal, or row-level Tenant constraint. The idempotency key is globally unique, not tenant-scoped.

Consequences:

- `source.user_id` is caller-supplied metadata, not authenticated identity.
- A shared service credential authenticates the service boundary but does not prove which end user or Tenant is making a request.
- Multi-Tenant BrainEntry access is not release-safe until a trusted principal is verified and every canonical operation is Tenant-scoped at the database boundary.
- Do not expose a Hub delete tool until record ownership and Tenant authorization are enforced.

### 5.2 Semantic search contract

Backend PR #19 returns HTTP 501 `SEMANTIC_SEARCH_UNAVAILABLE` for `mode=semantic`. Its current `hybrid` path is lexical (content/summary matching, PostgreSQL text search, and tag matching); it is not vector/embedding retrieval.

At Hub PR #58 exact head:

- `src/tools/search.ts` blob `d0659bc036465f1f252d7b284ee8a16378b48f98` constrains tool input to `keyword` and `hybrid`.
- `src/brain/client.ts` blob `c76391644e28512deb3f6ae83741ee28ad0c9d95` types the client mode as `keyword | hybrid`.
- `src/types/index.ts` blob `f6b5859c2e42f155f1473b634013f7059ccd1d4c` constrains result mode to `keyword | hybrid`.
- `src/tools/index.ts` blob `180b85850b9e558a03a89008b21db5159e192b26` exports search/save/stats/recent/observe; it does not export a `brain_delete` tool.
- However, `README.md` blob `ff87cd81242b0fb04db7fbee13b24c60721118ec` still advertises “Hybrid / semantic / keyword search”, and `CONTRACTS/api_contract.md` blob `dc6013c1bd578cfd9a93aaac0c9664792c590377` still lists `semantic|keyword|hybrid`.

**Correction to the earlier registry wording:** the current PR #58 client and result types do *not* accept `semantic`. The remaining Hub inconsistency is in README/API-contract documentation, not the current TypeScript mode union. The semantic product capability remains required; it is not implemented by the current Backend candidate and must not be treated as delivered.

### 5.3 Semantic-search Path B proposal

Backend PR #20 adds only `docs/specs/2026-12-07-semantic-search-design.md` (232 lines). It proposes a real vector retrieval path for canonical BrainEntries, shared Tenant identity, locally hosted multilingual embeddings, pgvector, Tenant-scoped queries, quality evaluation and rollback. It is not implementation proof.

Still unresolved in that design are the authoritative shared issuer/claim contract, token transport to the Hub, model selection/benchmark, pgvector image/version, retrieval thresholds, and authority to reconcile historical unowned rows. The design itself says no Production migration, deployment, or live-data backfill is authorized.

## 6. Other architecture preservation and capability gaps

- OpenClaw: MB-DEC-009 preserves it as an optional local/external runtime adapter, deferred from the critical path. Candidate wording in #603/#561/#584 has been reconciled. The removal of bootstrap/install/watchdog files is confirmed; restore each only if separately justified. Core Master Brain must operate without OpenClaw.
- Strategic Intelligence and multi-model/specialist routing: not established by the single-model, read-only Cloud Agent.
- Federated Domain Islands: existing Backend agent folders are templates/playbooks, not the requested governed general, industrial, economics/markets, and accounting domain systems.
- Proof/Contradiction Engine: formal documents and static read models do not implement a general claim lifecycle, counter-evidence intake, falsification execution, and disputed/unknown reconciliation engine.
- Runtime execution: Executor Gateway APIs are candidate control-plane plumbing; there is no verified runtime work loop that claims Tasks, runs specialist work, renews Leases, stores immutable artifacts, reads them back, and independently verifies them.
- Artifact Registry/storage: the logical registry and durable byte-storage/read-back path remain unestablished.
- Dashboard: read-only static evidence view; not an authority plane or live health signal.
- Cost/quota/recovery: partial local controls exist; a unified cross-service budget ledger and full rollback/disaster recovery are not proven.

## 7. Hostile review and falsification conditions

| Claim | Counter-evidence / falsification test | Current disposition |
|---|---|---|
| “PR #605 is green, so #608 is safe.” | Exact #608 head fails 4/349 Vitest tests in the Lease-renewal reservation suite. | Rejected |
| “The 48 missing commits are harmless.” | Eight paths changed on both branches, including Ledger implementation and critical tests. | Unknown until exact-parent rebuild |
| “Hub semantic search has been restored.” | Backend returns 501; Hub runtime types omit semantic; only docs still advertise it. | Rejected |
| “Backend shared Bearer auth is sufficient for multi-Tenant access.” | No verified principal, tenant_id column, RLS or Tenant-filtered BrainEntry routes. | Rejected |
| “A green Full History scan proves PR #608 integrates.” | It passed while the Connector CI failed. | Rejected |
| “A candidate workflow proves Staging.” | Staging smoke job is skipped; connected-account inventory lacks candidate Admission workers/bindings. | Rejected |
| “No live secret was proven, so the Gitleaks failure can be ignored.” | The scanner remains failed closed on seven historical coordinates. | Rejected |

Root cause of the four PR #608 test failures has not yet been isolated to a specific implementation line or fixture contract. Do not weaken worker authentication, Ledger fencing, revocation serialization, or test assertions to force a green result. The next repair must produce a failing-before/passing-after test tied to the exact final parent/head pair.

## 8. Safe next engineering sequence

1. Freeze PR #608 in Draft. Do not merge, force-push, or mechanically resolve the eight shared paths.
2. Create a clean candidate whose exact base is PR #605 head `e1dca717...`; preserve the complete #605 behavior and reapply #608 changes atomically.
3. Reproduce the four Lease-renewal failures on that exact integration candidate. Verify worker credential identity, assertion construction/verification, reservation binding, operation-ID idempotency, and revocation ordering.
4. Keep a test matrix for reserve-first / revoke-first / exact retry / changed reservation ID / changed operation ID / stale membership / stale Lease generation / invalid worker assertion.
5. Run connector, Ledger, TenantDirectory, migration, concurrency, recovery, Gitleaks and full-history workflows on one exact candidate SHA. Record skipped jobs separately.
6. Keep the Backend shared-Tenant identity bridge as a P0 implementation boundary. Bind to the existing shared identity authority only after its issuer, subject, Tenant claim, audience, key discovery/rotation and Hub token transport are verified. Do not invent a provider or reuse the Task Admission token.
7. Keep semantic search as a required capability. Finish the Path B identity and embedding/vector feasibility gates before enabling it in Hub.
8. Update the capability registry and project state only after each acceptance unit has immutable source, test, integration and (where operational) Staging evidence.

## 9. Change boundary

This document is an evidence/architecture update on the isolated PR #606 branch only. It changes no runtime source, tests, package/dependency, API contract, database schema/migration, secret, Cloudflare resource, Main branch, Production environment, or deployment. It does not authorize merge of PR #606 or any other candidate.
