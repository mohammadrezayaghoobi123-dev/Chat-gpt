# Cross-Repository Integration Boundary Audit

- **Date:** 2026-12-03
- **Status:** Evidence-backed integration contract proposal; owner decisions remain open where stated
- **Production authorization:** NONE
- **Scope:** Chat-gpt Worker/Orchestrator, Master Brain MCP Hub, Master_Brain Backend, 
- **Method:** Exact-ref source inspection, PR history review, and read-only Cloudflare inventory
- **Safety:** No secret values were read; no Cloudflare resource, binding, route, database, or deployment was changed

## Superseding scope amendment — 2026-12-07

**Owner decision MB-DEC-009:** OpenClaw is preserved as an OPTIONAL local/external runtime adapter but DEFERRED from the critical path because reliable access has not yet been established. The current deployment profile may have no active OpenClaw runtime, and this integration release does not require OpenClaw to operate. This is not an architecture-wide exclusion. Any future compatible runtime adapter must consume the shared Task/Identity/Capability/Lease/Result/Audit contracts through the bounded Executor Gateway and must not own Task, Lease, admission, or settlement authority. The Orchestrator Ledger remains authoritative. No OpenClaw credentials, runtime connection, or activation is authorized by this decision. Bootstrap, install, watchdog and device-specific assets are not automatically restored; each requires separate platform, security and test assessment. The owner decision record is pinned in the capability-registry candidate PR #606.

The active integration scope contains three repositories: Chat-gpt, Master-Brain-MCP-Hub, and Master_Brain. Historical PR-census records remain archival evidence and do not create an active dependency.


## 1. Executive decision

Integrate the projects through versioned, authenticated service contracts. Do **not** physically merge their repositories or treat their existing stores and credentials as interchangeable.

The evidence supports four distinct responsibilities:

1. **Master_Brain Backend** is the current implementation of the canonical BrainEntry HTTP storage API. It owns BrainEntry persistence and receiver-side idempotency for that API.
2. **Master-Brain-MCP-Hub** is the MCP adapter/client for that Backend. It is not the Brain database and cannot passively observe an entire stdio conversation; durable observation requires an explicit \`brain_observe\` call or hook.
3. **Chat-gpt Worker/Orchestrator** contains GitHub/Cloudflare connector logic and source implementations for TenantDirectory, OrchestratorLedger, leases, and Outbox receipts. The latest connected Cloudflare inventory does not show the Ledger or TenantDirectory namespaces required by the tracked configuration. The orchestration implementation is therefore not an active, verified service in that account.

These are complementary planes, not three copies of one service. The Backend must not become a second Lease writer; the MCP Hub must not become a second memory database; and the Worker must not claim deployed authority from source exports.

**Immediate rule:** keep memory writes on the documented Brain API; keep Task/Lease/Outbox authority disabled until the Scheduler admission, tenant authorization, independent signer, and live runtime gaps below are closed.

## 2. Evidence snapshots

The following refs were read during this audit:

| Repository | Main ref inspected | Relevant evidence |
|---|---|---|
| \`Chat-gpt\` | \`381ffb0f0c17a620854045eb99a75053d3240b4b\` | Worker, Ledger, identity signer, Wrangler configuration, TRA v2 audit/spec, merged Outbox and reconciliation changes |
| \`Master-Brain-MCP-Hub\` | \`0388e8d5a3860075ecac7a571c5233f73f1f0c12\` | README, API/data contracts, BrainClient, explicit observation tool |
| \`Master_Brain\` | \`a2ac64f2b6d602059f7a3b2c9f31c7a4e6bc8104\` | Project Brief, Express/PostgreSQL runtime, auth middleware, SQL schema and release checklist |

The Chat-gpt code findings below are pinned to the same current source blobs observed on \`main\`: \`worker.js\` = \`8911b4fc7df279ecbea7689506e0f814b2414dff\`, \`orchestrator-ledger.js\` = \`35662c3f39440e5bf3bcde0e7066100b5babc25d\`, and \`orchestrator-worker-identity.js\` = \`fc3adc086a0ae596a1df0c2c651ffe6a604b6743\`.

## 3. System-of-record boundaries

### 3.1 Brain memory plane — Master_Brain Backend

The Hub's documented client contract targets \`/api/brain/*\`. The Backend source implements this surface with PostgreSQL tables \`brain_entries\` and \`brain_entry_idempotency\`. The receiver stores an idempotency key, request hash, and original response so an identical retry can replay the original result and a conflicting reuse can be rejected.

The Hub computes a canonical request digest and sends an \`Idempotency-Key\` for BrainEntry creation. This is a useful receiver-side retry contract; it does not create exactly-once behavior for other services or external providers.

The Backend still contains a separate legacy \`/memory/*\` surface with \`memory\` and \`memory_idempotency\`. The SQL schema explicitly keeps these legacy records separate from \`brain_entries\`. No migration or reconciliation between the two data families is established here. Do not silently merge, dual-write, or infer equivalence between their IDs and types.

**Critical multi-tenancy gap:** the current BrainEntry request/source schema and \`brain_entries\` table do not define a mandatory \`tenant_id\` ownership field or row-level tenant authorization. The current protected API uses one configured \`API_TOKEN\`; the Hub's \`BRAIN_API_KEY\` must equal that token. \`source.user_id\` and \`source.project\` are descriptive metadata, not proof of caller identity or authorization. Therefore, the current evidence does not establish tenant-isolated Brain storage. Do not connect multiple tenants or expose shared memory under the assumption that metadata fields enforce isolation.

The repository's root \`README.md\` and \`docs/PROJECT_BRIEF.md\` describe a governance-only repository with no runtime service, while \`infra/src/index.js\` contains an Express/PostgreSQL API runtime. This documentation/code authority mismatch is already recorded in the open Backend governance PR; it must be reconciled without erasing either the actual runtime or the governance controls.

### 3.2 MCP edge plane — Master-Brain-MCP-Hub

The Hub's README explicitly defines it as an MCP edge which calls the Backend through \`BrainClient\`. Its local SQLite deduplication store is not the Brain database; it stores hashes to reduce duplicate Auto-Memory submissions.

MCP stdio does not provide passive access to the full conversation transcript. The Hub requires an explicit \`brain_observe\` invocation, hook, or agent integration to persist an observation. A green Hub build does not prove that the correct hooks are installed in every client or that all conversations are observed.

The documented protected-route credential is \`BRAIN_API_KEY\`, which must match Backend \`API_TOKEN\`. This is a service credential boundary, not a user/tenant identity federation contract.

### 3.3 GitHub/Cloudflare connector and orchestration plane — Chat-gpt

The Worker source contains tenant-context and project-policy authorization for its GitHub change path. It also exports Durable Object classes for orchestration-related components through the repository entry point.

The root worker.js exposes the connector's fetch handler; it is not the Scheduler entry point. The current branch contains a separate platform-admission-scheduler/worker.js with an internal /internal/v1/intents intake route and a Cloudflare scheduled(controller, env) handler. The intake route authenticates and enqueues intents; the scheduled path claims bounded batches, invokes processIntent, creates the orchestrator-scheduler assertion, and calls Ledger createTask and reconcileTaskAdmission through the internal Durable Object binding.

This closes the earlier source-level absence of a Scheduler call site. It does not establish live Cron invocation, provisioned Ledger/TenantDirectory namespaces, or deployed service bindings. The assertion helper itself does not cryptographically verify a ScheduledController; its trust depends on keeping assertion creation confined to the Scheduler's platform-invoked scheduled path and keeping its HMAC key isolated from public Worker/MCP paths. Exact source and tests must continue to prove that the intake/fetch path cannot mint the assertion. Treat runtime provenance as UNKNOWN until a separately approved Staging Cron invocation is observed.

The separate TRA v2 work addresses a different operation: reclaiming an expired Lease. The Ledger's Ed25519 verifier can verify bounded signed claims and atomically consume accepted evidence while advancing a Lease generation. It does not create the missing Scheduler/Task-admission authority, and a valid signature does not establish that the underlying evidence is factually true. The TRA signer, evidence provenance/policy, Coordinator, and runtime invocation path remain unimplemented or unverified as recorded in the current-main hostile audit.

The merged schema-v14 Outbox work provides generation-bound receipts and atomic local receipt/settlement. The merged Consumer v2 assertion binds a receipt to a specific event and rejects cross-event substitution. Those controls are source/test-supported; no live Consumer runtime, external provider idempotency, or exactly-once external side-effect guarantee is established.

### 3.4 Optional execution runtime adapters — deferred from the critical path

The platform authority boundary remains the authenticated Executor Gateway and Orchestrator Ledger in this repository. No external runtime is required for this integration release, and no OpenClaw runtime, credential, session bridge or adapter is currently active or configured. However, MB-DEC-009 preserves OpenClaw as a possible optional adapter rather than excluding it from the target architecture. Any future adapter must consume only Ledger-authorized claims through the Gateway, bind identity and Lease generation to the execution context, and return bounded results/evidence through the approved contracts. It must not create a second admission, Lease or completion authority. Runtime-specific enrollment, credential custody, lease renewal, cancellation, retry, crash recovery, result read-back and audit acceptance remain future gates. No bootstrap/watchdog assets are restored automatically.

## 4. Authentication and identity are not federated

The inspected systems have distinct trust boundaries:

| Boundary | Current credential/interface | What it proves | What it does not prove |
|---|---|---|---|
| Hub → Brain Backend | \`BRAIN_API_KEY\` = Backend \`API_TOKEN\` | Possession of the shared service token | End-user identity, Tenant membership, per-entry Tenant authorization |
| Client → Cloudflare MCP Worker | \`MCP_AUTH_TOKEN\` and Worker policy/configuration | Worker-level client authentication when enabled | Backend identity or tenant authorization |
| Worker → Ledger | HMAC Worker assertions | Possession of the assertion-signing capability and the encoded operation scope | Genuine scheduled-event origin or authorization of the exact Task payload unless explicitly bound |
| TRA → Ledger | Ed25519 verifier-only envelope v2 | Signature by a configured issuer over the v2 claims | Truth or independence of evidence, or authority to write Lease state outside the Ledger |

No common OIDC issuer, principal mapping, tenant-claim contract, revocation protocol, or end-to-end correlation identity is established across these boundaries. Keep credentials distinct. A service token must not become a user's identity simply because the request passed through an MCP server.

## 5. Live runtime findings and release boundary

The connected Cloudflare account was inspected GET-only on 2026-12-03. It returned three Worker scripts: \`chat-gpt111\`, \`chat-gpt111-staging\`, and \`master-brain-cloud-agent\`. Its listed Durable Object namespaces were the AgentBudget, AgentSession, and staging WriteControl classes. No \`OrchestratorLedger\` or \`TenantDirectory\` namespace was present in that inventory. The staging \`WRITE_CONTROL\` binding is not a substitute for either class.

No Cloudflare resource was modified. Do not create namespaces, bind secrets, add Cron/Queue consumers, update routes, or deploy merely to make source configuration appear live. Those are separate release actions requiring a staging acceptance plan, exact artifact provenance, rollback and explicit authorization.

In the Backend repository, PR #2 remains Open/Draft as last inspected. The production checklist contained 120 open items and zero completed items; its Production gate failed for that reason. The PR must not be merged by checking boxes, weakening the gate, or reclassifying unknown evidence. Resolve its branch/base and CI evidence separately from this cross-repository contract.

## 6. Adversarial integration cases that remain open

The following cases are release blockers, not assumptions to be waived:

1. **Cross-tenant Brain access:** two tenants attempt to read, update, delete, or replay one another's entries using the same Backend service token. The current schema/API has no proven tenant filter or database isolation control.
2. **Forged Scheduler provenance:** an HTTP/MCP path attempts to mint a createTask assertion. The current source confines assertion creation to processIntent, reached from the Scheduler's scheduled() handler; the public-facing intake route only authenticates and enqueues. Keep the HMAC key isolated and prove no other production call path can mint this assertion. Live Cron invocation remains UNKNOWN until Staging evidence exists.
3. **Task substitution:** a valid Scheduler assertion is paired with another tenant/project/task payload or a modified canonical Task digest. The current assertion scope does not bind those fields.
4. **Revocation race:** membership/policy revocation commits between admission authorization and actual execution start. A receipt that authorizes a start is not itself proof that execution began before revocation.
5. **Outbox wake-up loss:** SQL commit succeeds but a Queue/alarm wake-up is lost, delayed, or retried. Recovery must rely on durable discovery/replay, not an assumed atomic transaction across SQLite and Cloudflare scheduling.
6. **Ledger identity/partition mismatch:** two callers derive different Durable Object identities for the same tenant/task or collide on an unintended global identity. The canonical partition and ID derivation must be specified and tested.
7. **Ambiguous external delivery:** the provider accepts a request but acknowledgement is lost. The system must reconcile with provider idempotency or explicitly retain at-least-once semantics; a local SQLite transaction cannot guarantee exactly-once external effects.
8. **Memory/API split-brain:** a writer uses legacy \`/memory/*\` while a reader uses \`/api/brain/*\`. No silent equivalence, automatic migration, or shared deduplication is allowed without a versioned migration and reconciliation proof.
9. **Observation omission:** an MCP client does not call \`brain_observe\`. The system must report the gap rather than claim ambient memory capture.

## 7. Atomic integration sequence

### Gate 0 — preserve the existing boundaries

- Keep the three in-scope repositories separate.
- Keep the existing BrainEntry API contract and legacy API separate.
- Keep Task/Lease/Outbox writes inside the Ledger authority if and when that service is enabled.
- Keep TRA private keys outside the public Worker, Ledger, Coordinator, and MCP Hub.
- Keep all unproven runtime and identity states as \`UNKNOWN\` or \`NOT ESTABLISHED\`, not PASS.

### Gate 1 — approve the identity and ownership model

Before code integration, define one versioned mapping for principal, tenant, project, task, session, and correlation IDs. Decide whether the Brain Backend is single-tenant or multi-tenant. If multi-tenant, implement and test server-derived tenant authorization and database-enforced isolation; metadata fields and a shared bearer token are insufficient.

Explicitly decide which component owns Task admission and whether it is platform-global or tenant-scoped. Do not let both Backend Postgres and OrchestratorLedger independently mutate Task/Lease state.

### Gate 2 — publish versioned contracts

Publish separate contracts for:
- BrainEntry persistence and idempotency;
- Task Admission authorization (including tenant/project/task, canonical request digest, principal, policy version, expiry, revocation semantics, and correlation ID);
- Lease claims/results and generation fencing;
- Outbox event/receipt delivery;

Do not silently add fields to existing BrainEntry v1 or reconciliation evidence v2. Use a new version and explicit compatibility tests.

### Gate 3 — implement only isolated adapters

- Hub remains a typed MCP client of the Brain API.
- Backend owns BrainEntry persistence and tenant checks.
- Worker exposes no Scheduler signer through public MCP/HTTP request paths.
- A separately governed signer issues only narrowly scoped admission/reconciliation proofs.
- Coordinator may gather evidence and retry but cannot mutate Ledger state or self-sign.

### Gate 4 — prove failure semantics in staging

Required tests include cross-tenant negative tests, scheduled-handler-only assertion issuance, rejection of non-scheduled intake as an assertion-minting path, tenant/task substitution, replay, revocation ordering, lost acknowledgement, Outbox wake-up recovery, duplicate provider delivery, missing brain_observe, and legacy/canonical memory separation.

Staging must use the exact candidate artifact, actual provisioned namespaces and bindings, safe synthetic tenants, secret-presence-only checks, bounded negative probes, and a tested rollback. Dry-run tests are not deployment evidence.

### Gate 5 — Production decision

Production remains a separate authorization. It requires an approved trust model, independent review of the exact deployed artifact, evidence-backed readiness, backup/restore and rollback rehearsal, monitoring, and an explicit production change approval. No action in this document authorizes a Production mutation.

## 8. PR disposition

- **PR #425:** keep Draft/Open and do not merge. Its 69-commit branch is divergent; its own 2026-12-03 re-evaluation records stale schema assumptions, incompatible receipt format, failed Durable Object regression tests, historical secret-scan findings, and selected-component salvage only.
- **PR #428:** retain its hostile findings as historical review evidence until their contract blockers are explicitly addressed in a current-main implementation.
- **PR #416 and #423:** their scheduler reachability and signer-provenance findings remain materially relevant. The source observations were revalidated above on current main; their old-base documents must not be mistaken for current source snapshots.
- **PR #465:** retain as a dated 2026-11-24 Cloudflare parity/authentication probe record. It is historical evidence, not the current Cloudflare inventory.
- Do not bulk-merge old branches or close an audit solely because it is old. Preserve traceability and supersede only after its unique findings have been carried into a current, exact-ref record.

## 9. Final classification

| Capability | Current classification |
|---|---|
| Hub-to-Backend BrainEntry API contract | IMPLEMENTED IN SOURCE; runtime end-to-end deployment not established here |
| BrainEntry receiver idempotency | IMPLEMENTED IN SOURCE; does not prove cross-service exactly-once behavior |
| Backend multi-tenant isolation | NOT ESTABLISHED |
| Explicit MCP Auto-Memory observation | IMPLEMENTED AS A TOOL; client hooks/coverage are not ambient or universally established |
| Ledger Outbox receipt and event-scope checks | SOURCE/TEST-SUPPORTED |
| Scheduler-to-Task admission authority | SOURCE-IMPLEMENTED; live Cron invocation and DO/binding provisioning NOT VERIFIED; do not activate |
| Independent TRA and evidence provenance | NOT ESTABLISHED; do not activate |
| Live Cloudflare Ledger/TenantDirectory runtime | NOT PRESENT IN THE RETURNED INVENTORY |
| Staging acceptance and Production readiness | NOT APPROVED / UNKNOWN where evidence is absent |

The correct next engineering unit is not a repository merge. It is a versioned identity/ownership contract followed by one isolated, testable adapter at a time.
