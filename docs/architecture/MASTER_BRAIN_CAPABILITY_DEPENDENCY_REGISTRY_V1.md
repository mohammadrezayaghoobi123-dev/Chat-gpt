# Master Brain Capability and Dependency Registry

- **Document ID:** MB-CAP-REG-001
- **Version:** 0.1.0-draft
- **Evidence snapshot:** 2026-12-07
- **Status:** Initial source-pinned audit; not an approval or release record
- **Owner decision authority:** Repository owner
- **Production authorization:** NONE
- **Scope:** Chat-gpt, Master_Brain Backend, Master-Brain-MCP-Hub, Cloud Agent, Dashboard, and the OpenClaw integration boundary

## Snapshot summary — 2026-12-07

- **20** atomic capability rows and **16** owner-defined architecture requirements are inventoried.
- Source evidence: **12** capabilities are SOURCE_TEST_SUPPORTED, **7** are NOT_ESTABLISHED, and **1** is PRESERVED_OPTIONAL with adapter implementation NOT_ESTABLISHED.
- Operational acceptance: **20/20 remain NOT_ESTABLISHED**. No capability in this snapshot has a fully verified end-to-end deployed operation with identity, authorization, dependencies, result read-back, and failure/recovery proof.
- These are evidence classifications, not a percentage-complete score. A source/test-supported slice must not be reported as operational readiness.

## 1. Purpose and governing rules

This registry is the first cross-repository inventory of Master Brain capabilities. It distinguishes user-defined product requirements from code that exists, tests that pass, and behavior that has been demonstrated in a deployed runtime.

The registry is deliberately conservative:

1. A README, design document, branch, PR description, mock, signature, green CI run, or dashboard tile is not by itself proof of a usable capability.
2. Every implementation claim must identify a repository, immutable commit SHA, path, and relevant test or workflow evidence.
3. Source-level correctness and deployed-runtime correctness are separate dimensions.
4. Unknown or missing evidence must remain UNKNOWN or NOT_ESTABLISHED; it must not be converted into success or failure.
5. A capability is usable only when its required dependencies, identity and authorization boundaries, real execution path, observable result, and failure/recovery behavior have been verified.
6. No protected API/data contract, main branch, Staging, Production, or live secret/configuration is changed by this registry.
7. PR5 and PR12-17 are outside this registry's write scope and remain read-only.

## 2. Evidence vocabulary

| State | Meaning |
|---|---|
| IMPLEMENTED_SOURCE | Relevant implementation is present in the cited source. This does not imply tests or runtime acceptance. |
| SOURCE_TEST_SUPPORTED | Relevant source and focused tests support the stated behavior on the cited exact SHA. This does not imply deployment or end-to-end usability. |
| NOT_ESTABLISHED | Required implementation or evidence is absent, incomplete, or not yet verified. |
| NOT_PRESENT | The audited source snapshot does not contain the capability/component. |
| DISPUTED | Source, documentation, architecture decisions, or owner requirements conflict. |
| UNKNOWN | Available evidence cannot establish the state. |
| NOT_AUTHORIZED | The action or capability is explicitly outside the approved change/release boundary. |

Each registry row carries two states:
- **Source state:** what the pinned code/docs/tests establish.
- **Operational state:** what is established in a real running environment.

## 3. Immutable repository and candidate snapshot

### 3.1 Default branches

| Repository | Default branch SHA | Observed role |
|---|---|---|
| [Chat-gpt](https://github.com/mohammadrezayaghoobi123-dev/Chat-gpt) | `c17d5385a62d2d1ea3be7ff7577b52be7ffafb8b` | Platform Worker, TenantDirectory/Ledger, admission, Executor Gateway candidate, Cloud Agent, Dashboard, bootstrap assets |
| [Master_Brain](https://github.com/mohammadrezayaghoobi123-dev/Master_Brain) | `489d086d38f46165084c7b6c5bf918be83f9fa0a` | Governance/templates baseline; runtime candidate exists on PR branches |
| [Master-Brain-MCP-Hub](https://github.com/mohammadrezayaghoobi123-dev/Master-Brain-MCP-Hub) | `07c0a5c392a50fbd1b4adde93be033f406e76243` | MCP stdio adapter for Brain memory tools |

### 3.2 Candidate PRs used as evidence

| Repository | PR | Head SHA | Base relationship | Current state |
|---|---:|---|---|---|
| Chat-gpt | [#599](https://github.com/mohammadrezayaghoobi123-dev/Chat-gpt/pull/599) | `09466508d025ac3cc3ec6558e83f19872274cc3d` | main at `c17d5385...` | OPEN / DRAFT |
| Chat-gpt | [#600](https://github.com/mohammadrezayaghoobi123-dev/Chat-gpt/pull/600) | `30f67e0d8fc0e48d398fa46fbc3b6a5e70e78b27` | PR #599 exact head | OPEN / DRAFT |
| Chat-gpt | [#603](https://github.com/mohammadrezayaghoobi123-dev/Chat-gpt/pull/603) | `8e1776aac0cf2fc9649f43b51614e304b355bfe2` | PR #600 exact head; candidate head revalidated 2026-12-07 | OPEN / DRAFT |
| Chat-gpt | [#561](https://github.com/mohammadrezayaghoobi123-dev/Chat-gpt/pull/561) | `ff5645e6a5c313e4c3fa16fb50c2d9270a4aceab` | PR #603 branch; live graph compare confirms PR #603 head `8e1776aac0cf2fc9649f43b51614e304b355bfe2` is an ancestor (191 ahead / 0 behind). PR base metadata still carries older SHA `a74f12f...` and is recorded as stale metadata, not current integration proof. | OPEN / DRAFT |
| Chat-gpt | [#605](https://github.com/mohammadrezayaghoobi123-dev/Chat-gpt/pull/605) | `971f5b0216756d11b21d512471659a5b764119fa` | PR #575 parent at `5525cd44979b67fc42a3a74575f8a8181c4cd954` | OPEN / DRAFT |
| Chat-gpt | [#584](https://github.com/mohammadrezayaghoobi123-dev/Chat-gpt/pull/584) | `606e0676466a033df4ca62a87e282c5a979b184e` | main at `c17d5385...` | OPEN / DRAFT |
| Master_Brain | [#2](https://github.com/mohammadrezayaghoobi123-dev/Master_Brain/pull/2) | `fa99a5e662d8c6d903296af4ee670beb4131df6a` | main at `489d086d...` | OPEN / DRAFT |
| Master_Brain | [#19](https://github.com/mohammadrezayaghoobi123-dev/Master_Brain/pull/19) | `5befeb7d08cc9c268e8025b8ff49d2c649268453` | PR #2 exact head | OPEN / DRAFT |
| MCP Hub | [#58](https://github.com/mohammadrezayaghoobi123-dev/Master-Brain-MCP-Hub/pull/58) | `76cce4d93e160a5c052b4a3106bc4616d10eb2e3` | main at `07c0a5c3...`; pins Backend PR #19 | OPEN / DRAFT |
| MCP Hub | [#55](https://github.com/mohammadrezayaghoobi123-dev/Master-Brain-MCP-Hub/pull/55) | `82d6c64aeccdf892e1d52b852bfdacf22c027f75` | main at `07c0a5c3...` | OPEN / DRAFT |

**Stacking correction:** the live PR metadata confirms the chain is #599 → #600 → #603 → #561. PR #599 targets main; #600 is based on #599; #603 is based on #600; #561 is based on #603. PR #605 is a separate membership-revocation chain. Do not treat all these PRs as independent candidates or merge them out of order.



## 3.3 Live source reconciliation — 2026-12-07

- PR #603 exact head: `8e1776aac0cf2fc9649f43b51614e304b355bfe2`; remains OPEN / DRAFT / UNMERGED. Its candidate-specific runtime-neutral scope is compatible with MB-DEC-009 only when interpreted as no runtime implementation/activation in this candidate, not permanent removal of the optional target capability.
- PR #561 exact head: `ff5645e6a5c313e4c3fa16fb50c2d9270a4aceab`; remains OPEN / DRAFT / UNMERGED. Its current Dashboard source and tests preserve `openclaw-runtime-adapter`, set `externalAgentRuntime: optional-deferred`, and `runtimeProfile: no-active-openclaw`. Its PR body was corrected to remove the permanent-exclusion claim. The PR metadata base SHA remains the older `a74f12f7103406afead5cb3bde10dbcc791efc61`; graph comparison confirms PR #603 current head is an ancestor of #561 head (191 ahead / 0 behind). Do not use the stale base metadata as current-head proof.
- PR #584 exact head: `606e0676466a033df4ca62a87e282c5a979b184e`; remains OPEN / DRAFT / UNMERGED. Its design document already states MB-DEC-009 preserves OpenClaw optional/deferred; its PR body was corrected to match.
- PR descriptions #561, #584 and #603 were updated on 2026-12-07 to distinguish the optional target capability from inactive/deferred delivery and candidate-specific runtime-neutral implementation scope. No source code, Main, Production, protected API/data contract, secret, or deployment was changed by these metadata corrections.
- PR #606 is the registry/continuity carrier. Its own exact head is intentionally not pinned in this candidate table because each update to this file advances the same PR head; use live PR metadata and the execution checkpoint for the current audit-branch head.

## 4. Capability registry

| ID | Capability / acceptance target | Source owner and evidence | Source state | Operational state | Gap / next proof |
|---|---|---|---|---|---|
| MB-CAP-001 | Governance, policy checks, repository structure and capability-file validation | Backend PR #2: `scripts/ci/*`, `capabilities.yml`, `.github/workflows/*`; exact-head CI run `47394819857` | SOURCE_TEST_SUPPORTED | NOT_ESTABLISHED | Root CI's green run skipped Production Checklist and Production Gate jobs. Organization Policy run `47393252340` failed closed. Reconcile release-gate semantics; do not infer production readiness from the green core CI. |
| MB-CAP-002 | Persistent BrainEntry memory API: create, search, recent, stats, health, delete | Backend PR #2 SHA `fa99a5e...`: `infra/src/index.js`, PostgreSQL migrations, runtime tests; PR #19 adds auth/rate-limit audit events | SOURCE_TEST_SUPPORTED | NOT_ESTABLISHED | Runtime exists on candidate branches, not Backend main. Backend uses one shared Bearer token; optional `source.user_id` is caller-supplied metadata, not authenticated identity. The `brain_entries` SQL table has no `tenant_id` column, and search/recent/stats/delete are not tenant-scoped in the inspected route queries. No live Staging/Production deployment, per-user identity, tenant isolation, key rotation, backup/restore proof, or end-to-end operational evidence. Hostile audit `docs/project-state/BACKEND_TENANT_ISOLATION_HOSTILE_AUDIT_2026-12-07.md` pins PR #19 auth/index source and migration #002: one shared service token, caller-supplied `source.user_id`, no `tenant_id`/RLS, and unscoped create/recent/search/stats/delete. Search supports keyword and lexical hybrid only; semantic mode returns HTTP 501 and no embedding/vector retrieval is established. Transaction/RLS design decomposition is recorded in `docs/project-state/BACKEND_TENANT_IDENTITY_AND_RLS_DESIGN_PROPOSAL_2026-12-07.md` (proposal only; identity issuer and tenant granularity remain undecided). |
| MB-CAP-003 | MCP adapter for Brain memory tools | Hub PR #58 SHA `76cce4d...`: `src/brain/client.ts`, `src/tools/*`, `tests/brain-backend.integration.test.ts`; Hub CI `47668996226`, pinned Backend integration `47668996236` passed | SOURCE_TEST_SUPPORTED | NOT_ESTABLISHED | Tests establish a candidate client/backend contract, not deployed connectivity. The Hub exposes search/save/stats/recent/observe/health and Auto-Memory status/config; it does not expose a `brain_delete` MCP tool although `BrainClient.delete()` and the Backend DELETE route exist. Do not expose deletion until tenant identity and ownership checks are established; see `docs/project-state/BACKEND_TENANT_ISOLATION_HOSTILE_AUDIT_2026-12-07.md`. Hub is a memory adapter, not a Task/Lease/Ledger authority. Its `.env.example` defines one process-wide `BRAIN_API_KEY` equal to Backend `BRAIN_API_TOKEN`; no request-scoped principal/tenant assertion is propagated. |
| MB-CAP-004 | Explicit Auto-Memory observation and deduplication | Hub PR #58 head `76cce4d...`: `src/middleware/auto-memory.ts`, `src/tools/observe.ts`, `src/lib/dedup-store.ts`, `tests/auto-memory.test.ts`, `tests/dedup-two-phase.test.ts` | SOURCE_TEST_SUPPORTED | NOT_ESTABLISHED | Observation is explicit: MCP stdio cannot passively observe the whole conversation; a caller/hook must invoke `brain_observe`. Importance precision/recall has not been evaluated on a labeled dataset. Analysis requires `ANTHROPIC_API_KEY`. Dedup uses SQLite when available; non-production can fall back to in-process memory with no cross-process/restart persistence, while production requires SQLite and an absolute DB path. Per-session counters and `auto_memory_config` are process-local/non-persistent. UNKNOWN quarantine and operator resolution have source tests but no live operational proof. |
| MB-CAP-005 | Cloud Agent for bounded engineering assistance | Chat-gpt main `c17d5385...`: `cloud-agent/src/worker.js` blob `95b90c0...`, `cloud-agent/README.md` blob `3750216...`, tests and Wrangler config | SOURCE_TEST_SUPPORTED | NOT_ESTABLISHED | Current Cloud Agent is a separate, bounded assistant with one hardcoded Workers AI model, bounded sessions/budget and read-only GitHub tools. It explicitly has no shell, arbitrary code execution, write-capable GitHub operations, test-suite execution, code changes, merge or deploy. It is not part of PR #603's Executor Gateway diff and is not connected to the Ledger/Gateway Task execution path. |
| MB-CAP-006 | Platform Task admission, scheduling, bounded queue and UNKNOWN reconciliation | Chat-gpt PRs #599/#600/#603: `platform-admission-scheduler/worker.js`, signer, queue and Ledger source/tests | SOURCE_TEST_SUPPORTED | NOT_ESTABLISHED | Exact candidate tests pass, but there is no verified live admission path, deployed signer/secret configuration, or Staging smoke. Preserve UNKNOWN quarantine and verify queue/replay/concurrency behavior on one integrated exact head. |
| MB-CAP-007 | Tenant-scoped Executor Gateway and Lease fencing | Chat-gpt PR #603: `platform-executor-gateway.js`, `orchestrator-ledger.js`, `orchestrator-worker-identity.js`, Gateway/Ledger tests | SOURCE_TEST_SUPPORTED | NOT_ESTABLISHED | Gateway source/tests implement per-worker credential checks, scope-bound Ledger assertions, claim/renew/release/state/transition endpoints. However, the PR contains no concrete runtime worker/client that claims a Task, performs the work, renews its Lease, captures a result and reports it through the Gateway. The separate Cloud Agent is read-only and not bound to this API. `VERIFYING` currently fails closed with `ARTIFACT_VERIFICATION_UNAVAILABLE` until an artifact-manifest verifier is configured. No provisioned runtime credentials, Staging smoke, result read-back or independent verification is established. |
| MB-CAP-008 | Tenant membership revocation, receipt finalization and crash recovery | Chat-gpt PR #605: TenantDirectory/Ledger changes and adversarial tests; exact-head Cloud Engineering Connector CI reports 38 files / 329 tests passed | SOURCE_TEST_SUPPORTED | NOT_ESTABLISHED | PR #605 itself lists unresolved execution-start permit, Task Lease, reservation and issued-receipt revocation; no Worker route automatically runs the full protocol; receipt authenticity is internal-storage-based, not independently signed; Staging smoke skipped. |
| MB-CAP-009 | Logical Artifact Registry plus independent durable byte storage (AT-002 A+C) | Chat-gpt `docs/architecture/2026-12-06-at002-artifact-ownership-contract.md` and cross-system authority document | NOT_ESTABLISHED | NOT_ESTABLISHED | Architecture assigns logical manifest/policy authority to Backend and physical immutable bytes/read-back/digest verification to replaceable storage. Neither complete Backend registry runtime nor durable storage binding has been verified. Ledger must not complete a Task from a digest alone. |
| MB-CAP-010 | Read-only Master Brain Dashboard | Chat-gpt PR #561: `dashboard/app.js`, `dashboard/index.html`, `dashboard/styles.css`, tests; exact-head Dashboard CI and secret scans pass | SOURCE_TEST_SUPPORTED | NOT_ESTABLISHED | Dashboard is a static, pinned evidence snapshot with five views. It has no live adapters, authentication, tenant isolation, real-time telemetry or operational controls. Browser/accessibility/cross-viewport acceptance remains pending. It cannot create Tasks, claim Leases, write memory, merge or deploy. |
| MB-CAP-011 | OpenClaw local/external runtime adapter (optional; deferred) | Chat-gpt main contains the architecture and bootstrap baseline; PR #603 removes 12 prior OpenClaw architecture/bootstrap/devcontainer files from its candidate; PR #561 current dashboard model/tests preserve the optional/deferred adapter and assert no active runtime. PR descriptions for #561, #584 and #603 were reconciled on 2026-12-07 to MB-DEC-009; source removal remains a separate restoration assessment. | PRESERVED_OPTIONAL; adapter implementation NOT_ESTABLISHED | NOT_ESTABLISHED | MB-DEC-009 resolves product scope: OpenClaw is optional and deferred, not a core dependency. PR #603, #561 and #584 candidate branches have now been updated to preserve the optional/deferred scope; all remain Draft/unmerged and activation is not authorized. PR #561 Dashboard CI run `47721304107` and Full History run `47721304079` pass on exact head `ff5645e6a5c313e4c3fa16fb50c2d9270a4aceab`; compare confirms it contains PR #603 head `8e1776aac0cf2fc9649f43b51614e304b355bfe2` (191 commits ahead, zero behind). No browser/accessibility or live runtime proof. Preserve a replaceable adapter boundary behind shared Task/Identity/Capability/Lease/Result/Audit contracts; no Ledger authority. Do not restore setup/watchdog assets without separate platform-specific need and tests. Future activation requires least-privilege identity, lease/fencing, cancellation, retry, crash recovery, result read-back, independent verification and audit tests. |
| MB-CAP-012 | Strategic Intelligence / cognition layer: task decomposition, specialist routing, evidence selection and multi-model orchestration | User-defined product requirement; Chat-gpt main `c17d5385...` Cloud Agent hardcodes `@cf/zai-org/glm-4.7-flash` in `cloud-agent/src/worker.js` (`95b90c0...`, lines 31 and 527); Backend `infra/openrouter/README.md` (`f25908b...`) is documentation only | NOT_ESTABLISHED | NOT_ESTABLISHED | No executable multi-provider router, task decomposition, specialist/model selection, evidence routing or fallback was identified. The Cloud Agent is not PR #603's Executor Gateway and is not integrated with Task/Lease execution. The OpenRouter README lists paid model options and a sample function but no runtime implementation or integrated cost ledger. Preserve provider-agnostic interfaces and budget/fallback controls; do not make a paid provider a mandatory dependency. |
| MB-CAP-013 | Domain islands: general, industrial, economics, markets, accounting and future domains | Backend main contains four small agent folders (`agents/amp`, `agents/callcenter`, `agents/recruiting`, `agents/solar`) with one agent note or static flow/playbook each | NOT_ESTABLISHED | NOT_ESTABLISHED | These are isolated templates, not a domain-island architecture. The requested general, industrial, economics/markets and accounting domains are not established. Each domain needs an owner, capability schema, data/evidence policy, specialist models/tools, evaluations, memory namespace and end-to-end workflow. |
| MB-CAP-014 | Contradiction/refutation engine and proof lifecycle | Chat-gpt EGIS standards/formal model, hostile-review docs and Dashboard Proof & Audit read-model design; Backend `eval/regression_tests.yaml` and `eval/scorecard.yaml` are narrow callcenter policy checks | NOT_ESTABLISHED | NOT_ESTABLISHED | Existing YAML evaluations cover sales/callcenter policy outcomes, not a general claim graph or contradiction engine. No operational engine that ingests claims, preserves source provenance, generates counter-hypotheses, defines falsification tests, records discriminating evidence and reconciles disputed/unknown outcomes is established. |
| MB-CAP-015 | Security, identity, audit and tenant isolation | Chat-gpt Ledger/TenantDirectory tests, PR #605, Gitleaks scans; Backend PR #19 auth/security-audit code; Hub validation and structured errors | SOURCE_TEST_SUPPORTED | NOT_ESTABLISHED | Controls are distributed and branch-bound. Backend PR #19 adds timestamped auth-failure and rate-limit audit events, but retains one shared `API_TOKEN`; no authenticated principal/tenant mapping exists in the inspected Brain routes. The dedicated hostile audit records that the schema and every BrainEntry route are global behind this service credential; multi-tenant exposure is release-blocked until principal binding and database-enforced isolation are proven. Caller-provided `source.user_id` is not an authorization boundary, and read/search/stats/delete queries are not tenant-filtered. An existing TenantDirectory in the Cloud Engineering Connector provides membership/policy checks for `create_change_pr`, but its Worker currently authenticates one shared `MCP_AUTH_TOKEN` as `service:shared-mcp-bearer`; the OAuth 2.1 provider wrapper is not wired; `/authorize` returns 503 and its source says upstream OIDC sign-in is not implemented. It is not an OIDC verifier or identity issuer. TenantDirectory is not integrated with Backend BrainEntry or Hub's static Backend token. The existing TenantDirectory admin assertion is HMAC-SHA-256 and narrowly scoped to three privileged provisioning operations; it is not a Backend runtime grant and must not be reused. Worker currently maps the shared MCP token to `service:shared-mcp-bearer`, while the Directory is invoked only on `create_change_pr`. The OIDC principal key is issuer+subject, but current resolver also requires verified email on every OIDC-shaped identity; enrollment-versus-authentication email policy is unresolved. A separate asymmetric Worker→Backend assertion with exact audience, operation/method/path/body digest, membership/policy versions, short expiry and atomically consumed JTI is still only a proposal. PR #603 candidate already contains an Ed25519 Task Admission signer with canonical claims, keyset lifecycle, separate Scheduler/Directory proof verification and issuance-registry JTI consumption. Its `platform-admission-signer` → `orchestrator-ledger` audience and task-specific token must not be reused as a BrainEntry grant; a separate Backend assertion profile and Backend-side atomic replay consumption remain unimplemented. This is candidate-branch evidence only; PR #603 is OPEN/DRAFT/UNMERGED. The MCP Worker entrypoint does not directly call the Task Admission signer; admission is delegated to the separate Scheduler Worker. PR #603's Scheduler calls Directory Policy Signer then Platform Admission Signer; `platform-admission-directory-signer/worker.js` produces the `pdr1` receipt after TenantDirectory membership/policy checks, and matching Wrangler service bindings exist for production and Staging. This traces the candidate source/config chain, but does not prove live deployment, private/public key provisioning, Staging health, key rotation, Ledger commit or runtime execution.  No signed request-bound TenantDirectory-to-Backend assertion, cross-system live tenant-isolation test, or production credential lifecycle is proven. Cloudflare Access is a conditional edge-identity candidate only: current repository source has no Access JWT/ctx.access integration; `ctx.access` does not cross Service Bindings; Managed OAuth for MCP is Beta; and Free Zero Trust onboarding still requests payment details. No existing eligible Zero Trust organization or no-card onboarding path has been verified, so it is not selected or configured. Cloudflare Access remains a conditional candidate only and conflicts with no-card onboarding unless an existing eligible organization is proven. Logto Cloud Free is the leading no-card human-OIDC candidate only if the Worker can be registered as a first-party Traditional Web application within the three-app allowance. The paid OIDC/OAuth Third-party app type is excluded from Free; it is intended for external services, not this project's own Worker. Provider-side Organizations, RBAC and custom claims are also paid, but the existing TenantDirectory already owns membership/policy. ZITADEL Free is a technical alternative (100 DAU, unlimited organizations/service users) but its no-card signup status is not explicit. The repository pins workers-oauth-provider 1.4.0, whose consent-bound upstream redirect/callback helpers can support the MCP OAuth bridge; the library explicitly is not an IdP and does not verify OIDC ID tokens. The application-owned /authorize remains 503 and the provider is not wired into the Worker. The source scaffold already enables CIMD (`clientIdMetadataDocumentEnabled: true`), `global_fetch_strictly_public` and an `OAUTH_KV` binding, with provider v1.4.0; DCR is disabled. The library's default last-good CIMD metadata fallback can persist validated client metadata for up to 24 hours during selected outages, so revocation policy must be decided (410 Gone or shorter/disabled fallback). Logto ID-token exchange/verification, consent callback, token lifecycle and TenantDirectory mapping remain unimplemented; resolvePrincipal's OIDC branch still requires verified email. Live Cloudflare read-only inventory (MB-EV-035) returned only chat-gpt111, chat-gpt111-staging and master-brain-cloud-agent. Main has no Admission service or Ledger/TenantDirectory binding; Staging has WRITE_CONTROL only and no Admission services, Ledger or TenantDirectory. The candidate Admission chain is therefore not deployed in the connected account snapshot. This is scoped to the connected account and does not prove the state of any other account. No provider is selected/configured; no request-bound asymmetric assertion or Backend isolation is proven. The seven current Gitleaks matches on PR #606 were source-reviewed as synthetic test identifiers or Git blob/commit metadata, not credential values; PR #603's candidate config covers six exact coordinates but is not in Main and does not cover the seventh blob-SHA metadata coordinate. See proposal Sections 2.4–2.6 and Evidence MB-EV-027–036. The Task Admission pdr1 producer, Scheduler caller and service-binding source/config chain are traced in MB-EV-033, but the live connected Cloudflare account contains none of those Workers or bindings (MB-EV-035). The earlier incomplete trace is historical and superseded. PR #606's latest exact-head Full History scan remains FAILED_CLOSED on seven source-reviewed historical coordinates (MB-EV-034). Backend assertion profile and transaction boundary audit is in MB-EV-036. |
| MB-CAP-016 | Cost, quota and bounded-resource controls | Chat-gpt Cloud Agent `budget.js` (daily Neuron reservation/settlement) and admission queue limits; bounded request/tool/session limits | SOURCE_TEST_SUPPORTED | NOT_ESTABLISHED | These are local controls, not a unified cost ledger or cross-service budget governor. Prove behavior under missing usage metadata, failed settlement, concurrent requests, quota exhaustion and multi-service aggregation. |
| MB-CAP-017 | Recovery, rollback and idempotent side-effect handling | Chat-gpt queue UNKNOWN reconciliation and PR #605 crash recovery; Backend/Hub BrainEntry Idempotency-Key compatibility tests | SOURCE_TEST_SUPPORTED | NOT_ESTABLISHED | Partial recovery paths exist. Exactly-once external side effects, complete system rollback, backup/restore, disaster recovery and mixed-version migration recovery are not established. |
| MB-CAP-018 | Research, opportunity discovery and ranking | Chat-gpt contains a narrow Lost BTC Scout project/demo; no general cross-domain research and opportunity-ranking service identified | NOT_ESTABLISHED | NOT_ESTABLISHED | Define evidence quality, source freshness, ranking objectives, uncertainty, conflicts of interest and reproducible evaluation before treating this as a product capability. |
| MB-CAP-019 | Web, desktop, iOS and Android user experiences | Dashboard is a browser-based static UI; OpenClaw bootstrap is a separate runtime setup | NOT_ESTABLISHED | NOT_ESTABLISHED | No native desktop/iOS/Android clients or cross-device identity/sync/acceptance evidence found in the audited snapshots. |
| MB-CAP-020 | Complete user-usable end-to-end Master Brain workflows | No single verified journey spans authenticated user → cognition/router → specialist domain → MCP/backend → Task/Lease executor → verified artifact/result → audit/dashboard | NOT_ESTABLISHED | NOT_ESTABLISHED | Define critical journeys and run them against a controlled Staging environment with real identities, credentials, data persistence, observable outputs, negative cases and recovery. No Production claim until separate release gates pass. |

## 5. Confirmed dependency and authority graph

The following graph is the current evidence-based target boundary, not a claim that all nodes are deployed:

```text
User / Client
   |
   v
Strategic Intelligence Layer                 [NOT ESTABLISHED]
   |  task decomposition / model-tool routing
   +--------------------+--------------------------+
   |                    |                          |
   v                    v                          v
Domain Islands       Brain Memory              Proof / Refutation
[NOT ESTABLISHED]    API + MCP Hub              Engine
                     [candidate source]         [design + partial controls]
                          |                          |
                          v                          |
                    Master_Brain Backend             |
                    BrainEntry authority             |
                          |                          |
                          +------------+-------------+
                                       |
                                       v
                           Dashboard (read-only snapshot)
                           [source-test-supported; not live]

Platform execution path (separate authority plane):
TenantDirectory -> Admission Scheduler/Signer -> Orchestrator Ledger
                                                  |
                                                  v
                                        Executor Gateway
                                                  |
                                                  v
                                  Runtime Adapter [not established]
                                                  |
                                                  v
                                  Artifact Registry + Storage
                                  [not established]
                                                  |
                                                  v
                                  Independent verifier -> Ledger settlement

MCP Hub is a Brain memory adapter; it is not the Ledger or Executor authority.
Cloud Agent is a bounded, separate assistant; it is not the Task Executor.
OpenClaw is a preserved optional adapter deferred from the critical path; operational availability is NOT_ESTABLISHED and it is not currently proven.
```

### 5.1 Single-owner invariants

- TenantDirectory owns membership and policy assertions for platform admission.
- Orchestrator Ledger owns Task state, Lease generation/fencing, admission receipts, Outbox and UNKNOWN reconciliation.
- Executor Gateway is a bounded Ledger consumer; it does not own Task or Lease state.
- Master_Brain Backend owns BrainEntry/memory semantics. Its proposed Artifact Registry authority remains conditional on runtime, persistence, tenant authorization and key-trust gates.
- Storage owns physical artifact bytes and immutable read-back, not logical policy or Task state.
- MCP Hub owns the MCP memory-tool adapter boundary only.
- Dashboard is presentation/read-model only.
- No service token, session ID, project label, correlation ID, BrainEntry or MCP call substitutes for an authenticated principal or Ledger-issued execution authority.

## 6. Cross-repository contract findings

### 6.1 BrainEntry idempotency

Backend candidate PR #2 accepts an optional `Idempotency-Key` for BrainEntry creation and stores request hash/response replay state when supplied. Hub PR #58 sends a deterministic key. The source and candidate integration tests support this compatibility path.

**Limit:** the header is optional, so this is not a universal exactly-once guarantee. It does not cover unrelated external side effects or Task/Lease execution.

### 6.2 Search-mode mismatch

Hub PR #58 narrows the `brain_search` tool schema, `BrainClient.search()` option type, and `SearchResult.mode` type to `keyword` and `hybrid`. The current client/type union does **not** accept `semantic`. However, the Hub README and `CONTRACTS/api_contract.md` still advertise semantic mode. Backend PR #2/#19 returns HTTP 501 `SEMANTIC_SEARCH_UNAVAILABLE` for semantic mode. Its `hybrid` implementation is lexical: `ILIKE` over content/summary, PostgreSQL `to_tsvector`/`plainto_tsquery`, and tag substring matching; no embedding/vector retrieval is established. The Hub tools index also exports no `brain_delete` tool. See Backend `infra/src/index.js` at PR #19 code/test head `5befeb7d08cc9c268e8025b8ff49d2c649268453`, lines 364–420, and Hub PR #58 head `76cce4d93e160a5c052b4a3106bc4616d10eb2e3`, `src/tools/search.ts`, `src/brain/client.ts`, `src/types/index.ts`, `src/tools/index.ts`, `README.md`, and `CONTRACTS/api_contract.md`.

**State: DISPUTED / NOT_ESTABLISHED.** The Hub runtime schema/client/types now match the Backend's currently supported keyword/hybrid modes, but its README/API-contract text remains contradictory and the requested semantic capability is not implemented. Do not treat this temporary runtime narrowing as cancellation of semantic search. Preserve the product requirement and complete the evidence-gated Path B assessment (shared Tenant identity, embedding model, vector storage/index, Tenant isolation, ranking/evaluation, migration, failure semantics, rollback and cost controls) before exposing semantic mode. Do not change the protected API contract or merge PR #58 until the full contract and capability-preservation review is reconciled.

### 6.3 Backend release gate

Backend PR #2 has passing runtime/build and quality checks. Its later Root CI run `47394819857` is green, but the job details show Production Checklist and Production Gate were **skipped**. The earlier exact-head Root CI `47393252570` and Organization Policy `47393252340` failed closed with the Production checklist at 0 complete / 120 open. A green core CI with skipped production gates is not production approval.

### 6.4 Executor and optional runtime adapter status

PR #603 defines a runtime-neutral Executor Gateway and removes the historical `openclaw/OPENCLAW_ARCHITECTURE.md` plus bootstrap assets. That removal does not cancel the optional adapter capability. Owner decision MB-DEC-009 is now propagated through the candidate branches: PR #603 authority/security docs preserve optional/deferred scope; PR #561 dashboard shows an OpenClaw adapter card with status NOT_ESTABLISHED and profile `no-active-openclaw`, and its tests assert optional/deferred rather than excluded; PR #584 design/plan/evidence notices preserve the same scope. All three PRs remain open, Draft and unmerged. Exact-head Full History scans are green on PR #603, #561 and #584; no runtime is active or authorized. The old setup/bootstrap/watchdog assets remain deleted unless each is separately justified and tested.

**Owner decision MB-DEC-009:** OpenClaw remains an optional adapter but is deferred from the critical path because reliable access has not been achieved. The core Master Brain must operate without it. Any future adapter must use shared Task/Identity/Capability/Lease/Result/Audit contracts through the Executor Gateway and must not own Ledger state, admission, Lease generation or settlement. The current candidate still lacks an actual runtime worker loop and configured artifact verifier; preserving architecture scope is not evidence of an operational adapter. See `docs/project-state/OPENCLAW_OPTIONAL_RUNTIME_DECISION.md`.


### 6.5 Auto-Memory and Brain API authority boundary

Hub PR #58 head `76cce4d93e160a5c052b4a3106bc4616d10eb2e3` provides a source-tested, explicit `brain_observe` path. Its tool contract requires both request and response text; MCP stdio does not passively receive the conversation transcript. Auto-Memory invokes Anthropic importance analysis and requires `ANTHROPIC_API_KEY`. The current default is enabled with a confidence threshold, but this is not evidence that a hook or caller is configured in a real client.

The dedup store implements two-phase PENDING → UNKNOWN → COMMITTED semantics, with non-expiring UNKNOWN quarantine and operator resolution. SQLite is the durable backend; non-production can silently use an in-process fallback with no cross-process or restart persistence. Production refuses to start without SQLite and an absolute configured DB path. Per-session save counters and `auto_memory_config` are process-local. These controls are source-tested but not operationally verified.

The Hub exposes no `brain_delete` MCP tool in `src/index.ts` / `src/tools/index.ts`, even though the client has a delete method and Backend has a DELETE route. This is a concrete adapter-surface gap, not proof that deletion was intentionally removed from product scope.

Backend PR #19 adds privacy-preserving failed-auth and rate-limit audit events. It does not create per-user identity: the Brain API still uses a shared Bearer token, and `source.user_id` is optional caller metadata. The inspected search/recent/stats/delete route queries do not enforce tenant filters. Do not expose this candidate as multi-tenant or production-safe until identity binding, row-level tenant authorization, negative isolation tests, key lifecycle and audit evidence exist.


### 6.6 Strategic Intelligence, model routing and domain-island evidence

Chat-gpt main `c17d5385...` contains a separate Cloud Agent that hardcodes one Workers AI model identifier in `cloud-agent/src/worker.js` and invokes that single binding. Its own README defines it as a bounded read-only engineering assistant, not a complete replacement coding environment; it cannot edit files, run project tests, create PRs, merge or deploy. It is not part of PR #603's Executor Gateway implementation and is not connected to the Ledger Task/Lease flow. Backend `infra/openrouter/README.md` is a historical setup/example document, not executable routing code; the `infra/openrouter` directory contains only that README. Its example provider table includes paid model APIs and does not establish a provider-neutral router, free-tier availability or an integrated budget/fallback controller.

Backend main has four small agent folders: AMP (a role/identity note), callcenter, recruiting and solar (static YAML flows/playbooks). The requested general, industrial, economics/markets and accounting domain islands are not represented as governed executable domain systems. Backend `eval/regression_tests.yaml` and `eval/scorecard.yaml` contain narrow callcenter consent, pricing and offer-flow checks; they do not establish a cross-domain evaluation or contradiction/refutation engine.

**Conclusion:** Strategic Intelligence, multi-model routing and requested domain islands remain NOT_ESTABLISHED. Existing documents/templates are preserved as source material, not counted as working capabilities.

### 6.7 Executor Gateway versus actual runtime execution

Chat-gpt PR #603 adds a real source/test-supported Executor Gateway boundary. `platform-executor-gateway.js` authenticates a worker credential, maps it to a server-side worker identity, mints short-lived scope-bound Ledger assertions, and exposes only `claim`, `renew`, `release`, `state` and `transition` operations. The scheduler separately persists admission intents, obtains Directory/Signer proofs, creates Tasks in the Ledger, and reconciles UNKNOWN outcomes.

This is meaningful control-plane plumbing, but it is not yet a running agent executor. The PR's MCP worker exposes repository inspection, architecture review, `task_submit` and draft-PR creation; it does not contain a runtime work loop that claims Tasks, invokes specialist tools/models, renews leases during work, captures artifacts and reports results through the Gateway. The separate Cloud Agent is read-only and does not call the Gateway or Ledger. In addition, the Gateway deliberately returns `ARTIFACT_VERIFICATION_UNAVAILABLE` for `VERIFYING` until a manifest verifier is configured. No live worker credentials, runtime adapter, artifact retrieval/read-back, Staging execution or independent verifier is established.

**Conclusion:** Scheduler/admission and Gateway/Lease interfaces are source/test-supported candidate components; actual Task execution and verified completion remain NOT_ESTABLISHED. Do not equate a successful claim/lease API test with a usable agent runtime or completed mission.
## 7. Exact-head CI evidence snapshot

| Candidate | Exact-head evidence observed | Interpretation |
|---|---|---|
| Chat-gpt PR #603 `8e1776aac0cf2fc9649f43b51614e304b355bfe2` | Lost BTC `47720609027`, Gitleaks integrity `47720609092`, Free Security Scans `47720609262`, Connector CI `47720609105`, CTP `47720609008`, Full History `47720608998`: all SUCCESS on exact head | Source/CI evidence only; no Staging smoke, live binding/key proof or deployed runtime proof |
| Chat-gpt PR #561 `ff5645e6a5c313e4c3fa16fb50c2d9270a4aceab` | Dashboard CI `47721304107` and Full History `47721304079` SUCCESS on exact head; current parent-chain compare against PR #603 head is 191 ahead / 0 behind | Supports static dashboard slice only; no live runtime/browser acceptance proof |
| Chat-gpt PR #605 `971f5b0...` | Cloud Engineering Connector CI, Gitleaks integrity and Full History Secret Scan completed successfully; PR body reports 329/329 tests | Supports the stated revocation code/tests; blockers and skipped Staging smoke remain |
| Backend PR #2 `fa99a5e...` | Runtime Build/Contract CI and Quality Gate pass; Root CI later green with Production jobs skipped; Organization Policy fail-closed | Not release-ready |
| Chat-gpt PR #584 `606e0676466a033df4ca62a87e282c5a979b184e` | Gitleaks Allowlist Integrity `47721640282` and Full History `47721640167` SUCCESS on exact head | Draft integration design only; no merge or deployed E2E proof |
| Chat-gpt PR #606 `cd32cbe762da88608c23562476a6d88545c1f1b9` | Full History `47769469685` FAILURE; seven historical generic-api-key coordinates; merge-resolution coverage complete 204/203/0 | Not security-clean; six inherited Main-history findings plus one branch-only historical documentation coordinate; no allowlist or Main change |
| Backend PR #19 `5befeb7...` | CI `47403690974`, Organization Policy `47403690912`, Quality Gate `47403691013`: SUCCESS | Stacked on PR #2; does not override PR #2 production gate or prove live tenant identity |
| Hub PR #58 `76cce4d...` | Hub CI and pinned Backend integration pass | Supports keyword/hybrid and BrainEntry integration only; not semantic search, Ledger integration or deployed runtime |

### 7.1 Live architecture/overlap revalidation — 2026-12-07

The table above is a historical CI snapshot, not the latest integration verdict. The latest exact-head A1/A2 evidence is recorded in `docs/evidence/2026-12-07-architecture-overlap-a1-a2-audit.md` and MB-EV-039–041:
- PR #605 `e1dca717...`: Connector CI, Full History and Allowlist Integrity succeeded; Staging smoke skipped.
- PR #608 `a41ff5dd...`: Connector CI failed four Lease-renewal reservation tests (345/349 Vitest passed); Full History succeeded; Staging smoke skipped. It is 77 ahead / 48 behind current PR #605 and overlaps eight Ledger/test paths.
- PR #606 `b2648973...`: latest Full History run `47773670043` failed closed on seven historical generic-api-key coordinates.
- Backend PR #20 is design-only and based on the previous PR #19 code/test head; the intervening PR #19 commit changes only the production-checklist evidence matrix.
- Hub PR #58 runtime types are keyword/hybrid only; README and API-contract documentation remain stale about semantic search.

### 7.2 Latest parent and Lease-renewal contract revalidation — 2026-12-07

Section 7.1 and A1/A2 report 01 remain a historical snapshot at the then-current #605 head `e1dca717...`; the later PR #605 head is `c2593ea5db8e5f8100f4efbe67eacdfbd51d7aff`. The current-parent source reconciliation and exact workflow evidence are in A1/A2 revalidation 02 and MB-EV-042–044.

- PR #605 latest exact head `c2593ea5...`: signer-helper recursion fixed; Connector CI `47790269705`, Full History `47790269742`, Allowlist Integrity `47790269741` all SUCCESS; Staging smoke SKIPPED.
- PR #608 remains at `a41ff5dd...`; recorded base `971f5b...` is stale. Direct current-parent comparison is 77 ahead / 56 behind, diverged; eight shared Ledger/test paths remain.
- The current #605 parent implements Worker Assertion operation/claims for `reserveLeaseRenewal`, the TenantDirectory adapter API, immutable reservation persistence/guards/handler and tests. PR #608 candidate lacks all of these. Three assertion errors in the prior #608 Connector CI are directly attributable to the missing operation/claim contract; one transition rejection remains unresolved.
- PR #606 exact head `626ff784...` Full History `47790494261` failed closed on eight historical coordinates. The newly surfaced `CLAIM_KEYS_V2` item was source-inspected as a code identifier, not a credential; scanner policy remains failed closed.

`PR #608` disposition: keep Open/Draft; no mechanical rebase or merge. The repair target is a clean isolated candidate based on exact current #605 head, preserving its complete Lease-renewal and revocation contract while reapplying #608 completion-evidence/admission changes in atomic units.

### 7.3 Admission, Completion Evidence and current Lease-renewal chain — 2026-12-07

Latest parent PR #605 head is now `8cf79c8...`; latest direct comparison to PR #608 `a41ff5dd...` is 77 ahead / 62 behind, with eight shared Ledger/test paths. Full source and workflow evidence is in `docs/evidence/2026-12-07-architecture-overlap-a3-contract-audit.md` and MB-EV-045–047.

- PR #605 Connector CI `47791611969` and Allowlist Integrity `47791612444` passed; Full History `47791612018` is IN_PROGRESS at this snapshot; Staging smoke skipped.
- PR #608 lacks the current parent Lease-renewal chain across Worker assertion, TenantDirectory adapter, reservation schema/handler, Permit verifier, and Ledger schema-v26 immutable receipt/atomic consumption. Keep #608 Draft; no mechanical rebase/merge.
- Platform Admission has source-level integration: independent Scheduler/Directory proof signatures and a distinct Ledger Grant are verified by the Ledger. This is not live runtime acceptance.
- Completion Evidence has signed-attestation and digest-scope checks, but the reviewed path does not fetch the artifact locator or hash the actual bytes and has no independent verifier receipt. Artifact read-back/independent verification remains P0.
- PR #606 audit head `8573ee6...` Full History `47791575239` remained IN_PROGRESS at the latest poll; previous exact-head `626ff784...` run failed closed on eight historical coordinates.

### 7.4 Exact-head Full History completion — 2026-12-07

The #605 Full History run that was pending in Section 7.3 has now completed successfully on the same immutable head `8cf79c819fac274dbcc10c9c0c3302b89032dd8f`: run `47791612018` = SUCCESS. Connector CI `47791611969` and Allowlist Integrity `47791612444` are also SUCCESS. This makes all three required candidate CI/security workflows green on exact #605 head; it does not supply Staging evidence because `post-deploy-staging-smoke` is SKIPPED.

PR #606 audit head `e77d46f82f1d64eb3dc96245209dacb28490609b` Full History run `47792138301` remains IN_PROGRESS at this status update. The earlier failed run on `626ff784...` had eight historical coordinates; do not assume the new run will resolve them.

### 7.5 A4 migration identity, tests and runtime authority — 2026-12-07

The A4 source-pinned audit is `docs/evidence/2026-12-07-architecture-overlap-a4-migration-and-runtime-audit.md`; findings MB-EV-049–052 and MB-REG-015–016 record the details.

- **P0 — duplicate migration identity:** current parent #605 and candidate #608 both assign `orchestrator_schema_migrations.version=26` to different schema features. Parent v26 is Lease-renewal receipts; candidate v26 is Admission keyset state. Parent fails closed if marker 26 exists but Lease table/four guards are absent. Result is prior-state/order-dependent; the audit did not execute a database. Integration requires compatibility-aware migration reconciliation and a five-shape SQLite/Durable Object matrix.
- Test-delta review found no sampled deletion of test scenarios: idempotency remains 3 tests/16 expectations after helper extraction; Review Submission expands 18→22 tests and 79→90 expectations; Admission expands 13→18 tests and 86→105 expectations. This does not replace full review of every candidate-only test.
- `task_submit` currently authenticates a shared `service:shared-mcp-bearer` principal, not an individual human. TenantDirectory membership and `task.create` policy are checked; the response is only `intent_accepted` and `task_created=false`.
- Scheduler uses a global Queue Durable Object with a global cap of 5,000 PENDING/PROCESSING intents and a batch of at most 10 per cron invocation; main and Staging config use once-per-minute cron. Per-Tenant fairness/quota is not established.
- The private HMAC intake binds timestamp/nonce/body digest, but no persisted one-time nonce-consumption registry was found. Queue-level Tenant/project idempotency provides business replay protection for identical keys/payloads.
- PR #606 exact head `eb12409f8be10028c80eb75943c3b56d6ff86416` Full History run `47792291277` failed closed on eight historical coordinates; the PR-diff scan itself reported no leaks. The existing source review classifies coordinates as source/test/Git metadata, but the scanner remains FAILED_CLOSED and no broad suppression is authorized.

### 7.6 Latest PR #606 Full History result — 2026-12-07

The current audit branch head is `fdce5e3067f09d9715f34d5098327d6aad6ac52b`. Its Full History run `47794003064`, job `146543067986`, completed **FAILURE**:
- PR-diff Gitleaks scan: `no leaks found` (about 91.14 KB).
- Full-history scan: 7,699 commits / about 23.26 MB.
- Historical baseline: 8 `generic-api-key` coordinates, 0 malformed, 0 truncated; process exits code 2.
- The eight coordinates are unchanged from the prior audited set: historical `CLAIM_KEYS_V2` code identifier; one old audit document coordinate; three Gitleaks test metadata lines; three synthetic Scheduler test literals.
- Current source review classifies them as source/test/Git metadata, not verified live credentials. The Full History gate nevertheless remains FAILED_CLOSED. Do not equate clean PR-diff scan with clean repository history; no broad allowlist or history rewrite is authorized.

## 8. High-priority unresolved decisions and blockers

| Priority | Issue | Why it blocks integration | Required resolution |
|---|---|---|---|
| P1 | OpenClaw optional adapter scope | Owner decision now preserves it as optional and defers it from the critical path; PR #603/#561 wording must distinguish no active runtime from permanent architecture exclusion | Scope reconciliation in candidate architecture/tests; later adapter contract and hostile-tested implementation before activation |
| P0 | No complete end-to-end runtime journey | Source tests do not demonstrate usable product workflows | Define canonical journeys and verify them in Staging with real identities and persistent outputs |
| P0 | Backend tenant identity and authorization | Shared Bearer auth is not end-user or tenant authorization | Approve identity issuer, tenant/project policy, isolation and key lifecycle; implement and adversarially test |
| P0 | Executor worker credentials and runtime client | Gateway has no verified provisioned worker identity or operational client | Define secure enrollment/revocation, secret custody, lease controller and runtime adapter |
| P0 | Artifact registry/storage/verifier | Result digest without retrievable immutable artifact cannot prove completion | Implement logical registry, durable storage, read-back/digest verification and independent machine verifier |
| P1 | Capability catalog is incomplete | Backend `capabilities.yml` defines only governance policy enforcement and template provisioning; it is not a cross-repository product capability inventory | Define a versioned canonical capability schema and map every registry ID to owners, contracts, tests and evidence |
| P1 | Semantic search mismatch | Docs promise semantic while source/backend do not provide it | Implement semantic retrieval or obtain explicit approval for a versioned contract change |
| P1 | Strategic Intelligence and multi-model routing | Current Cloud Agent is single-model and read-only | Specify and implement model/tool routing, budget/fallback and evidence contracts |
| P1 | Domain islands and evaluations | Existing agent templates do not cover the defined domain architecture | Define each domain's scope, tools, data policy, evaluation set and E2E journey |
| P1 | Proof/contradiction engine | Architecture and review documents do not prove an operational refutation workflow | Implement claim lifecycle, counter-evidence, falsification execution and provenance-preserving reconciliation |
| P1 | Backend release checklist | Production jobs are skipped or fail-closed | Reconcile each checklist item with evidence; do not mark unsupported items complete |
| P2 | Multi-platform clients | Web snapshot does not establish desktop/iOS/Android clients | Define platform requirements and shared auth/state contracts before implementation |

## 9. Required next engineering sequence

1. **Owner decision record:** settle OpenClaw scope and confirm the target architecture without changing protected contracts.
2. **Contract inventory:** enumerate every cross-repository API, event, data schema, identity assertion, Task/Lease state and artifact format. Record producer, consumer, version, failure semantics and tests.
3. **Capability decomposition:** split each broad capability into independently testable atomic acceptance units. Assign one owner and one authoritative state store to each.
4. **Parallel repair branches:** work only on isolated branches; keep PR dependencies explicit. Do not create another stacked PR unless it has a named parent and exact SHA.
5. **Integrated candidate:** pin exact SHAs across all three repositories and run contract, integration, security, tenant-isolation, concurrency, recovery and cost tests on that exact set.
6. **Staging E2E:** execute every approved user journey with real service bindings and credentials; verify persistent read-back, audit evidence and failure recovery.
7. **Release review:** separately verify migrations, secrets, backups/restores, rollback, observability, performance, cost and incident response. Production remains NO-GO until evidence is complete and separately authorized.

## 10. Hostile review: ways this registry could be wrong

- **Stale source refs:** every claim is bound to an immutable SHA; refresh refs and rerun checks before using this registry for a merge decision.
- **PR descriptions overstate implementation:** treat PR prose as a lead, not proof; inspect changed source and tests.
- **Green CI hides skipped jobs:** inspect job-level conclusions, not only workflow conclusion.
- **Mock tests masquerade as runtime proof:** require real network, persistence, identity and read-back tests for operational claims.
- **Stacked branches create false independence:** validate the full parent chain and exact base SHAs.
- **Documentation drift:** compare README, API contract, schemas, client types and runtime behavior; preserve disagreements as DISPUTED.
- **Dashboard status laundering:** a visual state is not a service health signal unless backed by fresh, authenticated runtime evidence.
- **Signature/receipt over-trust:** cryptographic validity does not prove issuer authority, policy correctness or truth of the underlying evidence.
- **Exactly-once overclaim:** idempotency at one API boundary does not guarantee exactly-once external side effects.
- **Capability-name inflation:** an agent template, route, demo or UI card is not a complete user-usable capability.

## 11. Change log

| Version | Date | Change |
|---|---|---|
| 0.1.0-draft | 2026-12-07 | First source-pinned capability inventory, dependency/authority graph, CI evidence and hostile findings across the three repositories |\n| 0.2.0-draft | 2026-12-07 | Reconciled Task Admission proof-chain trace and exact-head Gitleaks status; preserved failed-closed release gate |\n| 0.3.0-draft | 2026-12-07 | Added source-grounded Backend assertion trust-domain decision candidate and route transaction gaps |\n| 0.4.0-draft | 2026-12-07 | Reconciled source Wrangler bindings against live connected Cloudflare account inventory; recorded deployment drift |\n| 0.5.0-draft | 2026-12-07 | Added cross-repository exact-head CI, ancestry and Backend/Hubs integration gate matrix |\n| 0.6.0-draft | 2026-12-07 | Reconciled Backend 120-item checklist against current evidence matrix and exact-head Runtime CI |


## 12. Preserved owner capability baseline — mandatory traceability

The broad capability rows above must not hide or collapse the following independently required architecture elements. Each remains REQUIRED even when implementation or operational evidence is NOT_ESTABLISHED.

| Requirement ID | Required capability | Current evidence classification | Preservation / acceptance rule |
|---|---|---|---|
| MB-REQ-001 | Supreme Command Core | NOT_ESTABLISHED as a complete operational core | Central policy, authority, memory, decision and coordination boundary; no dashboard mock may substitute |
| MB-REQ-002 | Strategic Intelligence & Cognition | NOT_ESTABLISHED | Decompose goals, select specialist domains/models/tools, manage evidence, budgets, fallback and uncertainty |
| MB-REQ-003 | Mission Orchestrator | PARTIAL / NOT_ESTABLISHED end-to-end | Coordinate missions across domain islands and execution adapters while respecting Ledger authority |
| MB-REQ-004 | Proof & Falsification | NOT_ESTABLISHED operationally | Maintain hypotheses, counter-evidence, falsification conditions, discriminating tests and explicit unknown/disputed outcomes |
| MB-REQ-005 | Independent Evaluation / Red Team | NOT_ESTABLISHED as a complete service | Adversarial evaluation is mandatory; independent human review is not a prerequisite |
| MB-REQ-006 | Federated Domain Islands | NOT_ESTABLISHED | General, industrial, economics/markets, accounting and future domains remain in scope |
| MB-REQ-007 | AI Models, Agents and Tools | PARTIAL | Multiple providers/specialists and tool adapters must remain routable; one bounded model agent is not equivalent |
| MB-REQ-008 | Federated Memory & Knowledge | PARTIAL | Preserve BrainEntry/MCP memory while adding governed federation, provenance, namespaces and conflict resolution |
| MB-REQ-009 | Evidence Ledger | PARTIAL | Pin claims to immutable source, test, workflow and runtime evidence |
| MB-REQ-010 | Claim Graph | NOT_ESTABLISHED | Model claims, sources, dependencies, contradictions and state transitions as queryable entities |
| MB-REQ-011 | Contradiction Engine | NOT_ESTABLISHED operationally | Detect conflicts and require counter-evidence and resolution logic; static proof views are insufficient |
| MB-REQ-012 | Security, Governance and Audit | PARTIAL | Preserve tenant identity, authorization, audit integrity, policy and key lifecycle |
| MB-REQ-013 | Cost / Quota / Resource Controls | PARTIAL | Unify budgets, admission, reservation, settlement and fail-closed exhaustion behavior |
| MB-REQ-014 | Recovery, Rollback and Continuity | PARTIAL | Preserve idempotency, crash recovery, migration rollback, checkpointing and cross-session continuity |
| MB-REQ-015 | Runtime / Execution / Client Access | PARTIAL | Keep internal Executor and optional compatible runtime adapters; web/desktop/iOS/Android remain product targets |
| MB-REQ-016 | OpenClaw local/external runtime adapter (optional, deferred) | PRESERVED_OPTIONAL; operational state NOT_ESTABLISHED | Keep adapter compatibility behind Task, Identity, Capability, Lease, Result and Audit contracts; it is not a mandatory dependency and receives no Ledger authority |

These requirements are owner-defined product scope, not claims of current implementation. Map each requirement to atomic capability IDs, code paths, contracts, tests, and operational proof. Any proposed exclusion must follow CAPABILITY_PRESERVATION_POLICY.md and receive explicit owner approval.

## 13. Owner instruction and continuity change log

| Version | Date | Change |
|---|---|---|
| 0.2.0-draft | 2026-12-07 | Added explicit owner-defined architecture requirements and capability-preservation rule; documented that absent implementation is not an approved scope removal |


## 14. Owner decision refinement — MB-DEC-009

OpenClaw is preserved as an optional local/external runtime adapter but deferred from the critical path because the owner has not yet been able to access and use it reliably. The core product must operate without OpenClaw. Operational state remains NOT_ESTABLISHED. This supersedes any interpretation that OpenClaw is mandatory for current delivery, but does not permit permanent architecture-wide exclusion. See `docs/project-state/OPENCLAW_OPTIONAL_RUNTIME_DECISION.md`.


## 15. Cross-repository integration and release-gate matrix

| Candidate layer | Exact-head evidence | Hostile interpretation |
|---|---|---|
| Scheduler / admission / Executor (PRs #599 → #600 → #603) | Exact-head CI, Full History Gitleaks and applicable security workflows passed; ancestry is aligned. | All post-deploy Staging smoke jobs were skipped. Source/CI proof only; connected Cloudflare account has no supporting Scheduler/Directory/Platform Signer workers or bindings (MB-EV-035). |
| Dashboard (PR #561) | Dashboard CI and Full History scan passed; #603 head is proven ancestor (191 ahead / 0 behind). | UI candidate is not a live operational dashboard; no runtime activation or Staging smoke. |
| Backend (PRs #2 → #19) | PR #19 exact-head Runtime CI passes 46/46 with 0 skipped; org-policy and applicable CI pass. Its evidence matrix classifies 68/120 checklist items PASS and 25 PARTIAL. | PR #2's 120-item checklist remains 0 complete / 120 open and its Production Gate fails. PR #19's Production Checklist and Production Gate are skipped, not passed. The 120 open boxes do not prove 120 missing features. Shared API_TOKEN remains, BrainEntry is global and tenant isolation/RLS is not implemented. |
| MCP Hub (PR #58) | CI and real PostgreSQL integration against exact Backend PR #19 candidate pass, including Backend process restart. | This verifies candidate contract behavior, not two-tenant isolation; Backend PR #19 does not provide tenant identity/RLS. |
| Security scan repair (PR #607) | OSS Gitleaks CLI installation and PR-diff scan pass. | Full-history baseline remains FAILED_CLOSED on seven source-reviewed historical coordinates; no clean baseline or merge approval. |
| Capability/evidence registry (PR #606) | Documentation and source-evidence reconciliation only. | Latest exact-head full-history scan fails on the same seven historical coordinates; no runtime or merge proof. |

**Release interpretation:** the PR chain is candidate-level integrated but not production-ready. Green unit/contract workflows do not override skipped Staging smoke, failed/skipped Backend production gates, absent live Cloudflare services, or missing BrainEntry tenant isolation. The Backend's 120 open checklist items are separately mapped to evidence (68 PASS / 25 PARTIAL / 17 OPEN / 3 UNKNOWN / blocked/N/A categories); they are not 120 proven missing features, but they still do not satisfy the fail-closed release checklist. Do not merge the chain as one transaction until each release gate has independent exact-head and runtime evidence.
