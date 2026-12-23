# Orchestrator Ledger Write-Authority Inventory

**Status:** Initial source inventory; not yet exhaustive across all deployed environments
**Prepared:** 2026-12-23
**Purpose:** Establish the actual Ledger mutation surface before implementing the approved Orchestrator-only write boundary.

## 1. Revision pins and evidence scope

| Repository | Main SHA inspected | Evidence |
|---|---|---|
| `mohammadrezayaghoobi123-dev/Chat-gpt` | `c17d5385a62d2d1ea3be7ff7577b52be7ffafb8b` | Source, tests, Worker entrypoint, Wrangler config |
| `mohammadrezayaghoobi123-dev/Master_Brain` | `489d086d38f46165084c7c6b5bf918be83f9fa0a` | Repository tree, contracts and infra layout |
| `mohammadrezayaghoobi123-dev/Master-Brain-MCP-Hub` | `07c0a5c392a50fbd1b4adde93be033f406e76243` | Repository tree, MCP tool modules and backend integration test |

This is a source-level inventory. It is not proof of all deployed callers, all Cloudflare accounts, or every branch/PR. The available GitHub code-search operation returned no results for targeted identifiers, so caller completeness cannot be inferred from that search. Runtime configuration must be separately refreshed and reconciled before rollout.

## 2. Durable Object surface

Source: `cloud-engineering-connector/orchestrator-ledger.js`, blob `35662c3f39440e5bf3bcde0e7066100b5babc25d`.

### 2.1 Mutation methods

| Method | Durable effect / class | Current authority observed |
|---|---|---|
| `claimGitHubDelivery` | Webhook delivery receipt / replay bookkeeping | No Worker/Owner assertion in the method signature; upstream webhook authentication/caller path must be traced |
| `createTask` | Creates Task and claim candidate | Fixed `orchestrator-scheduler`, `system` role, `createTask` operation via `verifyWorkerAssertion` |
| `transitionTask` | Changes Task state/version; may enqueue Outbox and release terminal lease | `agent` role assertion bound to worker, Tenant, Project, Task; lease generation and assignee checked |
| `recordMessage` | Persists accepted Task message | `agent` role assertion; Tenant/Project/Task bound |
| `claimTask` | Creates/advances execution Lease | `agent` role assertion; Tenant/Project and optional Task bound; reconciliation evidence required for expired-owner recovery |
| `advanceAgentRound` | Mutates Task agent-round projection/version | `agent` role assertion; Task scope and lease checks |
| `renewLease` | Mutates execution Lease | `agent` role assertion; Task scope and lease generation checked |
| `releaseLease` | Mutates execution Lease | `agent` role assertion; Task scope and lease generation checked |
| `enqueueOutbox` | Persists Outbox event | `agent` role assertion; Task/Tenant/Project bound |
| `claimOutbox` | Claims Outbox delivery lease | Publisher assertion; fixed publisher principal and operation allowlist |
| `failOutbox` | Changes Outbox retry/dead-letter state | Publisher assertion; lease fencing |
| `completeOutbox` | Settles Outbox event | Publisher assertion; receipt and lease-generation checks |
| `recordOutboxReceipt` | Persists consumer receipt and settles event | Consumer assertion; fixed consumer identity and receipt scope |
| `recordOutboxDeadLetter` | Persists dead-letter evidence | Consumer/archiver assertion; fixed archiver identity |
| `executeOwnerCommand` | Owner-triggered Task cancel/quarantine/release | Separate cryptographic Owner assertion; command hash and webhook provenance checks |
| `appendAuditEvent` | Appends audit-chain event | `agent` role assertion; actor identity bound to verified assertion |

### 2.2 Read-only and maintenance surface

- `getTask`: Task read with Tenant/Project selectors.
- `lookupOwnerCommandReceipt`: Owner-command receipt lookup.
- `ping`, `checkIntegrity`, `auditFromRow`: health/integrity or projection helpers.
- `ensureSchema`: Durable Object schema initialization; schema lifecycle is not an ordinary Task mutation API.

The method `claimGitHubDelivery` is a durable write even though it is not itself a Task state transition. It must remain in the authority inventory because webhook replay bookkeeping can gate a later privileged command.

## 3. Existing assertion model

Source: `cloud-engineering-connector/orchestrator-worker-identity.js`, blob `fc3adc086a0ae596a1df0c2c651ffe6a604b6743`.

- Issuer constant: `chat-gpt111-worker`.
- Audience constant: `orchestrator-ledger`.
- Maximum assertion lifetime: 60 seconds; clock skew allowance: 5 seconds.
- Agent operation allowlist includes `transitionTask`, `recordMessage`, `claimTask`, `advanceAgentRound`, `renewLease`, `releaseLease`, `enqueueOutbox`, and `appendAuditEvent`.
- Agent claims are scoped to Tenant, Project and Task (Task may be null for candidate discovery/claim).
- Scheduled service policy includes:
  - `orchestrator-scheduler` / `system` / `createTask`
  - `orchestrator-outbox-publisher` / `publisher` / `claimOutbox`, `failOutbox`, `completeOutbox`
  - `orchestrator-outbox-consumer` / `consumer` / `recordOutboxReceipt`
  - `orchestrator-outbox-dlq-archiver` / `consumer` / `recordOutboxDeadLetter`
- Assertions are HMAC-authenticated and one-time JTI consumption is performed in Ledger transactions for the inspected mutation paths.
- Key values are intentionally not reproduced. The environment key name used by the Ledger is `LEDGER_WORKER_ASSERTION_KEYS`.

Source: `cloud-engineering-connector/orchestrator-owner-assertion.js`, blob `f7fbca4ca675ba886bb9d1bbc1f8e09634a55c61`.

- Owner command is a separate HMAC assertion path with issuer `chat-gpt111-owner-webhook`, audience `orchestrator-ledger`, 30-second maximum lifetime, and operations `cancel`, `quarantine`, `release`.
- `executeOwnerCommand` validates command hash and webhook provenance. It is not an Agent path, but it is a separate privileged state mutation path that must be mediated or explicitly represented in the approved authority matrix.

## 4. Runtime wiring observed in source

| File | Blob SHA | Observation |
|---|---|---|
| `cloud-engineering-connector/index.js` | `4685b218fad92f8fe5b913c7e710a1067458d3b5` | Exports `OrchestratorLedger` Durable Object class |
| `cloud-engineering-connector/wrangler.toml` | `29017471a2589d8dfae43318df1dc39418c57d9a` | Declares `ORCHESTRATOR_LEDGER` binding and SQLite export in default and Staging environments |
| `cloud-engineering-connector/worker.js` | `8911b4fc7df279ecbea7689506e0f814b2414dff` | Inspected Worker entrypoint has no `ORCHESTRATOR_LEDGER` reference and no calls to the Ledger mutation method names |
| `cloud-engineering-connector/orchestrator-admission.js` | `7fb085205b1d6ed39208e855b94e800ab7d74670` | Exposes `createTaskAdmissionGrant`; it is not itself evidence of a deployed Orchestrator Runtime that invokes Ledger |

**Finding:** The source contains the Ledger class, identity helpers and bindings, but the inspected MCP Worker entrypoint does not expose an end-to-end Orchestrator-to-Ledger write path. The fresh connected-account diagrams also do not establish such a runtime connection for the four inspected Workers. The canonical Orchestrator Runtime location and live request path are therefore **UNKNOWN / NOT PROVEN**.

**Fresh Cloudflare architecture scan (2026-12-23 14:13 UTC):** Read-only Worker diagrams were retrieved for `chat-gpt111`, `chat-gpt111-staging`, `master-brain-cloud-agent`, and `master-brain-cloud-agent-replay-staging`. Deployed-binding discovery reported complete coverage for these scans, and none of the four diagrams established a connection to the Orchestrator Ledger. This confirms that the inspected live Worker topology does not demonstrate the required Orchestrator-to-Ledger runtime path. The diagram scan is bounded to the connected Cloudflare account and named Workers; it does not prove that no other account, direct Durable Object client, or external caller exists.

A separate read-only Cloudflare API enumeration of `GET /accounts/{account_id}/workers/scripts` returned exactly these four scripts in the connected account: `chat-gpt111`, `chat-gpt111-staging`, `master-brain-cloud-agent`, and `master-brain-cloud-agent-replay-staging`. Their returned live export metadata did not include `OrchestratorLedger`; the Staging script listed only `WriteControl` as a Durable Object export. This confirms the Ledger is not currently proven as a deployed DO export in any of the four Workers in this account. A separate read-only settings inspection of all four scripts also found no deployed secret binding named `LEDGER_WORKER_ASSERTION_KEYS` (nor `LEDGER_OWNER_ASSERTION_KEYS`); only binding names and types were inspected, never secret values. Therefore the source-level Ledger assertion verifier has no matching configured key binding visible on the inspected Workers. This does not exclude external clients or other Cloudflare accounts.

The Staging release workflow `.github/workflows/connector-staging-release.yml`, blob `0e38338a5925443d4296c6d977c07b8c49d4c521`, contains a post-deploy gate that requires the three application Durable Object classes, including OrchestratorLedger (lines 233–332). That workflow is a deployment contract, not evidence that the required classes are currently attached to the live Staging Worker. The current live diagram and the source/release expectations are therefore not in parity. The workflow was not dispatched and no deployment was attempted.

## 5. Cross-repository observations

### Master-Brain-MCP-Hub

At Main SHA `07c0a5c392a50fbd1b4adde93be033f406e76243`:

- Inspected `src/index.ts`, `src/tools/index.ts`, `src/tools/save.ts`, `src/tools/search.ts`, `src/tools/observe.ts`, `src/tools/recent.ts`, `src/tools/stats.ts`, and `tests/brain-backend.integration.test.ts`.
- The inspected tool/integration paths target the Brain Backend HTTP API, including `/api/brain/health`; no Orchestrator Ledger RPC or Task lifecycle mutation call was found in those inspected files.
- Hub package scripts include `build`, `test:run`, `lint`, and `typecheck`.
- A read-only scan of all 15 TypeScript/JavaScript files under `src/` at the pinned Hub tree found no matches for Orchestrator Ledger, Task lifecycle mutation, Durable Object, or Worker assertion identifiers. The source paths scanned were `src/brain/client.ts`, `src/cli/dedup-admin.ts`, `src/index.ts`, `src/lib/dedup-store.ts`, `src/lib/errors.ts`, `src/lib/hash.ts`, `src/lib/time-budget.ts`, `src/middleware/auto-memory.ts`, `src/tools/index.ts`, `src/tools/observe.ts`, `src/tools/recent.ts`, `src/tools/save.ts`, `src/tools/search.ts`, `src/tools/stats.ts`, and `src/types/index.ts`.
- This does not prove that no indirect Task caller exists in workflows, test harnesses, generated output, other branches, or external deployments. Those remain in the caller inventory scope.

### Master_Brain Backend

At Main SHA `489d086d38f46165084c7c6b5bf918be83f9fa0a`:

- The inspected repository tree contains `CONTRACTS/api_contract.md`, `CONTRACTS/data_contract.md`, `infra/src`, migrations and Backend API tests.
- The inspected tree does not show a separately named Orchestrator Ledger implementation or Durable Object.
- A read-only scan of all three JavaScript files under `infra/src/` (`auth.js`, `index.js`, `shutdown.js`) found no Orchestrator Ledger or Task lifecycle mutation calls; `index.js` contains only the generic BrainEntry type label `task` in its allowed data types.
- This is consistent with the separation between Brain Store/Backend and Orchestrator Ledger, but does not prove absence of all Task-related API logic without a full workflow, migration, test and external-caller search.
- The Backend remains a distinct bounded context; it must not become a second Task-state authority.

## 6. Existing tests and gaps

The Chat-gpt repository tree contains focused Cloudflare tests for:

- Tenant scope and cross-tenant API behavior.
- Worker assertion scope.
- Lease concurrency, renewal eligibility, fencing and recovery.
- Claim candidate eligibility and lifecycle.
- Outbox atomic receipt, receipt scope, tenant fencing and query plans.
- Reconciliation evidence and pruning.
- Audit-chain scope and Ledger readiness.

Concrete counter-evidence: `cloudflare-test/orchestrator-ledger-cross-tenant-api.test.js`, blob `a07b441c7cec77fa0360ed7a216136a03070df86`, imports `createAgentWorkerAssertion` (line 4) and directly invokes `transitionTask`, `claimTask`, `renewLease`, `releaseLease`, `enqueueOutbox`, `appendAuditEvent`, and `recordMessage` with Agent assertions (lines 103–145). The test verifies cross-tenant denial, but its same-tenant baseline uses an Agent principal for direct Ledger mutations. This is direct evidence of the currently permitted authority shape and of the missing new-policy denial assertion.

**Critical missing proof:** No inspected test establishes that a valid Agent assertion is rejected at the Ledger boundary for every mutation operation. Tests must assert both denial response and unchanged durable state.

The inventory has not executed CI or tests; this is a documentation/source inspection. No test-pass claim is made.

## 7. Immediate conclusions

1. The current Ledger authorization model explicitly grants Agent assertions access to multiple durable mutation methods. This conflicts with the newly approved Orchestrator-only mutation boundary.
2. The current Worker entrypoint does not demonstrate a complete Orchestrator Runtime mediation path.
3. Scheduled publisher/consumer and Owner command identities are separate privileged paths. Their exact future relationship to the Orchestrator service boundary must be specified rather than collapsed by assumption.
4. Ledger-side enforcement is necessary; removing a Worker binding alone is insufficient.
5. The existing lease/fencing/version/idempotency logic is valuable and must be preserved while the caller authority changes.
6. Artifact Store integration and live staging parity remain separate evidence gaps; this inventory does not claim either is solved.

## 8. Blocking unknowns before implementation

- Complete caller inventory across all branches, PRs, external consumers and deployed Workers.
- Exact Orchestrator Runtime location and deployed request route.
- Service identity issuer, audience, signing-key custody, rotation, revocation and compromise recovery.
- Whether Scheduler, Reconciler, Outbox Publisher/Consumer and Owner Webhook remain separate constrained principals or are mediated through Orchestrator-issued capabilities.
- Current deployed Worker version, DO bindings and environment parity for every relevant account.
- Full audit of direct Durable Object RPC exposure and service-binding permissions.

**Disposition:** The source evidence establishes an Agent-to-Ledger mutation capability and fails to establish an end-to-end Orchestrator Runtime path. The system is **NOT READY** for enforcement rollout or production mutation. The next atomic task is to close the caller/runtime inventory and resolve the service identity decision seams before code changes.
