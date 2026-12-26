# Cross-Repository Integration Boundary Audit

- **Date:** 2026-12-03
- **Status:** Evidence-backed integration contract proposal; owner decisions remain open where stated
- **Production authorization:** NONE
- **Scope:** Chat-gpt Worker/Orchestrator, Master Brain MCP Hub, Master_Brain Backend, and OpenClaw repository/runtime boundary
- **Method:** Exact-ref source inspection, PR history review, and read-only Cloudflare inventory
- **Safety:** No secret values were read; no Cloudflare resource, binding, route, database, or deployment was changed

## 1. Executive decision

Integrate the projects through versioned, authenticated service contracts. Do **not** physically merge their repositories or treat their existing stores and credentials as interchangeable.

The evidence supports four distinct responsibilities:

1. **Master_Brain Backend** is the current implementation of the canonical BrainEntry HTTP storage API. It owns BrainEntry persistence and receiver-side idempotency for that API.
2. **Master-Brain-MCP-Hub** is the MCP adapter/client for that Backend. It is not the Brain database and cannot passively observe an entire stdio conversation; durable observation requires an explicit \`brain_observe\` call or hook.
3. **Chat-gpt Worker/Orchestrator** contains GitHub/Cloudflare connector logic and source implementations for TenantDirectory, OrchestratorLedger, leases, and Outbox receipts. The latest connected Cloudflare inventory does not show the Ledger or TenantDirectory namespaces required by the tracked configuration. The orchestration implementation is therefore not an active, verified service in that account.
4. **OpenClaw** is a separate agent Gateway/runtime. Its repository and local runtime are not automatically connected to the Brain API or Orchestrator Ledger by virtue of sharing a project name.

These are complementary planes, not four copies of one service. The Backend must not become a second Lease writer; the MCP Hub must not become a second memory database; the Worker must not claim deployed authority from source exports; and OpenClaw must not receive broad Backend or Ledger credentials.

**Immediate rule:** keep memory writes on the documented Brain API; keep Task/Lease/Outbox authority disabled until the Scheduler admission, tenant authorization, independent signer, and live runtime gaps below are closed.

## 2. Evidence snapshots

The following refs were read during this audit:

| Repository | Main ref inspected | Relevant evidence |
|---|---|---|
| \`Chat-gpt\` | \`381ffb0f0c17a620854045eb99a75053d3240b4b\` | Worker, Ledger, identity signer, Wrangler configuration, TRA v2 audit/spec, merged Outbox and reconciliation changes |
| \`Master-Brain-MCP-Hub\` | \`0388e8d5a3860075ecac7a571c5233f73f1f0c12\` | README, API/data contracts, BrainClient, explicit observation tool |
| \`Master_Brain\` | \`a2ac64f2b6d602059f7a3b2c9f31c7a4e6bc8104\` | Project Brief, Express/PostgreSQL runtime, auth middleware, SQL schema and release checklist |
| \`openclaw\` | \`2f5bb506ef61ab6e327df88133bfc68d95e0c90a\` | Gateway/runtime repository README and documented local control-plane model |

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

However, current \`worker.js\` exposes a \`fetch\` handler only; the inspected production entry path does not invoke \`createTask\`, \`claimTask\`, or Ledger reconciliation. A class export and a Wrangler binding declaration do not establish a deployed caller.

The current Ledger \`createTask\` method verifies an HMAC assertion for the fixed \`orchestrator-scheduler / system / createTask\` tuple. The Scheduler assertion helper accepts caller-provided identity/operation/time fields and signs them under the supplied key set; it does not receive or verify a Cloudflare ScheduledController or other independently authenticated event-origin proof. The assertion expected by \`createTask\` does not bind tenant, project, task ID, canonical task digest, or a policy-decision identifier. Tenant/project values are read from the Task payload and checked for syntax/scope, not independently authorized by this assertion.

This is a material admission-authority gap, not a demonstrated remote exploit. The inspected Worker has no production call site and the current Cloudflare inventory has no Ledger namespace. Do not expose this helper to an HTTP/MCP path or enable a Scheduler caller until signer isolation, invocation provenance, request binding, and the intended global-versus-tenant-scoped admission policy are implemented and tested.

The separate TRA v2 work addresses a different operation: reclaiming an expired Lease. The Ledger's Ed25519 verifier can verify bounded signed claims and atomically consume accepted evidence while advancing a Lease generation. It does not create the missing Scheduler/Task-admission authority, and a valid signature does not establish that the underlying evidence is factually true. The TRA signer, evidence provenance/policy, Coordinator, and runtime invocation path remain unimplemented or unverified as recorded in the current-main hostile audit.

The merged schema-v14 Outbox work provides generation-bound receipts and atomic local receipt/settlement. The merged Consumer v2 assertion binds a receipt to a specific event and rejects cross-event substitution. Those controls are source/test-supported; no live Consumer runtime, external provider idempotency, or exactly-once external side-effect guarantee is established.

### 3.4 Agent execution plane — OpenClaw

OpenClaw documents its Gateway as a local control plane for sessions, tools, events, and channels. Its repository/runtime is a separate execution environment, not the canonical Brain database and not the Orchestrator Ledger.

No verified contract in the inspected repositories currently binds an OpenClaw session/agent identity to a Backend principal, TenantDirectory membership, Task ID, Lease generation, or Outbox receipt. Do not infer this binding from a reachable Gateway URL or a shared project identifier. Do not reuse the Hub API key, Cloudflare MCP token, Ledger signing key, or Tailscale credentials as OpenClaw credentials.

A future OpenClaw adapter must be a narrow executor boundary: authenticated task fetch/claim, immutable task scope, short-lived operation-bound proof, lease-generation fencing, bounded result submission, and explicit idempotent acknowledgement. It must not be a generic reverse proxy to local services or cloud APIs.

## 4. Authentication and identity are not federated

The inspected systems have distinct trust boundaries:

| Boundary | Current credential/interface | What it proves | What it does not prove |
|---|---|---|---|
| Hub → Brain Backend | \`BRAIN_API_KEY\` = Backend \`API_TOKEN\` | Possession of the shared service token | End-user identity, Tenant membership, per-entry Tenant authorization |
| Client → Cloudflare MCP Worker | \`MCP_AUTH_TOKEN\` and Worker policy/configuration | Worker-level client authentication when enabled | Backend identity or OpenClaw execution identity |
| Worker → Ledger | HMAC Worker assertions | Possession of the assertion-signing capability and the encoded operation scope | Genuine scheduled-event origin or authorization of the exact Task payload unless explicitly bound |
| TRA → Ledger | Ed25519 verifier-only envelope v2 | Signature by a configured issuer over the v2 claims | Truth or independence of evidence, or authority to write Lease state outside the Ledger |
| OpenClaw client → Gateway | Gateway's own local/remote authentication and transport | Access to that Gateway under its own policy | Brain API or Ledger authorization |

No common OIDC issuer, principal mapping, tenant-claim contract, revocation protocol, or end-to-end correlation identity is established across these boundaries. Keep credentials distinct. A service token must not become a user's identity simply because the request passed through an MCP server.

## 5. Live runtime findings and release boundary

The connected Cloudflare account was inspected GET-only on 2026-12-03. It returned three Worker scripts: \`chat-gpt111\`, \`chat-gpt111-staging\`, and \`master-brain-cloud-agent\`. Its listed Durable Object namespaces were the AgentBudget, AgentSession, and staging WriteControl classes. No \`OrchestratorLedger\` or \`TenantDirectory\` namespace was present in that inventory. The staging \`WRITE_CONTROL\` binding is not a substitute for either class.

No Cloudflare resource was modified. Do not create namespaces, bind secrets, add Cron/Queue consumers, update routes, or deploy merely to make source configuration appear live. Those are separate release actions requiring a staging acceptance plan, exact artifact provenance, rollback and explicit authorization.

In the Backend repository, PR #2 remains Open/Draft as last inspected. The production checklist contained 120 open items and zero completed items; its Production gate failed for that reason. The PR must not be merged by checking boxes, weakening the gate, or reclassifying unknown evidence. Resolve its branch/base and CI evidence separately from this cross-repository contract.

## 6. Adversarial integration cases that remain open

The following cases are release blockers, not assumptions to be waived:

1. **Cross-tenant Brain access:** two tenants attempt to read, update, delete, or replay one another's entries using the same Backend service token. The current schema/API has no proven tenant filter or database isolation control.
2. **Forged Scheduler provenance:** a non-scheduled request path attempts to mint a \`createTask\` assertion. Current helper inputs do not establish event origin; no production caller exists to enforce an exclusive boundary.
3. **Task substitution:** a valid Scheduler assertion is paired with another tenant/project/task payload or a modified canonical Task digest. The current assertion scope does not bind those fields.
4. **Revocation race:** membership/policy revocation commits between admission authorization and actual execution start. A receipt that authorizes a start is not itself proof that execution began before revocation.
5. **Outbox wake-up loss:** SQL commit succeeds but a Queue/alarm wake-up is lost, delayed, or retried. Recovery must rely on durable discovery/replay, not an assumed atomic transaction across SQLite and Cloudflare scheduling.
6. **Ledger identity/partition mismatch:** two callers derive different Durable Object identities for the same tenant/task or collide on an unintended global identity. The canonical partition and ID derivation must be specified and tested.
7. **OpenClaw stale executor:** an old process resumes after Lease reassignment and attempts to submit a result or external effect using a previous generation.
8. **Ambiguous external delivery:** the provider accepts a request but acknowledgement is lost. The system must reconcile with provider idempotency or explicitly retain at-least-once semantics; a local SQLite transaction cannot guarantee exactly-once external effects.
9. **Memory/API split-brain:** a writer uses legacy \`/memory/*\` while a reader uses \`/api/brain/*\`. No silent equivalence, automatic migration, or shared deduplication is allowed without a versioned migration and reconciliation proof.
10. **Observation omission:** an MCP client does not call \`brain_observe\`. The system must report the gap rather than claim ambient memory capture.

## 7. Atomic integration sequence

### Gate 0 — preserve the existing boundaries

- Keep all four repositories separate.
- Keep the existing BrainEntry API contract and legacy API separate.
- Keep Task/Lease/Outbox writes inside the Ledger authority if and when that service is enabled.
- Keep TRA private keys outside the public Worker, Ledger, Coordinator, MCP Hub, and OpenClaw.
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
- OpenClaw executor identity and result acknowledgement.

Do not silently add fields to existing BrainEntry v1 or reconciliation evidence v2. Use a new version and explicit compatibility tests.

### Gate 3 — implement only isolated adapters

- Hub remains a typed MCP client of the Brain API.
- Backend owns BrainEntry persistence and tenant checks.
- Worker exposes no Scheduler signer through public MCP/HTTP request paths.
- A separately governed signer issues only narrowly scoped admission/reconciliation proofs.
- Coordinator may gather evidence and retry but cannot mutate Ledger state or self-sign.
- OpenClaw uses a narrow executor adapter; it never receives a general Backend token or TRA private key.

### Gate 4 — prove failure semantics in staging

Required tests include cross-tenant negative tests, fake scheduled-event origin, tenant/task substitution, replay, revocation ordering, lost acknowledgement, Outbox wake-up recovery, duplicate provider delivery, stale OpenClaw generation, missing \`brain_observe\`, and legacy/canonical memory separation.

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
| Scheduler-to-Task admission authority | NOT ESTABLISHED; do not activate |
| Independent TRA and evidence provenance | NOT ESTABLISHED; do not activate |
| OpenClaw-to-Ledger executor contract | NOT ESTABLISHED |
| Live Cloudflare Ledger/TenantDirectory runtime | NOT PRESENT IN THE RETURNED INVENTORY |
| Staging acceptance and Production readiness | NOT APPROVED / UNKNOWN where evidence is absent |

The correct next engineering unit is not a repository merge. It is a versioned identity/ownership contract followed by one isolated, testable adapter at a time.
