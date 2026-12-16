# Phase 03 — Executor/Scheduler Reconciliation Continuation

**SHA provenance:** Unless a SHA is explicitly listed as current in `LIVE_BRANCH_TOPOLOGY_AND_GATE_RECONCILIATION.md`, every PR/commit SHA in this document is a historical evidence snapshot captured on or before 2026-12-17. Do not treat it as a current branch tip or use it as a base-selection input.

**Status:** bounded read-only source audit; no runtime changes.  
**Audit date:** 2026-12-16.  
**PR #603 exact HEAD:** `8e1776aac0cf2fc9649f43b51614e304b355bfe2`.  
**PR #683 exact HEAD:** `8440c484f0e7f3ed599561228c6209e50be4477d`.  
**PR #709 documentation branch base:** Phase 02 candidate `f42982c78035b5ae284f4fe905b3df6538554e77`.

## 1. Scope and method

This continuation inspected exact file contents at the two branch HEADs for:
- `orchestrator-worker-identity.js`
- `orchestrator-execution-permit.js`
- `platform-admission-scheduler/worker.js`
- `platform-admission-signer/worker.js`
- `platform-admission-directory-signer/worker.js`
- `worker.js`
- selected corresponding tests and Wrangler binding files
- the #603 Executor Gateway and the #683 Ledger/Scheduler source.

This is not a complete 41-path review. The prior 41-path matrix remains the authoritative inventory and all uninspected rows remain uninspected.

## 2. New source-level findings

### 2.1 Worker identity — #683 has materially broader authority-specific operations

| Evidence | PR #603 | PR #683 |
|---|---|---|
| Blob | `5d01fb66f876ed44940a5cad737775c0a8183b85` | `838a05669ad607f9cc1bbc21f47f4d38af99423f` |
| Size | 14,336 chars | 19,709 chars |
| Operation-specific additions in #683 | Not present in inspected #603 version | Lease-renewal reservation, Registry outbox claim, Registry claim preparation, membership assertion issuance |
| Claim-set additions | Baseline Agent claims | Additional lease-renewal and Registry-outbox claim sets with operation-specific fields |

**Disposition:** retain #683 as the worker-identity base. Porting the #603 file wholesale would remove #683 operation-specific authorization capabilities. Any Gateway-required assertion operation must be added by a narrow, reviewed change with exact claim allowlists and negative tests.

### 2.2 Execution permit — not interchangeable

| Evidence | PR #603 | PR #683 |
|---|---|---|
| Blob | `ba3042b48d5e53468b1060ba8d945db2e98273d5` | `3b4b62b4473e6d5ad7d9fd13d12c5edb96e84aec` |
| Size | 13,110 chars | 21,146 chars |
| Additional scope | Base execution permit checks | Additional lease-renewal reservation/lease fields and corresponding policy surface |

**Disposition:** #683 remains the baseline. This audit has not yet completed a hunk-by-hunk review of every permit verifier branch; therefore no permit code is approved for porting.

### 2.3 Scheduler — admission dispatch is not task execution

| Evidence | PR #603 | PR #683 |
|---|---|---|
| Blob | `a7450221bebc22707f9b1d86877bf06663f9859f` | `a1a0f81492fb0b70fa69e59700f60d1cbdc4f758` |
| Size | 42,214 chars | 59,711 chars |
| #683 additions observed | — | Agent assertion verification, Registry claim evidence validation, durable grant-issuance state, and stronger queue completion/release evidence |

The #683 Scheduler source documents its scheduled processing path and exposes a `scheduled()`-driven queue worker. Its Wrangler file declares a one-minute Cron trigger. The inspected Scheduler code coordinates admission, Registry/Directory proof, and Ledger state; it does not establish that an external Task effect has occurred.

**Disposition:** keep #683 Scheduler/Directory/Registry flow. Do not equate Cron dispatch, queue completion, admission grant issuance, or a Ledger state transition with proof of external execution.

### 2.4 Directory Signer — reservation authority is #683-specific

| Evidence | PR #603 | PR #683 |
|---|---|---|
| Blob | `1d708daba2287e3620cf76b382dfb742f07cd801` | `287ebe939c47097409b9a454880d37a19e0db81e` |
| Size | 12,948 chars | 48,873 chars |
| Registry reservation assertion | Not observed | Create/verify functions imported and Registry-linked authorization path present |

**Disposition:** keep #683 Directory Signer. Any Executor/Gateway integration must preserve Registry reservation assertion verification, environment binding, replay controls, and exact tenant/project/task/claim scope.

### 2.5 Admission Signer — Registry digest compatibility

| Evidence | PR #603 | PR #683 |
|---|---|---|
| Blob | `f0e28a28c9f49cd73ccc4862b8534b6622e9e3a5` | `0a029a0180770889664f06009cb629ed8e29b5c2` |
| Registry linkage digest | Not in inspected expected-key set | Optional validated `registryLinkageDigest` supported |

**Disposition:** keep #683 Registry-aware admission signer. Preserve optional-field canonicalization and exact digest/replay compatibility. Do not silently drop Registry linkage from signed admission requests.

### 2.6 Main Worker composition — Gateway is #603-only in this comparison

| Evidence | PR #603 | PR #683 |
|---|---|---|
| Blob | `4669acddee86127895b6db1bbdaf1dfbf1a8a2d7` | `d42fb8ab836db6611bb3006374db2303f5907034` |
| Size | 50,498 chars | 61,776 chars |
| Executor Gateway import | Present in inspected #603 source | Not present in inspected #683 source |
| Tenant/Registry composition | Existing tenant-context and scheduler route | Additional Directory assertion composition; Registry-linked flow is present in the #683 branch's Ledger/Scheduler/Signer lineage |

**Disposition:** #683 is the parent for the unified admission/Registry system. The Gateway is an #603-only capability candidate, not an already-integrated #683 capability. Its route, Worker identity operations, Ledger API calls, and error mapping must be ported and reconciled as one controlled integration—not by replacing #683's Worker or Ledger files.

### 2.7 Wrangler binding asymmetry

At #683 HEAD, the inspected root `cloud-engineering-connector/wrangler.toml` declares a `TENANT_REGISTRY` Durable Object binding under `[env.staging]`, but no corresponding default-environment binding was present in the fetched file. The same file defines separate staging service bindings and Durable Object namespaces.

**Disposition:** configuration-level discrepancy requiring a deployment-environment decision and exact binding audit. It is not proof that a live staging or production Registry is available. Do not add/change bindings or run migrations as part of this documentation-only phase.

## 3. Executor Gateway effect-evidence boundary

At #603 HEAD, `platform-executor-gateway.js` blob `c92d17e1f5bfc24d63c27b8a446dd1dcfeae5617` is 688 lines. It imports Task states, canonical JSON, and Worker assertion creation. Its transition handler validates request shape and state transition, then explicitly returns HTTP 503 `ARTIFACT_VERIFICATION_UNAVAILABLE` for `nextState === "VERIFYING"` before calling Ledger transition.

The Gateway therefore provides a scoped authenticated state-transition boundary. The source does not establish an independent observer of the external effect. A valid worker assertion proves authenticated request authority at this boundary; a syntactically valid `resultDigest` does not prove that the result bytes exist, are immutable, came from the claimed execution, or were independently observed.

The #603 PR description explicitly scopes the platform as runtime-neutral and says no agent runtime, host adapter, or runtime repository is included in acceptance. This is consistent with the source audit: the external effect-producing runtime/system-of-record is not identified by the inspected candidate.

## 4. Updated bounded dispositions

| Area | Disposition | Reason |
|---|---|---|
| Ledger authority/schema/Registry linkage | KEEP_683 | v31 Registry-linked Ledger lineage; #603 is v24 in the earlier matrix |
| Admission digest contract | KEEP_683 | supports validated optional Registry linkage |
| Worker identity | KEEP_683 | additional Registry/renewal-specific operation claims |
| Execution permit | KEEP_683 pending full hunk review | #683 adds lease-renewal scope; no port approved |
| Directory Signer | KEEP_683 | Registry reservation assertion path |
| Admission Signer | KEEP_683 | Registry linkage digest support |
| Scheduler | KEEP_683 | durable Registry-aware admission orchestration |
| Main Worker composition | KEEP_683 parent; #603 Gateway candidate only | Gateway import is #603-only in inspected source |
| Wrangler root vs staging Registry binding | DISPUTED / NEEDS ENVIRONMENT DECISION | binding appears staging-only in fetched #683 config |
| Executor effect source | BLOCKED / NOT IDENTIFIED | no external effect producer or system-of-record established |
| Independent effect observer | BLOCKED | no independent read-only verifier/source established |
| Artifact provenance/read-back | BLOCKED | no operational immutable storage + independent read-back evidence |

## 5. Hard conclusions

1. PR #603 must not be merged, rebased, or transplanted wholesale onto #683. The branches have materially different Ledger, worker-identity, permit, Scheduler, and Signer contracts.
2. #683 is the only defensible parent among these two candidates for the Registry-bound admission lineage.
3. The #603 Executor Gateway is a candidate capability for narrow integration, but it does not close the execution-effect evidence gap.
4. Scheduler Cron, queue completion, admission grants, Worker authentication, and Gateway state transitions are not independent proof of an external Task effect.
5. The `VERIFYING` fail-closed behavior must remain intact until signed, scope-bound artifact manifests and independent durable-storage read-back are implemented and tested.
6. No Terminal Receipt, Directory Terminal ACK, TenantRegistry terminal resolution, or Scope Lock release is authorized by this evidence.

## 6. Remaining work

- Complete the remaining shared-path matrix, including all test/config/security paths and exact blob/hunk dispositions.
- Inspect every caller and Ledger API dependency of the #603 Gateway before designing a narrow port.
- Identify the actual execution system-of-record per Task class and the event/record that proves the effect.
- Specify independent witness provenance, key custody, read-only verification, artifact immutability, and tenant/task/claim-generation binding.
- Design adversarial tests for forged worker output, digest substitution, replay, cross-tenant artifact references, stale claim/lease generations, missing bytes, storage rollback, and verifier unavailability.
- Re-run all gates only on a newly created combined candidate's exact SHA.

## 7. Safety statement

This continuation is documentation-only. No runtime source, schema, migration, secret, credential, Wrangler binding, deployment, staging resource, Main branch, or Production resource was changed. No merge or deploy was performed. No CI success is claimed for this continuation.
