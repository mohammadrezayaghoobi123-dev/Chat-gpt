# Terminalization Deployment Topology Inventory — 2026-12-21

## Scope and method

This is a read-only snapshot of repository configuration and Cloudflare Worker settings visible to the connected Cloudflare account on 2026-12-21. The inventory records binding names and non-secret resource identifiers only. Secret values, tokens, private keys, and credential material were not requested or read.

This document is not proof of account ownership, complete organization-wide infrastructure, deployed source-code equivalence, or runtime reachability. It describes only the resources visible through the connected account and the exact API responses inspected at the time of collection.

## Repository configuration at inspected PR #751 HEAD

Repository: `mohammadrezayaghoobi123-dev/Chat-gpt`

Inspected source revision before this inventory commit: `49e328bc1798a1fc3f3ae456be1b86ad776b0e0e`

### Root/default connector configuration

File: `cloud-engineering-connector/wrangler.toml`

Observed declarations:
- Durable Object bindings: `KnowledgeStore`, `OrchestratorLedger`, `TenantDirectory`.
- Service bindings: `ADMISSION_SIGNER`, `PLATFORM_ADMISSION_SCHEDULER`.
- Default exports include `KnowledgeStore`, `OrchestratorLedger`, and `TenantDirectory`.
- The inspected root/default configuration does not declare `TenantRegistry`.

### Staging connector configuration

File: `cloud-engineering-connector/wrangler.toml`

Observed declarations:
- Durable Object bindings: `KnowledgeStore`, `OrchestratorLedger`, `TenantDirectory`, `TenantRegistry`, and `WriteControl`.
- Service bindings: `ADMISSION_SIGNER`, `PLATFORM_ADMISSION_SCHEDULER`.
- Staging exports include `TenantRegistry` and `WriteControl`.

### Independent signer and scheduler configurations

Files:
- `cloud-engineering-connector/platform-admission-signer/wrangler.toml`
- `cloud-engineering-connector/platform-admission-directory-signer/wrangler.toml`
- `cloud-engineering-connector/platform-admission-scheduler/wrangler.toml`

The signer configuration declares an `AdmissionIssuanceRegistry` Durable Object in default and staging environments. These repository declarations do not establish that corresponding deployed scripts, namespaces, or service bindings exist in the inspected Cloudflare account.

## Cloudflare resources visible at collection time

### Worker scripts

The account API returned exactly three Worker scripts:

| Worker script | Created (UTC) | Last modified (UTC) |
|---|---|---|
| `chat-gpt111` | 2026-10-23T18:17:43Z | 2026-11-03T14:29:40Z |
| `chat-gpt111-staging` | 2026-10-28T21:24:29Z | 2026-11-02T19:15:04Z |
| `master-brain-cloud-agent` | 2026-11-02T00:43:08Z | 2026-11-03T14:17:53Z |

### Durable Object namespaces

The account API returned exactly three Durable Object namespaces:

| Namespace name | Namespace ID | Class | Bound script |
|---|---|---|---|
| `master-brain-cloud-agent_AgentBudget` | `0abb663bc2f54886a228975a7636f12f` | `AgentBudget` | `master-brain-cloud-agent` |
| `master-brain-cloud-agent_AgentSession` | `500eaf99522443499c6dc303ec737581` | `AgentSession` | `master-brain-cloud-agent` |
| `chat-gpt111-staging_WriteControl` | `1d0f4257b609483eba4fc5fdb39ed781` | `WriteControl` | `chat-gpt111-staging` |

No namespace for `OrchestratorLedger`, `TenantDirectory`, `TenantRegistry`, `KnowledgeStore`, or `AdmissionIssuanceRegistry` appeared in the returned namespace inventory.

### Live Worker binding settings

The settings API returned these non-secret bindings:

#### `chat-gpt111`

- Secret binding names were present but their values were not accessed or recorded.
- Rate-limit binding: `MCP_RATE_LIMITER`.
- No Durable Object namespace binding was returned.
- No Service binding was returned.

#### `chat-gpt111-staging`

- Secret binding names were present but their values were not accessed or recorded.
- Rate-limit binding: `MCP_RATE_LIMITER`.
- Durable Object binding: `WRITE_CONTROL` → namespace `1d0f4257b609483eba4fc5fdb39ed781`, class `WriteControl`.
- No Ledger, Directory, Registry, or Signer/Scheduler Service binding was returned.

#### `master-brain-cloud-agent`

- Secret binding name `AGENT_AUTH_TOKEN` was present; its value was not accessed or recorded.
- Durable Object bindings: `AGENT_BUDGET` and `AGENT_SESSIONS`.
- Rate-limit binding: `AGENT_RATE_LIMITER`.
- AI binding: `AI`.
- These resources are specific to the Cloud Agent Worker and do not establish the Registry terminalization trust chain.

## Reconciliation matrix

| Logical component | Repository declaration | Live evidence | Classification |
|---|---|---|---|
| Orchestrator Ledger | Root/default and staging Durable Object binding/export | No matching namespace or binding visible | `MISMATCHED` |
| Tenant Directory | Root/default and staging Durable Object binding/export | No matching namespace or binding visible | `MISMATCHED` |
| Tenant Registry | Staging-only Durable Object binding/export | No matching namespace or binding visible | `MISMATCHED` |
| Knowledge Store | Root/default and staging Durable Object binding/export | No matching namespace or binding visible | `MISMATCHED` |
| Legacy Admission Signer service | Root/default and staging `ADMISSION_SIGNER` binding; matching `admission-signer/wrangler.toml` Worker names | No corresponding live Worker/service binding visible in inspected account inventory | `MISMATCHED` |
| Directory Signer service | Separate Worker config exists | No corresponding Worker script visible | `UNKNOWN` |
| Admission Scheduler service | Root/default and staging service binding; separate Worker config | No corresponding service binding or Worker script visible | `MISMATCHED` |
| Write Control | Staging-only Durable Object binding/export | Matching staging Worker binding and namespace visible | `MATCHED` |
| Cloud Agent AgentBudget | Not part of terminalization chain | Matching Worker binding and namespace visible | `MATCHED` |
| Cloud Agent AgentSession | Not part of terminalization chain | Matching Worker binding and namespace visible | `MATCHED` |

## Engineering conclusions

1. The inspected live Cloudflare resources do not demonstrate a deployed Ledger → Directory → Registry chain.
2. The presence of repository bindings and Wrangler dry-run success is not evidence that the corresponding live namespaces or service bindings exist.
3. The inspected staging Worker does not currently expose the Ledger, Directory, Registry, Signer, or Scheduler bindings declared in the repository's staging configuration.
4. The live inventory is not sufficient to conclude that these resources do not exist in another Cloudflare account, another zone, or another organization. The connected account may not be the account that owns the intended staging environment.
5. The root/default configuration and staging configuration differ in their Registry binding; this is a repository-level environment distinction that must remain explicit.
6. No binding, Worker, namespace, migration, key, secret, or live record was changed during this inventory.

## Gate 0 blockers

The following must be evidenced before service implementation can be connected to a live environment:

- Confirm which Cloudflare account and organization own the intended Master Brain staging environment.
- Confirm the authoritative Worker scripts and Durable Object namespaces for Ledger, Directory, Registry, Knowledge Store, Admission Signer, Directory Signer, and Scheduler.
- Confirm whether the inspected account is intentionally a partial or non-authoritative account.
- Confirm the approved Artifact Store and external-effect witness source.
- Identify the service-authentication mechanism and key-custody decision owner.
- Produce a namespace-to-environment mapping and rollback owner for staging.

Until these items are resolved, Gate 0 remains blocked for deployment-dependent work. Pure local contract tests may be developed after trust-policy decisions are recorded, but no live binding or deployment action is authorized.

## Safety statement

This inventory is documentation-only. It does not authorize or perform Worker deployment, namespace creation, binding changes, schema migration, key generation or rotation, Secret mutation, live data writes, Actor Writes, PR merge, or Production changes.


---

## User confirmation addendum — 2026-12-21

The user explicitly confirmed that the Cloudflare account connected during this inventory is the intended authoritative account for Master Brain Staging.

This resolves the earlier uncertainty about whether the connected account was merely an unrelated or non-authoritative account. For the intended Staging target, the previously observed absence of Ledger, Directory, Registry, Knowledge Store, Admission Signer, Directory Signer, and Scheduler resources/bindings must therefore be treated as a **target-account topology gap**, not dismissed as an account-selection mismatch.

This confirmation is a user-provided environment assertion; it is not independent proof of Cloudflare account ownership, organization membership, or the absence of resources outside the APIs and inventory scope queried. The exact expected Worker names, namespace IDs, environment mapping, and provisioning/deployment owner still require an explicit reconciliation record.

### Revised Gate 0 status

- Intended Staging account selection: **CONFIRMED BY USER**.
- Repository-to-live topology parity: **MISMATCHED** for the components listed in the reconciliation matrix.
- Live Ledger → Directory → Registry transport: **NOT ESTABLISHED**.
- Artifact Store and external-effect witness authority: **UNKNOWN**.
- Service authentication and key custody policy: **UNDECIDED**.
- Namespace ownership, staging data isolation, and rollback authority: **NOT ESTABLISHED**.

Gate 0 is therefore **PARTIALLY RESOLVED, NOT PASSED**. This confirmation does not authorize creation of Workers or Durable Object namespaces, binding changes, key/secret operations, migrations, deployment, or live writes. Continue with local-only contract and test preparation only where the relevant trust-policy decisions are already explicit; otherwise preserve the blocker rather than inventing policy.


## Wrangler-to-account reconciliation detail — 2026-12-21

A second source inspection compared all four relevant Wrangler files at the inspected PR branch revision with the account inventory above. The following are **repository-declared expectations**, not evidence that these scripts or namespaces are deployed.

### Expected Staging Workers and dependencies

| Staging Worker name declared by Wrangler | Expected local Durable Object / service dependencies | Live account inventory |
|---|---|---|
| `chat-gpt111-staging` | `KnowledgeStore`, `OrchestratorLedger`, `TenantDirectory`, `TenantRegistry`, `WriteControl`; service bindings `ADMISSION_SIGNER`, `PLATFORM_ADMISSION_SCHEDULER` | Script exists, but only `WRITE_CONTROL` was returned; no Ledger/Directory/Registry/KnowledgeStore or Service binding was returned |
| `master-brain-platform-admission-signer-staging` | `AdmissionIssuanceRegistry` Durable Object | Script and namespace not present in the returned inventory |
| `chat-gpt111-staging-platform-admission-directory-signer` | Cross-script `TenantDirectory` and `TenantRegistry` bindings to `chat-gpt111-staging` | Script not present; target Registry binding absent on target script |
| `chat-gpt111-staging-platform-admission-scheduler` | `AdmissionIntentQueue` Durable Object; `DIRECTORY_POLICY_SIGNER` and `PLATFORM_ADMISSION_SIGNER` service bindings; cross-script `OrchestratorLedger` binding to `chat-gpt111-staging` | Script and queue namespace not present in the returned inventory |

### Signer service identity reconciliation

The earlier apparent naming contradiction is resolved by inspecting the exact target revision's complete local Worker configuration set and the new service-contract test:

- Connector `ADMISSION_SIGNER` targets `chat-gpt111-admission-signer` in root/default and `chat-gpt111-admission-signer-staging` in Staging. Both names are declared by `admission-signer/wrangler.toml`, which defines a separate legacy signer Worker.
- Scheduler `PLATFORM_ADMISSION_SIGNER` targets `master-brain-platform-admission-signer` in root/default and `master-brain-platform-admission-signer-staging` in Staging. Both names are declared by `platform-admission-signer/wrangler.toml`.
- Scheduler `DIRECTORY_POLICY_SIGNER` targets the corresponding root/default and Staging Worker names declared by `platform-admission-directory-signer/wrangler.toml`.

These are separate services, not a naming collision. The connector's `ADMISSION_SIGNER` binding must not be deleted or renamed on the basis of the earlier mismatch hypothesis. The account inventory still showed no matching live signer Worker/service binding, so repository-level target validity does not resolve the live Staging topology gap.

### Exact namespace expectations

From the Staging Wrangler declarations, the relevant namespace classes expected by the inspected design are:

- `KnowledgeStore`
- `OrchestratorLedger`
- `TenantDirectory`
- `TenantRegistry`
- `WriteControl`
- `AdmissionIssuanceRegistry`
- `AdmissionIntentQueue`

Only the `WriteControl` namespace was present in the returned account inventory. This is a concrete account-inventory mismatch for the intended Staging target; it is not permission to create or migrate the missing namespaces.

### Revised engineering disposition

The next safe work item is a **configuration contract reconciliation**: determine whether the two Admission Signer service targets represent separate services or naming drift, establish one authoritative expected Worker/namespace/service-binding manifest, and test that each Wrangler environment conforms to it. Do not provision resources or modify live bindings as part of this source-only reconciliation.


## Source-level service call-graph cross-check — 2026-12-21

The following source references were inspected at the same PR branch revision:

- `cloud-engineering-connector/worker.js` (499 lines): the main Worker invokes `PLATFORM_ADMISSION_SCHEDULER` at line 170. No `ADMISSION_SIGNER` reference appears in this file.
- `platform-admission-scheduler/worker.js`: reads `env.DIRECTORY_POLICY_SIGNER` at line 965 and `env.PLATFORM_ADMISSION_SIGNER` at line 1115, then calls those bindings through internal Worker requests.
- `platform-admission-signer/worker.js`: consumes its `ISSUANCE_REGISTRY` Durable Object binding for keyset observation and grant consumption (around lines 489 and 510).
- `platform-admission-directory-signer/worker.js`: exposes its internal admission routes; its Wrangler file declares cross-script Directory and Registry Durable Object bindings.

### Call-graph classification

| Binding / route | Source evidence | Classification |
|---|---|---|
| Connector → `PLATFORM_ADMISSION_SCHEDULER` | Main Worker calls the binding at line 170 | `SOURCE_REFERENCED` |
| Scheduler → `DIRECTORY_POLICY_SIGNER` | Scheduler reads/calls binding at lines 965 and 688 | `SOURCE_REFERENCED` |
| Scheduler → `PLATFORM_ADMISSION_SIGNER` | Scheduler reads/calls binding at lines 1115 and 1135 | `SOURCE_REFERENCED` |
| Connector → `ADMISSION_SIGNER` | Declared in connector Wrangler config; no reference found in the inspected 499-line main Worker | `CONFIG_ONLY_IN_INSPECTED_ENTRYPOINT` |

This narrows the call graph but does not invalidate the legacy service. The Connector's `ADMISSION_SIGNER` is a separately configured Worker with matching root/default and Staging names in `admission-signer/wrangler.toml`; the newer `PLATFORM_ADMISSION_SIGNER` is called by Scheduler. The inspected main Worker has no direct `ADMISSION_SIGNER` reference, so its runtime consumer path remains **UNKNOWN**, not stale or unused.

**Do not delete or rename `ADMISSION_SIGNER`.** Source target identity is covered by the exact-head service-contract test. Remaining work is to trace all possible legacy consumers and reconcile the configured Worker against the live Staging account inventory.


## Exact-head signer contract correction — 2026-12-21

At PR #751 HEAD `07bc805d7f663ca13ecb13465b5efb3468d4741e`, the source-level contract test `cloud-engineering-connector/test/platform-admission-service-contract.test.js` was extended to assert the legacy Connector `ADMISSION_SIGNER` binding against the Worker names declared in `admission-signer/wrangler.toml`, for both root/default and Staging. The same test suite asserts the Scheduler's `PLATFORM_ADMISSION_SIGNER` and `DIRECTORY_POLICY_SIGNER` targets against their respective Worker Wrangler configurations.

This establishes **repository configuration consistency only**. It does not prove that the Workers are deployed, that Service bindings exist in the authoritative Staging account, or that the legacy signer is invoked by every relevant runtime path. The earlier description of the `ADMISSION_SIGNER` target as a possible naming collision/stale target is superseded by this correction.

Exact-head verification for `07bc805d7f663ca13ecb13465b5efb3468d4741e`:
- Cloud Engineering Connector CI: **SUCCESS** — test suite, npm advisory audit, JavaScript syntax and Wrangler configuration checks all passed.
- Full History Secret Scan: **SUCCESS** — PR diff, fetched refs, merge-resolution diffs, and reachable Git history scan completed.
- Post-deploy Staging smoke: **SKIPPED**; no live runtime verification is claimed.

No live resources, bindings, namespaces, keys, secrets, migrations, or records were changed. No merge or deployment was performed.


## Canonical repository topology contract — source-only baseline 2026-12-21

This section consolidates the exact root/default and Staging declarations inspected from the five Wrangler configurations. It is a **repository contract**, not a deployment manifest and not authorization to provision resources.

| Logical Worker | Root/default Worker name | Staging Worker name | Root/default dependencies | Staging dependencies |
|---|---|---|---|---|
| Main Connector | `chat-gpt111` | `chat-gpt111-staging` | DO: KnowledgeStore, OrchestratorLedger, TenantDirectory. Services: ADMISSION_SIGNER, PLATFORM_ADMISSION_SCHEDULER. | DO: KnowledgeStore, OrchestratorLedger, TenantDirectory, TenantRegistry, WriteControl. Services: ADMISSION_SIGNER, PLATFORM_ADMISSION_SCHEDULER. |
| Legacy Admission Signer | `chat-gpt111-admission-signer` | `chat-gpt111-admission-signer-staging` | No DO/service dependency declared in its Wrangler file. | No DO/service dependency declared in its Wrangler file. |
| Platform Admission Signer | `master-brain-platform-admission-signer` | `master-brain-platform-admission-signer-staging` | DO: AdmissionIssuanceRegistry (SQLite migration v1). | DO: AdmissionIssuanceRegistry (SQLite migration v1). |
| Directory Policy Signer | `chat-gpt111-platform-admission-directory-signer` | `chat-gpt111-staging-platform-admission-directory-signer` | Cross-script DO: TenantDirectory → `chat-gpt111`. | Cross-script DO: TenantDirectory and TenantRegistry → `chat-gpt111-staging`. |
| Platform Admission Scheduler | `chat-gpt111-platform-admission-scheduler` | `chat-gpt111-staging-platform-admission-scheduler` | DO: AdmissionIntentQueue (SQLite migration v1), OrchestratorLedger → `chat-gpt111`. Services: DIRECTORY_POLICY_SIGNER, PLATFORM_ADMISSION_SIGNER. | DO: AdmissionIntentQueue (SQLite migration v1), OrchestratorLedger → `chat-gpt111-staging`. Services: DIRECTORY_POLICY_SIGNER, PLATFORM_ADMISSION_SIGNER. |

### Environment invariants encoded by the current repository

1. `TenantRegistry` is deliberately Staging-only in the inspected Connector Wrangler config; the root/default Connector has no Registry binding/export.
2. Directory Policy Signer has a root/default TenantDirectory cross-script binding and a Staging TenantDirectory + TenantRegistry cross-script binding. This is an environment-specific contract, not evidence that the targets exist live.
3. The Scheduler's Ledger cross-script binding targets the matching Connector Worker name for each environment.
4. The Scheduler's two service bindings must target the exact Worker names declared by their dedicated signer Wrangler files in both environments.
5. The Connector's `ADMISSION_SIGNER` is a distinct legacy Worker and must not be conflated with the Scheduler's `PLATFORM_ADMISSION_SIGNER`.
6. The platform signer and Scheduler each declare their own SQLite Durable Object class and migration. Their namespace provisioning is a separate live-account operation and remains unauthorized.

### Evidence boundary and next test gate

- Existing `platform-admission-service-contract.test.js` covers Scheduler → signer service targets, Scheduler → Connector Ledger targets, selected Directory bindings, and Connector → legacy Admission Signer target identity.
- The contract suite now includes `root and staging Durable Object graph preserves environment isolation and cross-Worker targets` in `cloud-engineering-connector/test/platform-admission-service-contract.test.js`. It asserts the Connector's local DO bindings, Staging-only Registry boundary, Scheduler's local queue and environment-matched Ledger targets, Directory Signer's environment-specific Directory/Registry targets, and the Platform Signer's issuance registry and SQLite migration declarations.
- The focused Node test command `node --test test/platform-admission-service-contract.test.js` passed 5/5 tests on exact commit `f202225a7bc2011ef84dc49cfb157ca6915d4fe1`. Exact-head Cloud Engineering Connector CI run `50695762843` also completed successfully, including the full test suite, npm advisory audit, JavaScript syntax checks, and Wrangler configuration checks.
- Full History Secret Scan run `50695762905` was still in progress at the time of this addendum; no final success claim is made here. Post-deploy Staging smoke was skipped.
- These assertions establish source-configuration consistency only. They do not prove live Worker deployment, namespace provisioning, service-binding reachability, or runtime end-to-end behavior.
- The live account inventory still exposes only the three previously listed Worker scripts and three namespaces. Therefore the repository contract remains **SOURCE-CONFIGURED / LIVE-MISMATCHED** for the missing services and namespaces.
- Before any live resource change, separately establish script ownership, namespace IDs, migrations, data isolation, service-binding permissions, deployment sequence, and rollback authority.

The next safe code task is to expand local contract tests from the partial assertions into a table-driven graph check using the exact Wrangler source files. This must not create resources, add live bindings, or enable root/default Registry.


## Exact-head contract test verification addendum — 2026-12-21

At PR #751 HEAD `f202225a7bc2011ef84dc49cfb157ca6915d4fe1`, the expanded topology contract test passed locally on the linked Windows machine using a detached, clean worktree created specifically for verification. The exact command was:

```text
node --test test/platform-admission-service-contract.test.js
```

Result: 5 tests passed, 0 failed. The worktree was confirmed clean after execution.

The exact-head Cloud Engineering Connector CI run `50695762843` completed successfully: dependency installation, npm advisory audit, full test suite, JavaScript syntax, and Wrangler configuration checks all passed. Full History Secret Scan run `50695762905` was still running when this addendum was written; its final outcome must be checked separately. Staging post-deploy smoke remained skipped by design.

This verification does not resolve the live Staging topology mismatch and does not authorize provisioning, migration, deployment, merge, or Production changes.
