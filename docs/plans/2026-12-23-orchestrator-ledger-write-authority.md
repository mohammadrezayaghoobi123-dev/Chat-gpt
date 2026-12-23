# Orchestrator Ledger Write Authority — Inventory Implementation Plan

> **For agentic workers:** Use the host's available task-by-task implementation workflow. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Produce a revision-pinned, cross-repository inventory of every Orchestrator Ledger mutation surface, its callers, identity model, and runtime binding before changing authorization behavior.

**Architecture:** Keep the existing Orchestrator Ledger as the sole Task-state authority. The approved target is Orchestrator-only mutation with independent Ledger-side authorization. This first atomic deliverable is an evidence inventory; it deliberately does not implement a new identity protocol or alter runtime behavior before all callers and trust boundaries are known.

**Tech Stack:** GitHub source/API inspection; JavaScript ES modules; Cloudflare Durable Objects; Vitest Cloudflare Workers test harness; Node.js test runner; Markdown evidence artifacts.

## Global Constraints

- Only Orchestrator Runtime may issue Task lifecycle mutation commands.
- Agent, MCP Client, Executor, and Verifier principals must not directly mutate Ledger.
- Ledger independently authenticates and authorizes every mutation.
- Ledger remains the single source of truth for Task state/version, lease/fencing, idempotency, and Outbox state.
- Tenant and Project scope are derived from trusted identity context; caller-supplied scope is not authority.
- Preserve atomic version, lease, fencing, idempotency, replay, and audit invariants.
- Missing source/runtime visibility is UNKNOWN and blocks enforcement rollout; do not infer absence from an incomplete search.
- Do not create a second Ledger or move Task state into Brain Store.
- No API/data contract, schema, secret, Cloudflare configuration, Main, Production, merge, or deployment changes are authorized by this plan.
- Existing Main baselines at plan creation: Chat-gpt `c17d5385a62d2d1ea3be7ff7577b52be7ffafb8b`; Master_Brain `489d086d38f46165084c7c6b5bf918be83f9fa0a`; Master-Brain-MCP-Hub `07c0a5c392a50fbd1b4adde93be033f406e76243`.

---

### Task 1: Build the complete Ledger mutation authority inventory

**Files:**
- Create: `docs/audits/2026-12-23-orchestrator-ledger-write-authority-inventory.md`
- Inspect: `cloud-engineering-connector/orchestrator-ledger.js`
- Inspect: `cloud-engineering-connector/orchestrator-worker-identity.js`
- Inspect: `cloud-engineering-connector/orchestrator-owner-assertion.js`
- Inspect: `cloud-engineering-connector/orchestrator-admission.js`
- Inspect: `cloud-engineering-connector/worker.js`
- Inspect: `cloud-engineering-connector/index.js`
- Inspect: `cloud-engineering-connector/wrangler.toml`
- Inspect: `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-*.test.js`
- Inspect: `cloud-engineering-connector/cloudflare-test/orchestrator-worker-identity-scope.test.js`
- Inspect: `Master-Brain-MCP-Hub/src/index.ts`, `src/tools/*.ts`, and backend integration tests.
- Inspect: `Master_Brain/CONTRACTS/*.md`, `infra/src/**`, `infra/test/**`, and migrations.

**Interfaces:**
- Consumes: exact Main revisions and file/blob SHAs listed in the inventory.
- Produces: a table of every Ledger RPC that mutates durable state, caller/principal, assertion role and operation, tenant/project/task binding, lease/fencing use, replay/idempotency mechanism, source call sites, test coverage, and runtime binding evidence.
- Produces: explicit UNKNOWN entries for inaccessible repositories, unindexed code, connected accounts, or deployed callers that cannot be established from available evidence.

- [ ] **Step 1: Enumerate the Durable Object RPC surface**

Read every public method in `orchestrator-ledger.js`. Classify it as read-only, Task lifecycle mutation, lease mutation, Outbox mutation, audit mutation, webhook admission/replay bookkeeping, owner command, or maintenance. Do not classify solely from method names; inspect its transaction and writes.

- [ ] **Step 2: Enumerate each authentication path**

Trace every call to `verifyWorkerAssertion`, `verifyOwnerAssertion`, and every assertion minting function. Record exact subject, role, operation allowlist, claims, audience, issuer, expiry, replay consumption, and environment key name. Never copy or expose key values.

- [ ] **Step 3: Enumerate callers and bypass paths**

Inspect every Worker entry point, Durable Object binding, service binding, scheduled event, queue consumer, webhook handler, MCP tool, repository client, test fixture, and cross-repository workflow that can reach a mutation. Record source line ranges and exact revision. If GitHub search or a repository tree is incomplete, mark the corresponding caller set UNKNOWN.

- [ ] **Step 4: Map tests to authorization invariants**

For each mutation method, identify tests for positive authorization, direct Agent/Executor/MCP denial, tenant/project substitution, wrong operation/audience, expiry/replay, stale lease/fencing, expected-version races, crash/retry, and durable-state non-mutation on rejection. Distinguish tests that exist from tests that are missing.

- [ ] **Step 5: Record source-to-runtime parity**

Compare Worker source exports, production/staging Wrangler bindings, deployed Worker settings, Durable Object namespaces, and service identity configuration. A Wrangler declaration or unit test is not evidence of live deployment. Record each environment separately and do not infer another Cloudflare account's state.

- [ ] **Step 6: Verify the inventory artifact**

Run: `git diff --check`
Expected: no whitespace errors.

Run: `git diff -- docs/audits/2026-12-23-orchestrator-ledger-write-authority-inventory.md`
Expected: only the new audit artifact; all conclusions have exact SHA/path evidence and uncertainty labels.

Run: `npm run test:node` from `cloud-engineering-connector` only if any test fixtures or source files were changed; this documentation-only task must not alter runtime code.

- [ ] **Step 7: Commit the independent inventory deliverable**

```bash
git add docs/audits/2026-12-23-orchestrator-ledger-write-authority-inventory.md
git commit -m "docs(audit): inventory orchestrator ledger write authority"
```

**Exit gate:** Every mutation RPC and known caller is classified; Agent/Executor direct mutation exposure is demonstrated or explicitly UNKNOWN; all runtime binding claims are environment- and revision-specific. No code change begins while a mutation path or service identity remains unclassified.

## Deferred implementation gates

The following are deliberately not implementation tasks in this inventory plan because the repository evidence does not yet settle the externally observable identity protocol or runtime topology:

- Canonical Orchestrator Runtime placement and its actual deployed request path.
- Orchestrator service identity issuer, audience, key custody, rotation, revocation, and recovery.
- Whether Scheduler, Reconciler, Outbox Publisher, Outbox Consumer, Webhook Owner, and Audit Producer use one or several narrowly scoped service identities.
- Whether the current Worker entry point will host Orchestrator Runtime or call a separately deployed internal Worker/service binding.
- Compatibility and migration semantics for existing agent assertion clients.
- Audit atomicity and receipt recovery behavior across the owning stores.

These are decision seams, not permission to guess. Once Task 1 closes, a separate implementation plan will specify exact interfaces and tests for the next independently reviewable slice.
