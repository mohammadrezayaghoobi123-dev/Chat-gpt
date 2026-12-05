# Tenant-Scoped Executor API Implementation Plan

> **For agentic workers:** Use the host's available task-by-task implementation workflow. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Expose a fail-closed server-to-server API that maps each OpenClaw Executor credential to one immutable Tenant/Project/Executor identity and delegates all Task/Lease authority to OrchestratorLedger.

**Architecture:** The Platform Admission Scheduler Worker becomes the narrow Executor API gateway. It authenticates a per-executor bearer token by its SHA-256 digest against a server-side registry, derives Tenant/Project/Executor scope exclusively from that registry, mints short-lived Ledger worker assertions internally, and invokes existing Ledger operations. OpenClaw never receives Ledger assertion keys or worker assertions.

**Tech Stack:** Cloudflare Workers, Durable Objects, JavaScript ESM, Vitest, Wrangler.

## Global Constraints

- Work only on `feature/tenant-scoped-executor-api-20261205`, based on `feature/admission-queue-capacity-atomic-20261205@02d29a84f1baeb22efb79fc9b98c43827bcdad0c`.
- No merge, deploy, Production mutation, secret provisioning, binding mutation, Durable Object migration, or Cron activation.
- No cross-Durable-Object ACID claim. All Ledger transitions remain Ledger-local.
- Never accept `tenantId`, `projectId`, or `executorId` from client request bodies.
- Never expose `LEDGER_WORKER_ASSERTION_KEYS`, worker assertions, private signing keys, or Start Permit private material to OpenClaw.
- The Ledger is the only Lease authority. All state mutations must pass its existing assertion verification and Lease-generation fencing.
- The Executor can move `SCHEDULED → RUNNING → VERIFYING` or `RUNNING → BLOCKED`; it cannot set `COMPLETED`.
- Completion requires the existing independent reviewer/owner path. No self-approval.
- Unknown claim/transition/renewal outcomes must not cause a second Task execution.
- The API is HTTPS-only, POST-only, bounded JSON, no browser CORS, and returns `Cache-Control: no-store`.

---

## Credential Registry v1

Cloudflare secret `PLATFORM_EXECUTOR_CLIENTS` contains a bounded JSON array of records:

```json
[
  {
    "keyId": "executor-key-01",
    "tokenSha256": "<64 lowercase hex characters>",
    "executorId": "openclaw-executor-01",
    "tenantId": "tenant-01",
    "projectId": "project-01",
    "status": "active"
  }
]
```

- `active`: may claim, start, renew, verify, and release.
- `verify_only`: may renew, verify, and release an already-started Lease; cannot claim or start new work.
- `revoked`: rejected for every operation.
- Duplicate key IDs, token digests, or active executor-scope mappings reject the entire registry as misconfigured.
- Raw tokens are generated offline and stored only in the OpenClaw process environment. The Worker stores only their SHA-256 digests.
- Ledger worker assertions are minted inside the Worker from `LEDGER_WORKER_ASSERTION_KEYS`; they are never returned to the caller.

## HTTP Contract

All routes require an active/verify-only credential and derive the scope from its registry record.

| Route | Request body | Ledger operation | Allowed result |
|---|---|---|---|
| `POST /executor/v1/claim` | `{ claimOperationId }` | `claimTask` | Task + Lease generation + Reservation ID + Permit JTI |
| `POST /executor/v1/renew` | `{ taskId, leaseGeneration }` | `renewLease` | Renewed Lease or refusal |
| `POST /executor/v1/start` | `{ taskId, leaseGeneration, expectedVersion }` | `renewLease`, then `transitionTask` | Idempotent `SCHEDULED → RUNNING` |
| `POST /executor/v1/verify` | `{ taskId, leaseGeneration, expectedVersion, runId, resultDigest, summary, outcome }` | `renewLease`, `transitionTask`, `releaseLease` | `VERIFYING` or `BLOCKED`, then release |
| `POST /executor/v1/release` | `{ taskId, leaseGeneration }` | `releaseLease` | Released or exact replay |

The API never accepts arbitrary transition targets, arbitrary actor identity, arbitrary worker identity, or client-supplied tenant/project scope. Start and verify transitions are idempotent by checking the current Task version/state and matching recorded evidence before retrying.

## Threat Model

| Threat | Required control |
|---|---|
| Tenant/project spoofing | Derive scope from credential registry; reject scope fields in body |
| Shared MCP bearer reuse | Dedicated per-executor token only |
| Credential timing oracle | SHA-256 digest comparison with constant-time byte comparison |
| Token leakage | No raw token in logs, errors, or state; no request echo |
| Forged Ledger worker | Mint worker assertion inside trusted Worker only |
| Claim replay after lost response | Stable caller claimOperationId bound into Ledger assertion |
| Cross-tenant task lookup | Every Ledger call includes server-derived tenant/project |
| Stale Lease writes | Ledger Lease-generation checks on start/renew/verify/release |
| Self-approval | Executor API never exposes COMPLETED transition |
| Malformed or oversized payload | Exact key allowlists, bounded JSON body, no-store |
| Browser CSRF | Reject Origin header; no CORS |
| Credential rotation | `verify_only` allows existing Lease settlement but no new claims |

## Task 1: Credential registry and authentication tests

**Files:**
- Create: `cloud-engineering-connector/platform-admission-scheduler/executor-api.js`
- Test: `cloud-engineering-connector/platform-admission-scheduler/cloudflare-test/executor-api.test.js`
- Modify: `cloud-engineering-connector/platform-admission-scheduler/worker.js`

- [ ] Add tests for missing/malformed registry, duplicate digest, revoked/verify-only behavior, missing/invalid bearer, body scope spoofing, Origin rejection, wrong HTTP method, wrong content type, oversized JSON, and no token/assertion leakage.
- [ ] Run: `npm run test:platform-admission-scheduler -- --run cloudflare-test/executor-api.test.js`
- [ ] Implement exact credential registry parsing, SHA-256 digest lookup with constant-time comparison, fixed scope derivation, and no-store JSON responses.
- [ ] Re-run the same focused test and require the expected pass.
- [ ] Run: `npm run check`
- [ ] Commit: `feat(executor): authenticate tenant-scoped executor clients`.

## Task 2: Ledger claim and Lease operations

**Files:**
- Modify: `cloud-engineering-connector/platform-admission-scheduler/executor-api.js`
- Test: `cloud-engineering-connector/platform-admission-scheduler/cloudflare-test/executor-api.test.js`

- [ ] Add tests proving claim assertions bind exact Executor/Tenant/Project/claimOperationId; body-supplied identity is rejected; no-task results are safe; claim replay returns the same Lease generation and Reservation ID; verify_only cannot claim.
- [ ] Run the focused test and observe the expected failures.
- [ ] Implement `claimTask`, `renewLease`, and `releaseLease` delegation. Use fixed server-owned Lease duration and Ledger-generated assertion; do not expose the assertion.
- [ ] Re-run focused tests and require pass.
- [ ] Commit: `feat(executor): expose Ledger claim and lease operations`.

## Task 3: Idempotent start and independent-review handoff

**Files:**
- Modify: `cloud-engineering-connector/platform-admission-scheduler/executor-api.js`
- Test: `cloud-engineering-connector/platform-admission-scheduler/cloudflare-test/executor-api.test.js`
- Modify: `cloud-engineering-connector/platform-admission-scheduler/OPERATIONS.md`

- [ ] Add tests for SCHEDULED→RUNNING, RUNNING replay, mismatched generation, task-version conflict, RUNNING→VERIFYING, RUNNING→BLOCKED, result digest substitution, duplicate result replay, Lease loss before transition, release retry, and rejection of COMPLETED/self-approval.
- [ ] Run the focused test and observe the expected failures.
- [ ] Implement start/verify with read-current checks plus Ledger-fenced transition; verify accepts only success/failure outcomes and a bounded evidence envelope; release only the matching Lease.
- [ ] Re-run focused tests and require pass.
- [ ] Run: `npm test && npm run check`
- [ ] Commit: `feat(executor): add fenced task lifecycle handoff`.

## Task 4: Operator and key lifecycle documentation

**Files:**
- Create: `cloud-engineering-connector/platform-admission-scheduler/EXECUTOR_OPERATIONS.md`
- Create: `cloud-engineering-connector/scripts/generate-executor-token.mjs`

- [ ] Add an offline token generator that emits a random bearer once and its SHA-256 digest separately; it must never write secrets to repository files.
- [ ] Document registry statuses, token rotation, one-executor-per-scope policy, environment bindings, rate limiting, backup/recovery, and the requirement for independent reviewer completion.
- [ ] Test token format/digest deterministically with injected randomness and ensure stdout does not include registry JSON or unrelated secrets.
- [ ] Commit: `docs(executor): document tenant-scoped client operations`.

## Unresolved operational gates

- `PLATFORM_EXECUTOR_CLIENTS` and `LEDGER_WORKER_ASSERTION_KEYS` must be provisioned by an authorized operator; no secret is created here.
- Cloudflare Worker service binding, Durable Object namespace, and Staging deployment remain unverified and unchanged.
- The OpenClaw plugin must be tested against this exact Scheduler API branch before end-to-end integration can be claimed.
- Rate limiting at the Cloudflare edge must be configured and tested before external exposure.
- No merge or deployment is authorized.
